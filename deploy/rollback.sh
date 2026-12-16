#!/usr/bin/env bash
# App-only rollback. Never stop/remove DB, its volume or R2.
set -euo pipefail
umask 077
source "$(dirname -- "$0")/common.sh"
require_root
guard_scope
acquire_operation_lock
guard_scope
[[ $# == 1 && ( $1 == --stop || $1 == --schema-compatible ) ]] || { fail '用法: rollback.sh --stop | --schema-compatible'; exit 2; }
app=$(container_for app)
if [[ $1 == --stop ]]; then
  if [[ -n $app ]]; then
    docker stop "$app" >/dev/null || { fail '应用容器停止失败'; exit 1; }
    printf '%s\n' '已停止本应用；数据库卷和 R2 保留。'
  else
    printf '%s\n' '本应用容器不存在；数据库卷和 R2 保留。'
  fi
  exit 0
fi
state=/var/lib/self-storage/rollback-image-id
[[ -f $state && ! -L $state && $(stat -c '%u:%a' "$state") == 0:600 ]] || { fail '没有受保护的上一版镜像记录；可使用 --stop'; exit 1; }
old=$(cat "$state")
[[ $old =~ ^sha256:[a-f0-9]{64}$ ]] || { fail '上一版镜像记录格式不正确'; exit 1; }
docker image inspect "$old" >/dev/null 2>&1 || { fail '上一版镜像不存在'; exit 1; }
load_pg_image_config
check_pg_image
check_compose
[[ -n $app && $(docker inspect -f '{{.State.Running}}' "$app") == true ]] || { fail '当前应用未运行；请先处理当前状态'; exit 1; }
current=$(docker inspect -f '{{.Image}}' "$app")
[[ $current =~ ^sha256:[a-f0-9]{64}$ ]] || { fail '当前应用镜像 ID 不正确'; exit 1; }
db=$(container_for db)
[[ -n $db ]] || { fail '专用数据库不存在'; exit 1; }
restore_needed=1
restore_original() {
  local status current_container restore_schema
  if [[ $restore_needed == 1 ]]; then
    # Stop any candidate first; an old app must never be restarted blindly.
    if ! guard_scope; then printf '%s\n' '项目范围检查失败，保持当前状态。' >&2; return; fi
    current_container=$(container_for app 2>/dev/null || true)
    if [[ -n $current_container ]]; then
      status=$(docker inspect -f '{{.State.Running}}' "$current_container" 2>/dev/null || true)
      if [[ $status == true ]]; then docker stop "$current_container" >/dev/null 2>&1 || { printf '%s\n' '应用停止失败，请人工检查。' >&2; return; }; fi
      [[ $(docker inspect -f '{{.State.Running}}' "$current_container" 2>/dev/null || true) == false ]] || { printf '%s\n' '应用状态不明确，保持停止。' >&2; return; }
    fi
    if ! restore_schema=$(db_schema_state "$db") || ! image_allowed_for_schema "$current" "$restore_schema"; then
      printf '%s\n' '数据库迁移状态或原镜像能力不允许恢复；应用保持停止。' >&2; return
    fi
    if docker inspect "$app" >/dev/null 2>&1; then
      [[ $(docker inspect -f '{{.Image}}' "$app" 2>/dev/null || true) == "$current" ]] || { printf '%s\n' '原容器镜像已变化，保持停止。' >&2; return; }
      status=$(docker inspect -f '{{.State.Running}}' "$app" 2>/dev/null || true)
      if [[ $status != true ]]; then docker start "$app" >/dev/null 2>&1 || true; fi
      status=$(docker inspect -f '{{.State.Running}}' "$app" 2>/dev/null || true)
      if [[ $status == true ]]; then printf '%s\n' '已恢复原应用容器运行；健康状态需另行确认。' >&2; return; fi
    fi
    # Compose may already have replaced the original container; restore its exact image ID.
    export SELF_STORAGE_IMAGE=$current
    if compose up -d --no-deps --force-recreate app >/dev/null 2>&1; then
      printf '%s\n' '已尝试按原镜像恢复应用；健康状态需另行确认。' >&2
    else
      printf '%s\n' '原应用恢复失败，请立即人工检查；数据库卷和 R2 保留。' >&2
    fi
  fi
}
trap restore_original EXIT
# Stop completes before inspecting DB: no in-flight app handler can start a new purge.
docker stop "$app" >/dev/null || { fail '停止当前应用失败'; exit 1; }
[[ $(docker inspect -f '{{.State.Running}}' "$app") == false ]] || { fail '当前应用未完全停止'; exit 1; }
# Refuse active competing DB sessions as well as any partially completed purge.
query="SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()) THEN 'BUSY' WHEN EXISTS (SELECT 1 FROM public.nodes WHERE purge_started_at IS NOT NULL) THEN 'PENDING' ELSE 'CLEAR' END;"
if ! purge=$(docker exec "$db" psql -XAt -v ON_ERROR_STOP=1 -U self_storage -d self_storage -c "$query" 2>/dev/null); then
  fail '清理状态查询失败，终止回滚'; exit 1
fi
[[ $purge == CLEAR ]] || { fail '存在未完成清理或其他数据库连接，终止回滚'; exit 1; }
schema=$(db_schema_state "$db") || { fail '数据库迁移状态检查失败，终止回滚'; exit 1; }
image_allowed_for_schema "$old" "$schema" || { fail '旧镜像与数据库生命周期不兼容，终止回滚'; exit 1; }
cap=$(docker image inspect -f '{{ index .Config.Labels "io.r2drive.self-storage.purge-guard" }}' "$old" 2>/dev/null || true)
lifecycle=$(docker image inspect -f '{{ index .Config.Labels "io.r2drive.self-storage.lifecycle" }}' "$old" 2>/dev/null || true)
[[ $cap == v1 || $lifecycle == logical-retention-v1 ]] || { fail '旧镜像缺少清理状态或逻辑保留能力标记，终止回滚'; exit 1; }
export SELF_STORAGE_IMAGE=$old
if ! compose up -d --no-deps --force-recreate app >/dev/null 2>&1; then fail '应用回滚启动失败'; exit 1; fi
for _ in $(seq 1 30); do
  if health_check; then restore_needed=0; printf '%s\n' '应用版本已回滚并通过数据库健康检查；数据库与 R2 保留。'; exit 0; fi
  sleep 2
done
fail '上一版应用健康检查失败，准备恢复原镜像'
exit 1
