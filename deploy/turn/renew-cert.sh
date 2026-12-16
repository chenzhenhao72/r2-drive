#!/bin/bash
set -euo pipefail
[[ ${RENEWED_LINEAGE:-} == /etc/letsencrypt/live/drive.example.com ]] || exit 0
target=/etc/self-storage-turn
[[ -d $target && ! -L $target ]] || exit 1
for f in fullchain.pem privkey.pem; do
  install -m 0440 -o root -g 63978 "$RENEWED_LINEAGE/$f" "$target/.$f.new"
  mv -T "$target/.$f.new" "$target/$f"
done
if systemctl is-active --quiet self-storage-turn; then systemctl restart self-storage-turn; fi
