#!/usr/bin/env bash
# Disable only v2, recreate only the running app using its exact image ID.
set -euo pipefail
umask 077
source "$(dirname -- "$0")/common.sh"
strip_flags() { awk '!/^(CHAT_V2_ENABLED|CHAT_V2_USERS)=/'; }
if [[ ${1:-} == --filter-fixture && $# == 1 ]]; then strip_flags; exit 0; fi
[[ $# == 1 && $1 == --apply ]] || { fail '用法: disable-chat-v2.sh --apply'; exit 2; }
require_root; guard_scope; acquire_operation_lock; guard_scope
load_pg_image_config; check_compose
[[ ! -L $SELF_STORAGE_CONFIG_DIR && $(stat -c '%u:%a' "$SELF_STORAGE_CONFIG_DIR") == 0:700 ]] || { fail '配置目录权限不符'; exit 1; }
cfg=$SELF_STORAGE_CONFIG_DIR/app.env
[[ ! -L $cfg && -f $cfg && $(stat -c '%u:%a' "$cfg") == 0:600 ]] || { fail '应用配置权限不符'; exit 1; }
app=$(container_for app)
[[ -n $app && $(docker inspect -f '{{.State.Running}}' "$app") == true ]]
image=$(docker inspect -f '{{.Image}}' "$app")
[[ $image =~ ^sha256:[a-f0-9]{64}$ ]]
tmp=$(mktemp "${cfg}.disable-v2.XXXXXXXX"); trap 'rm -f -- "$tmp"' EXIT
strip_flags <"$cfg" >"$tmp"
cp -p -- "$cfg" "$(mktemp "${cfg}.before-disable-v2.XXXXXXXX")"
mv -f -- "$tmp" "$cfg"
export SELF_STORAGE_IMAGE=$image
compose up -d --no-deps --force-recreate app >/dev/null
for _ in $(seq 1 30); do
  if health_check; then printf '%s\n' '新版聊天已关闭，基础聊天与数据保留。'; exit 0; fi
  sleep 2
done
fail '新版开关已关闭，应用健康检查未通过。保留数据库与配置备份，请检查应用。'
