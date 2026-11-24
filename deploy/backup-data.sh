#!/usr/bin/env bash
set -euo pipefail
# Usage: sudo bash deploy/backup-data.sh /path/on/another/disk/or/remote-mount
DEST="${1:-}"
if [[ -z "$DEST" ]]; then echo "Usage: $0 BACKUP_DESTINATION" >&2; exit 2; fi
if [[ "${EUID}" -ne 0 ]]; then echo "Run as root" >&2; exit 1; fi
if [[ ! -d "$DEST" ]]; then echo "Backup destination must already exist and be mounted: $DEST" >&2; exit 1; fi
if [[ "$DEST" == /var/lib/velox* ]]; then echo "Choose a destination outside /var/lib/velox; same-volume backups do not protect against VPS disk loss." >&2; exit 1; fi
SRC_DEVICE="$(stat -c '%d' /var/lib/velox)"
ROOT_DEVICE="$(stat -c '%d' /)"
DEST_DEVICE="$(stat -c '%d' "$DEST")"
if [[ "$SRC_DEVICE" == "$DEST_DEVICE" || "$ROOT_DEVICE" == "$DEST_DEVICE" ]]; then echo "Backup destination must be on a separate filesystem from both Velox data and the VPS root disk. Mount an independent disk or remote backup volume first." >&2; exit 1; fi
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="$DEST/velox-$STAMP.tar.gz"
tar -czf "$OUT" -C / var/lib/velox/data etc/velox/velox.env etc/velox/storage.id
chmod 0600 "$OUT"
# Keep the newest 14 daily archives on the external destination.
mapfile -t OLD_BACKUPS < <(ls -1t "$DEST"/velox-*.tar.gz 2>/dev/null | tail -n +15 || true)
for old in "${OLD_BACKUPS[@]}"; do rm -f -- "$old"; done
echo "Created sensitive Velox backup: $OUT"
echo "Protect this archive: it contains encrypted provider keys AND the encryption secret needed to decrypt them."
