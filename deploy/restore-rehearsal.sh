#!/usr/bin/env bash
# Restore only into a unique throwaway PostgreSQL instance, never the live DB or R2.
set -euo pipefail
umask 077
source "$(dirname -- "$0")/common.sh"
require_root
guard_scope
[[ $# == 1 ]] || { fail '用法: restore-rehearsal.sh /var/lib/self-storage/backups/备份.dump'; exit 2; }
file=$1
[[ ! -L $file && -f $file && ! -L $file.sha256 && -f $file.sha256 ]] || { fail '备份或校验文件不存在'; exit 1; }
real=$(realpath -- "$file")
[[ $real == /var/lib/self-storage/backups/self-storage-*.dump ]] || { fail '仅接受本项目备份目录中的归档'; exit 1; }
expected=$(cat "$file.sha256")
[[ $expected =~ ^[a-f0-9]{64}$ ]] || { fail '备份校验值格式不正确'; exit 1; }
actual=$(sha256sum "$file" | awk '{print $1}')
[[ $actual == "$expected" ]] || { fail '备份 SHA-256 不匹配'; exit 1; }
mem=$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)
[[ $mem -ge $((768*1024)) ]] || { fail '恢复演练可用内存不足 768 MiB'; exit 1; }
docker_root=$(docker info --format '{{.DockerRootDir}}')
free=$(df -PB1 "$docker_root" | awk 'NR==2 {print $4}')
size=$(stat -c '%s' "$file")
needed=$((size*4))
[[ $needed -ge $((2*1024*1024*1024)) ]] || needed=$((2*1024*1024*1024))
[[ $free -ge $needed ]] || { fail '恢复演练磁盘空间不足'; exit 1; }
load_pg_image_config
check_pg_image
nonce=$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')
name="self-storage-rehearsal-$nonce"
vol="self-storage-rehearsal-$nonce"
created_volume=0
cleanup() {
  local label
  label=$(docker inspect -f '{{ index .Config.Labels "io.r2drive.self-storage-rehearsal" }}' "$name" 2>/dev/null || true)
  [[ $label != "$nonce" ]] || docker rm -f "$name" >/dev/null 2>&1 || printf '%s\n' '警告：演练容器清理失败' >&2
  if [[ $created_volume == 1 ]]; then
    label=$(docker volume inspect --format '{{ index .Labels "io.r2drive.self-storage-rehearsal" }}' "$vol" 2>/dev/null || true)
    [[ $label != "$nonce" ]] || docker volume rm "$vol" >/dev/null 2>&1 || printf '%s\n' '警告：演练卷清理失败' >&2
  fi
}
trap cleanup EXIT
if docker volume inspect "$vol" >/dev/null 2>&1 || docker inspect "$name" >/dev/null 2>&1; then fail '演练资源名称冲突'; exit 1; fi
docker volume create --label "io.r2drive.self-storage-rehearsal=$nonce" "$vol" >/dev/null
created_volume=1
[[ $(docker volume inspect --format '{{ index .Labels "io.r2drive.self-storage-rehearsal" }}' "$vol") == "$nonce" ]] || { created_volume=0; fail '演练卷标记冲突'; exit 1; }
if ! docker run -d --name "$name" --label "io.r2drive.self-storage-rehearsal=$nonce" \
  --network none --memory 256m -e POSTGRES_USER=rehearsal -e POSTGRES_DB=rehearsal \
  -e POSTGRES_HOST_AUTH_METHOD=trust -v "$vol:/var/lib/postgresql" "$SELF_STORAGE_POSTGRES_IMAGE" >/dev/null 2>&1; then
  fail '隔离数据库启动失败'; exit 1
fi
ready=0
for _ in $(seq 1 60); do
  if docker exec "$name" pg_isready -U rehearsal -d rehearsal >/dev/null 2>&1; then ready=1; break; fi
  sleep 2
done
[[ $ready == 1 ]] || { fail '隔离数据库未就绪'; exit 1; }
if ! docker exec -i "$name" pg_restore --exit-on-error --no-owner --no-acl -U rehearsal -d rehearsal <"$file" >/dev/null 2>&1; then
  fail '隔离恢复失败'; exit 1
fi
count=$(docker exec "$name" psql -XAt -U rehearsal -d rehearsal -c "SELECT count(*) FROM (VALUES ('users'),('sessions'),('nodes'),('uploads'),('shares')) AS t(n) WHERE to_regclass('public.'||n) IS NOT NULL;" 2>/dev/null)
[[ $count == 5 ]] || { fail '恢复库缺少契约表'; exit 1; }
printf '%s\n' '隔离恢复演练通过：五张契约表存在；演练容器和演练卷将清理，正式卷及 R2 不受影响。'
