#!/bin/sh
# Cross-compile standalone pure-Go qaunxi release binaries and checksums.
set -eu

version=${1:-v0.2.2}
out=${2:-dist/release}

cd "$(dirname "$0")/.."
mkdir -p "$out"
rm -f "$out"/qaunxi-* "$out"/SHA256SUMS.txt

build() {
  goos=$1
  goarch=$2
  name=$3
  echo "building $name ($goos/$goarch, version=$version)"
  CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
    go build -trimpath -ldflags "-s -w -X main.version=$version" \
    -o "$out/$name" ./cmd/qaunxi
}

build linux   amd64 qaunxi-linux-amd64
build linux   arm64 qaunxi-linux-arm64
build darwin  arm64 qaunxi-darwin-arm64
build windows amd64 qaunxi-windows-amd64.exe

(
  cd "$out"
  sha256sum qaunxi-* > SHA256SUMS.txt
)
ls -lh "$out"
