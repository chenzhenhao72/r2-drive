#!/usr/bin/env bash
# Shared project scope. This file is sourced, never evaluates a secret file.
DEPLOY_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
PROJECT_DIR="$(cd -- "$DEPLOY_DIR/.." && pwd -P)"
export SELF_STORAGE_CONFIG_DIR=/etc/self-storage
export DOCKER_HOST=unix:///var/run/docker.sock
unset DOCKER_CONTEXT COMPOSE_FILE COMPOSE_PROJECT_NAME COMPOSE_PROFILES || true

fail() { printf '停止: %s\n' "$*" >&2; return 1; }
require_root() { [[ $(id -u) == 0 ]] || fail '请以 root 运行'; }
db_schema_state() {
  local db=$1 state
  [[ -n $db && -f "$DEPLOY_DIR/schema-state.sql" && ! -L "$DEPLOY_DIR/schema-state.sql" ]] || { fail '数据库状态检查脚本不可用'; return 1; }
  state=$(docker exec -i "$db" psql -XAtq -v ON_ERROR_STOP=1 -U self_storage -d self_storage < "$DEPLOY_DIR/schema-state.sql" 2>/dev/null) || { fail '数据库迁移状态查询失败'; return 1; }
  case "$state" in LEGACY|UPGRADED|PERMISSIONS|DEVICE_CHAT|EMPTY|PARTIAL|BUSY) printf '%s' "$state";; *) fail '数据库迁移状态不明确'; return 1;; esac
}
image_allowed_for_schema() {
  local image=$1 state=$2 label
  case "$state" in
    LEGACY) return 0;;
    UPGRADED|PERMISSIONS|DEVICE_CHAT|EMPTY)
      label=$(docker image inspect -f '{{ index .Config.Labels "io.r2drive.self-storage.lifecycle" }}' "$image" 2>/dev/null) || { fail '镜像能力检查失败'; return 1; }
      [[ $label == logical-retention-v1 ]] || { fail '数据库迁移后只允许 logical-retention-v1 镜像'; return 1; }
      if [[ $state == PERMISSIONS || $state == DEVICE_CHAT ]]; then
        label=$(docker image inspect -f '{{ index .Config.Labels "io.r2drive.self-storage.permissions" }}' "$image" 2>/dev/null) || { fail '细粒度权限能力检查失败'; return 1; }
        [[ $label == acl-v1 ]] || { fail '数据库已启用细粒度权限，只允许 acl-v1 镜像'; return 1; }
      fi
      if [[ $state == DEVICE_CHAT ]]; then
        label=$(docker image inspect -f '{{ index .Config.Labels "io.r2drive.self-storage.device-chat" }}' "$image" 2>/dev/null) || return 1
        [[ $label == v2 ]] || { fail '设备聊天数据库只允许支持迁移 102 的镜像'; return 1; }
      fi;;
    *) fail '数据库迁移状态不明确或仍有其他连接'; return 1;;
  esac
}
acquire_operation_lock() {
  local base=/var/lib/self-storage
  command -v flock >/dev/null || { fail '缺少 flock，停止并发操作'; return 1; }
  [[ ! -L $base && ! -L $base/.operation.lock ]] || { fail '状态目录或锁禁止符号链接'; return 1; }
  install -d -m 0700 "$base"
  [[ $(stat -c '%u:%a' "$base") == 0:700 ]] || { fail '状态目录权限不安全'; return 1; }
  exec 9>"$base/.operation.lock"
  flock -n 9 || { fail '已有发布或回滚正在执行'; return 1; }
}
guard_release_tag() {
  local marker
  if docker image inspect self-storage-app:release >/dev/null 2>&1; then
    marker=$(docker image inspect -f '{{ index .Config.Labels "io.r2drive.self-storage" }}' self-storage-app:release) || return 1
    [[ $marker == managed ]] || { fail '应用发布标签属于其他镜像，停止装载'; return 1; }
  fi
}

# Compose 1.29 can fall back to the dash-stripped legacy project name.
# Refuse that collision, plus any resource without our explicit marker.
guard_scope() {
  local legacy ids id mark kind name
  legacy=$(docker ps -aq --filter 'label=com.docker.compose.project=selfstorage') || { fail 'Docker 读取失败'; return 1; }
  [[ -z $legacy ]] || { fail '发现 legacy 项目 selfstorage，停止以免误操作'; return 1; }
  ids=$(docker ps -aq --filter 'label=com.docker.compose.project=self-storage') || { fail 'Docker 读取失败'; return 1; }
  for id in $ids; do
    mark=$(docker inspect -f '{{ index .Config.Labels "io.r2drive.self-storage" }}' "$id") || return 1
    [[ $mark == managed ]] || { fail '项目名称已被其他容器占用'; return 1; }
  done
  for kind in volume network; do
    if [[ $kind == volume ]]; then name=self-storage-pg18-data; else name=self-storage-net; fi
    if docker "$kind" inspect "$name" >/dev/null 2>&1; then
      mark=$(docker "$kind" inspect --format '{{ index .Labels "io.r2drive.self-storage" }}' "$name") || return 1
      [[ $mark == managed ]] || { fail '专用卷或网络名称已被占用'; return 1; }
    fi
  done
}

container_for() {
  local service=$1 ids count
  ids=$(docker ps -aq --filter 'label=com.docker.compose.project=self-storage' --filter "label=com.docker.compose.service=$service") || return 1
  count=$(printf '%s\n' "$ids" | grep -c '[^[:space:]]' || true)
  [[ $count -le 1 ]] || { fail '项目服务容器不唯一'; return 1; }
  printf '%s' "$ids"
}
compose() {
  # Do not load a repository .env or a shell-supplied project name.
  env -i PATH="$PATH" HOME=/root DOCKER_HOST="$DOCKER_HOST" \
    SELF_STORAGE_CONFIG_DIR="$SELF_STORAGE_CONFIG_DIR" \
    SELF_STORAGE_POSTGRES_IMAGE="${SELF_STORAGE_POSTGRES_IMAGE:-}" \
    SELF_STORAGE_IMAGE="${SELF_STORAGE_IMAGE:-self-storage-app:release}" \
    docker-compose --env-file "$DEPLOY_DIR/compose.env" --project-directory "$PROJECT_DIR" \
      -p self-storage -f "$DEPLOY_DIR/docker-compose.yml" "$@"
}
load_pg_image_config() {
  local values
  values=$(python3 "$DEPLOY_DIR/pg-image-config.py") || return 1
  read -r SELF_STORAGE_POSTGRES_IMAGE SELF_STORAGE_POSTGRES_IMAGE_ID <<<"$values"
  export SELF_STORAGE_POSTGRES_IMAGE SELF_STORAGE_POSTGRES_IMAGE_ID
}
check_pg_image() {
  local info actual version
  info=$(docker image inspect -f '{{.Id}} {{.Os}}/{{.Architecture}}' "$SELF_STORAGE_POSTGRES_IMAGE" 2>/dev/null) || { fail '专属 PostgreSQL 镜像不存在'; return 1; }
  [[ $info == "$SELF_STORAGE_POSTGRES_IMAGE_ID linux/amd64" ]] || { fail 'PostgreSQL 镜像 ID 或架构不匹配'; return 1; }
  version=${SELF_STORAGE_POSTGRES_IMAGE#self-storage-postgres:}
  version=${version%-*}
  [[ $version =~ ^18\.[0-9]+(\.[0-9]+)?$ ]] || { fail 'PostgreSQL 版本标签无效'; return 1; }
  actual=$(docker run --rm --network none --platform linux/amd64 --read-only --memory 64m --tmpfs /var/lib/postgresql:rw,size=16m --entrypoint sh "$SELF_STORAGE_POSTGRES_IMAGE" -c 'postgres --version; printf "PGDATA=%s\n" "$PGDATA"' 2>/dev/null) || { fail 'PostgreSQL 版本检查容器启动失败'; return 1; }
  [[ $actual == $'postgres (PostgreSQL) '"$version"$'\nPGDATA=/var/lib/postgresql/18/docker' ]] || { fail 'PostgreSQL 二进制版本或 PGDATA 与 18 系列配置不符'; return 1; }
}
health_check() {
  curl --noproxy '*' -fsS --max-time 4 http://127.0.0.1:18110/api/health 2>/dev/null |
    python3 -c 'import json,sys; x=json.load(sys.stdin); sys.exit(0 if x.get("ok") is True and x.get("database")=="ready" else 1)' 2>/dev/null
}
check_compose() {
  local version
  [[ -f "$PROJECT_DIR/deploy/postgres-init.sh" && ! -L "$PROJECT_DIR/deploy/postgres-init.sh" ]] || { fail 'PostgreSQL 初始化挂载源缺失、为目录或符号链接'; return 1; }
  version=$(docker-compose version --short 2>/dev/null) || { fail 'docker-compose 不可用'; return 1; }
  [[ $version == 1.29.2 ]] || { fail '需要 docker-compose 1.29.2'; return 1; }
  compose config -q >/dev/null 2>&1 || { fail 'Compose 配置或环境文件不合法'; return 1; }
}
