#!/bin/sh
# Install one binary. Pin optional extensions to this checkout, never the caller's.
set -eu
dest=${QAUNXI_BIN_DIR:-"$HOME/.local/bin"}
mkdir -p "$dest"
dest=$(cd "$dest" && pwd -P)
cd "$(dirname "$0")/.."
root=$(pwd -P)
flags="-s -w '-X=main.stateRoot=$root/.qaunxi'"
case "${1:-}" in
  --with-extensions)
    node=$(node -p 'process.execPath')
    flags="$flags '-X=main.node=$node' '-X=main.extension=$root/src/cli.ts'" ;;
  '') ;;
  *) echo 'usage: scripts/install-native.sh [--with-extensions]' >&2; exit 2 ;;
esac
tmp=$(mktemp -d "$dest/.qaunxi-build.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
CGO_ENABLED=0 go build -trimpath -ldflags "$flags" -o "$tmp/qaunxi" ./cmd/qaunxi
"$tmp/qaunxi" --engine
if [ -f "$dest/qaunxi" ]; then
  backup="$dest/qaunxi.bak-$(date +%Y%m%d-%H%M%S)-$$"
  cp -p "$dest/qaunxi" "$backup"
  echo "Backup $backup"
fi
mv "$tmp/qaunxi" "$dest/qaunxi"
echo "Installed $dest/qaunxi"
