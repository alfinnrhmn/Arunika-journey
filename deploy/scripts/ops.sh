#!/bin/sh
# Menjalankan skrip operasional di dalam container aplikasi (bundel dist/ops/, dibuat saat build image).
#
#   deploy/scripts/ops.sh create-user --email owner@contoh.id --name "Nama Lengkap" --role owner
#   deploy/scripts/ops.sh reset-link --email staf@contoh.id
#   deploy/scripts/ops.sh reset-2fa --email staf@contoh.id
#   deploy/scripts/ops.sh housekeeping        # cocok untuk cron, mis. tiap 15 menit
#   deploy/scripts/ops.sh send-outbox
#   deploy/scripts/ops.sh media-thumbs
#   deploy/scripts/ops.sh media-upload-foto --dir /tmp/foto   # foto bawaan ke wadah media (sekali)
#
# Sandi create-user diketik di terminal (tersembunyi). Tanpa terminal (cron), perintah berjalan tanpa TTY.
set -eu
. "$(dirname "$0")/lib.sh"
load_env

name="${1:-}"
case "$name" in
  create-user|reset-link|reset-2fa|housekeeping|send-outbox|media-thumbs|media-upload-foto) shift ;;
  *)
    echo "Pemakaian: deploy/scripts/ops.sh <create-user|reset-link|reset-2fa|housekeeping|send-outbox|media-thumbs|media-upload-foto> [argumen]" >&2
    exit 2
    ;;
esac

if [ -t 0 ] && [ -t 1 ]; then
  compose exec app node "dist/ops/$name.mjs" "$@"
else
  compose exec -T app node "dist/ops/$name.mjs" "$@"
fi
