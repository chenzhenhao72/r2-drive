#!/usr/bin/env bash
set -euo pipefail
umask 077
source "$(dirname -- "$0")/common.sh"
require_root
guard_scope
db=$(container_for db)
[[ -n $db ]] || { fail '专用数据库容器不存在'; exit 1; }
base=/var/lib/self-storage
[[ ! -L $base && ! -L $base/backups ]] || { fail '备份目录禁止符号链接'; exit 1; }
install -d -m 0700 "$base" "$base/backups"
[[ $(stat -c '%u:%a' "$base/backups") == 0:700 ]] || { fail '备份目录权限不安全'; exit 1; }
tmp=$(mktemp "$base/backups/.dump.XXXXXXXX")
cleanup() { rm -f -- "$tmp"; }
trap cleanup EXIT
if ! docker exec "$db" pg_dump -U self_storage -d self_storage -Fc --no-owner --no-acl >"$tmp" 2>/dev/null; then
  fail 'pg_dump 失败，未生成备份'; exit 1
fi
if [[ ! -s $tmp ]] || ! docker exec -i "$db" pg_restore --list <"$tmp" >/dev/null 2>&1; then
  fail '备份完整性检查失败'; exit 1
fi
final="$base/backups/self-storage-$(date -u +%Y%m%dT%H%M%SZ)-$$.dump"
[[ ! -e $final ]] || { fail '备份文件已存在'; exit 1; }
mv -- "$tmp" "$final"
sha256sum "$final" | awk '{print $1}' >"$final.sha256"
printf '数据库备份已创建并通过归档读取检查: %s\n' "$final"
