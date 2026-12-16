#!/usr/bin/env bash
# Developer side only. Writes a new app image archive plus SHA-256 manifest.
set -euo pipefail
umask 077
HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
ROOT="$(cd -- "$HERE/.." && pwd -P)"
[[ $# == 1 && -d $1 && ! -L $1 ]] || { printf '%s\n' '用法: build-release.sh 已存在的输出目录' >&2; exit 2; }
out=$(cd -- "$1" && pwd -P)
archive="$out/self-storage-app-linux-amd64.tar"
manifest="$out/self-storage-app-linux-amd64.manifest.json"
[[ ! -e $archive && ! -e $manifest && ! -L $archive && ! -L $manifest ]] || { printf '%s\n' '输出文件已存在，停止以避免覆盖。' >&2; exit 1; }
base='node:24.20.0-bookworm-slim'
base_id='sha256:59c575db86dccc264e6b71c316548f05a5c3c7a9aa1c112dc019807e651fd06b'
[[ $(docker image inspect -f '{{.Id}} {{.Os}}/{{.Architecture}}' "$base" 2>/dev/null) == "$base_id linux/amd64" ]] || { printf '%s\n' '预拉的 Node 基础镜像 ID 或架构不匹配。' >&2; exit 1; }
lock_before=$(python3 "$HERE/lockfile.py" "$ROOT")
source_before=$(python3 "$HERE/source-fingerprint.py" "$ROOT")
build_tag="self-storage-app:build-$(date -u +%s)-$$"
if docker image inspect "$build_tag" >/dev/null 2>&1; then printf '%s\n' '本次临时镜像标签已存在。' >&2; exit 1; fi
tmp=$(mktemp "$out/.self-storage-app.XXXXXXXX")
tmp_manifest=$(mktemp "$out/.self-storage-manifest.XXXXXXXX")
app_id=''
cleanup() {
  rm -f -- "$tmp" "$tmp_manifest"
  if [[ -n $app_id && $(docker image inspect -f '{{.Id}}' "$build_tag" 2>/dev/null || true) == "$app_id" ]]; then docker image rm "$build_tag" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT
if ! docker buildx build --platform linux/amd64 --load --build-arg "SELF_STORAGE_SOURCE_SHA=$source_before" --tag "$build_tag" "$ROOT"; then printf '%s\n' '应用镜像构建失败。' >&2; exit 1; fi
app_info=$(docker image inspect -f '{{.Id}} {{.Os}}/{{.Architecture}}' "$build_tag")
read -r app_id platform <<<"$app_info"
[[ $platform == linux/amd64 && $app_id =~ ^sha256:[a-f0-9]{64}$ ]] || { printf '%s\n' '应用镜像架构或 ID 不正确。' >&2; exit 1; }
[[ $(python3 "$HERE/lockfile.py" "$ROOT") == "$lock_before" ]] || { printf '%s\n' '构建期间 lockfile 已变化，停止打包。' >&2; exit 1; }
[[ $(python3 "$HERE/source-fingerprint.py" "$ROOT") == "$source_before" && $(docker image inspect -f '{{ index .Config.Labels "io.r2drive.self-storage.source-sha" }}' "$build_tag") == "$source_before" ]] || { printf '%s\n' '构建期间源码已变化或镜像指纹不符。' >&2; exit 1; }
if docker image inspect self-storage-app:release >/dev/null 2>&1; then
  [[ $(docker image inspect -f '{{ index .Config.Labels "io.r2drive.self-storage" }}' self-storage-app:release) == managed ]] || { printf '%s\n' '发布标签已被其他镜像占用。' >&2; exit 1; }
fi
docker tag "$app_id" self-storage-app:release
docker image save -o "$tmp" self-storage-app:release
python3 "$HERE/verify-image-archive.py" "$tmp"
[[ $(python3 "$HERE/lockfile.py" "$ROOT") == "$lock_before" ]] || { printf '%s\n' '打包期间 lockfile 已变化，停止输出。' >&2; exit 1; }
[[ $(python3 "$HERE/source-fingerprint.py" "$ROOT") == "$source_before" ]] || { printf '%s\n' '打包期间源码已变化，停止输出。' >&2; exit 1; }
# Use the final file name in the manifest; create files without replacing existing outputs.
mv -- "$tmp" "$archive"
python3 "$HERE/write-build-manifest.py" "$archive" "$tmp_manifest" "$app_id" "$base_id" "$lock_before" "$source_before"
mv -- "$tmp_manifest" "$manifest"
printf '应用镜像: %s\n清单: %s\n' "$archive" "$manifest"
