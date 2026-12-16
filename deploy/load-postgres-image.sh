#!/usr/bin/env bash
# Load only an archive whose sole tag is this application's own PG tag.
set -euo pipefail
umask 077
source "$(dirname -- "$0")/common.sh"
require_root
guard_scope
load_pg_image_config
[[ $# == 2 && $2 =~ ^[a-f0-9]{64}$ && -f $1 && ! -L $1 ]] || { fail '用法: load-postgres-image.sh PG镜像.tar 传输前记录的SHA256'; exit 2; }
if docker image inspect "$SELF_STORAGE_POSTGRES_IMAGE" >/dev/null 2>&1; then
  check_pg_image || exit 1
  printf '%s\n' '专属 PostgreSQL 镜像已存在且 ID/架构匹配。'
  exit 0
fi
base=/var/lib/self-storage
[[ ! -L $base ]] || { fail '状态目录禁止符号链接'; exit 1; }
install -d -m 0700 "$base"
[[ $(stat -c '%u:%a' "$base") == 0:700 ]] || { fail '状态目录权限不安全'; exit 1; }
tmp=$(mktemp "$base/.pg-image.XXXXXXXX")
cleanup() { rm -f -- "$tmp"; }
trap cleanup EXIT
cp -- "$1" "$tmp"
[[ $(sha256sum "$tmp" | awk '{print $1}') == "$2" ]] || { fail 'PostgreSQL 镜像 SHA-256 不匹配'; exit 1; }
python3 "$DEPLOY_DIR/verify-image-archive.py" "$tmp" --tag "$SELF_STORAGE_POSTGRES_IMAGE" --image-id "$SELF_STORAGE_POSTGRES_IMAGE_ID"
# Recheck immediately before loading: an existing differing tag must not be overwritten.
if docker image inspect "$SELF_STORAGE_POSTGRES_IMAGE" >/dev/null 2>&1; then
  check_pg_image || exit 1
else
  docker load -i "$tmp" >/dev/null 2>&1 || { fail '专属 PostgreSQL 镜像装载失败'; exit 1; }
fi
check_pg_image
printf '%s\n' '专属 PostgreSQL 镜像 ID 与 linux/amd64 架构验证通过。'
