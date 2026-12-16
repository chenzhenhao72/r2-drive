#!/usr/bin/env bash
# Deliberate app-only release; never modify nginx, DNS, other projects, or R2.
set -euo pipefail
umask 077
source "$(dirname -- "$0")/common.sh"
require_root
[[ $# == 2 && $2 =~ ^[a-f0-9]{64}$ && -f $1 && ! -L $1 ]] || { fail '用法: deploy.sh 应用镜像.tar 传输前记录的SHA256'; exit 2; }
archive=$1
expected=$2
guard_scope
acquire_operation_lock
guard_scope
guard_release_tag
load_pg_image_config
check_compose
app=$(container_for app)
db=$(container_for db)
old=''
was_running=false
if [[ -n $app ]]; then
  was_running=$(docker inspect -f '{{.State.Running}}' "$app")
  [[ $was_running == true || $was_running == false ]] || { fail '当前应用状态不明确'; exit 1; }
  old=$(docker inspect -f '{{.Image}}' "$app")
  [[ $old =~ ^sha256:[a-f0-9]{64}$ ]] || { fail '现有应用镜像标识不正确'; exit 1; }
  docker image inspect "$old" >/dev/null 2>&1 || { fail '现有应用镜像不存在'; exit 1; }
fi
if ss -H -ltn '( sport = :18110 )' | grep -q .; then
  [[ -n $app && $was_running == true ]] || { fail '18110 端口已被其他进程使用'; exit 1; }
  bindings=$(docker inspect -f '{{json .HostConfig.PortBindings}}' "$app")
  printf '%s' "$bindings" | python3 -c 'import json,sys; p=json.load(sys.stdin); sys.exit(0 if p == {"3000/tcp":[{"HostIp":"127.0.0.1","HostPort":"18110"}]} else 1)' || { fail '应用端口绑定不符合隔离要求'; exit 1; }
fi
if [[ -n $db ]]; then
  [[ $(docker inspect -f '{{.Image}}' "$db") == "$SELF_STORAGE_POSTGRES_IMAGE_ID" ]] || { fail '现有数据库镜像与配置不一致'; exit 1; }
  [[ $(docker inspect -f '{{.HostConfig.Memory}}' "$db") == 268435456 ]] || { fail '现有数据库内存限制不符'; exit 1; }
  [[ $(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql"}}{{.Name}}{{end}}{{end}}' "$db") == self-storage-pg18-data ]] || { fail '现有数据库卷不符'; exit 1; }
  [[ $(docker inspect -f '{{json .HostConfig.PortBindings}}' "$db") == null || $(docker inspect -f '{{json .HostConfig.PortBindings}}' "$db") == '{}' ]] || { fail '数据库存在宿主端口发布'; exit 1; }
fi
# Verify source archive and its capability before interrupting the existing app.
[[ $(sha256sum "$archive" | awk '{print $1}') == "$expected" ]] || { fail '应用镜像 SHA-256 不匹配'; exit 1; }
candidate=$(python3 "$DEPLOY_DIR/verify-image-archive.py" "$archive" --print-image-id)
[[ $candidate =~ ^sha256:[a-f0-9]{64}$ ]] || { fail '应用镜像归档 ID 不正确'; exit 1; }
base=/var/lib/self-storage
[[ ! -L $base ]] || { fail '状态目录禁止符号链接'; exit 1; }
[[ $(stat -c '%u:%a' "$base") == 0:700 ]] || { fail '状态目录权限不安全'; exit 1; }
tmp=''
stop_attempted=0
migration_may_start=0
release_complete=0
cleanup() {
  local rc=$? current state active stopped
  trap - EXIT
  if [[ $release_complete != 1 && $migration_may_start == 1 ]]; then
    # Once the new app may have run a migration, never start the old image.
    stopped=0
    if guard_scope && active=$(container_for app); then
      if [[ -z $active ]]; then
        stopped=1
      elif docker stop "$active" >/dev/null 2>&1 && [[ $(docker inspect -f '{{.State.Running}}' "$active" 2>/dev/null || true) == false ]]; then
        stopped=1
      fi
    fi
    if [[ $stopped == 1 ]]; then
      printf '%s\n' '发布未完成：已确认应用停止；数据库卷和 R2 保留。' >&2
    else
      printf '%s\n' '发布未完成：未确认停止应用，请立即人工核查；数据库卷和 R2 保留。' >&2
    fi
  elif [[ $release_complete != 1 && $stop_attempted == 1 && $was_running == true && -n $app && -n $db ]]; then
    # Recovery is allowed only before the new app was invoked and after a fresh DB gate.
    if state=$(db_schema_state "$db") && image_allowed_for_schema "$old" "$state" && guard_scope; then
      current=$(container_for app 2>/dev/null || true)
      if [[ $current == "$app" && $(docker inspect -f '{{.Image}}' "$app" 2>/dev/null || true) == "$old" ]]; then
        if docker start "$app" >/dev/null 2>&1; then printf '%s\n' '迁移启动前检查失败：已尝试恢复原应用，健康状态需确认。' >&2; else printf '%s\n' '原应用恢复失败，请人工检查。' >&2; fi
      else
        printf '%s\n' '原容器已变化，未自动恢复；请确认容器状态并人工处理。' >&2
      fi
    else
      printf '%s\n' '数据库状态或镜像兼容性未通过，未自动恢复；请确认容器状态。' >&2
    fi
  fi
  [[ -z $tmp ]] || rm -f -- "$tmp"
  exit "$rc"
}
trap cleanup EXIT
if [[ $was_running == true ]]; then
  stop_attempted=1
  docker stop "$app" >/dev/null || { fail '停止当前应用失败'; exit 1; }
  [[ $(docker inspect -f '{{.State.Running}}' "$app") == false ]] || { fail '当前应用未完全停止'; exit 1; }
fi
# Full preflight (no host available-memory threshold) runs after the app is stopped.
python3 "$DEPLOY_DIR/preflight.py"
check_pg_image
if [[ -z $db ]]; then
  if ! compose up -d --no-deps --no-recreate db >/dev/null 2>&1; then fail '专用数据库启动失败'; exit 1; fi
  db=$(container_for db)
elif [[ $(docker inspect -f '{{.State.Running}}' "$db") != true ]]; then
  docker start "$db" >/dev/null || { fail '专用数据库启动失败'; exit 1; }
fi
[[ -n $db ]] || { fail '专用数据库容器不存在'; exit 1; }
ready=0
for _ in $(seq 1 60); do
  if python3 "$DEPLOY_DIR/check-db.py" "$db" >/dev/null 2>&1; then ready=1; break; fi
  sleep 2
done
[[ $ready == 1 ]] || { fail '专用数据库初始化、账号权限或连接检查失败'; exit 1; }
schema=$(db_schema_state "$db")
case "$schema" in LEGACY|UPGRADED|PERMISSIONS|DEVICE_CHAT|EMPTY) :;; *) fail '数据库存在部分迁移或其他活动连接'; exit 1;; esac
# No old writer runs while this consistent database backup is taken.
"$DEPLOY_DIR/backup.sh"
if [[ -n $old ]]; then
  printf '%s\n' "$old" > "$base/.rollback-image-id.new"
  chmod 0600 "$base/.rollback-image-id.new"
  mv -f -- "$base/.rollback-image-id.new" "$base/rollback-image-id"
else
  rm -f -- "$base/rollback-image-id"
fi
tmp=$(mktemp "$base/.image.XXXXXXXX")
cp -- "$archive" "$tmp"
[[ $(sha256sum "$tmp" | awk '{print $1}') == "$expected" ]] || { fail '应用镜像复制后 SHA-256 不匹配'; exit 1; }
[[ $(python3 "$DEPLOY_DIR/verify-image-archive.py" "$tmp" --print-image-id) == "$candidate" ]] || { fail '应用镜像复制后 ID 不匹配'; exit 1; }
guard_release_tag
if ! docker load -i "$tmp" >/dev/null 2>&1; then fail '应用镜像装载失败'; exit 1; fi
loaded=$(docker image inspect -f '{{.Id}} {{.Os}}/{{.Architecture}}' self-storage-app:release)
[[ $loaded == "$candidate linux/amd64" ]] || { fail '应用镜像内容 ID 或架构不匹配'; exit 1; }
if [[ $schema == PERMISSIONS || $schema == DEVICE_CHAT ]]; then
  image_allowed_for_schema "$candidate" "$schema"
else
  image_allowed_for_schema "$candidate" UPGRADED
fi
export SELF_STORAGE_IMAGE=self-storage-app:release
# After this point migration may have committed even when the command returns an error.
migration_may_start=1
if ! compose up -d --no-deps app >/dev/null 2>&1; then fail '应用启动失败；不会自动启动旧镜像'; exit 1; fi
ready=0
for _ in $(seq 1 45); do
  if health_check; then ready=1; break; fi
  sleep 2
done
[[ $ready == 1 ]] || { fail '应用健康检查失败；不会自动启动旧镜像'; exit 1; }
python3 - <<'PY'
import json, subprocess, sys
url='https://drive.example.com/api/auth/me'
for resolve in (True, False):
    command=['curl','--noproxy','*','-fsS','--max-time','20']
    if resolve: command += ['--resolve','drive.example.com:443:127.0.0.1']
    try:
        r=subprocess.run(command+[url],capture_output=True,timeout=25,check=True)
        body=json.loads(r.stdout)
        if body.get('user','missing') is not None or body.get('csrfToken','missing') is not None: raise ValueError()
    except (subprocess.SubprocessError,OSError,ValueError,AttributeError):
        print('部署后 HTTPS 同源 API 检查未通过',file=sys.stderr); sys.exit(1)
print('应用及本机/公网 HTTPS 同源 API: 通过')
PY
release_complete=1
