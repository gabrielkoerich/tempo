#!/usr/bin/env bash
# Fetch the tempo node binary, which prool spawns to run a local dev chain.
# Same path locally and in CI, so a test that passes here passes there.
set -euo pipefail

VERSION="${TEMPO_VERSION:-v1.14.0}"
DEST="${TEMPO_BIN_DIR:-$HOME/.tempo/bin}"

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64)  TARGET=aarch64-apple-darwin ;;
  Darwin-x86_64) TARGET=x86_64-apple-darwin ;;
  Linux-aarch64) TARGET=aarch64-unknown-linux-gnu ;;
  Linux-x86_64)  TARGET=x86_64-unknown-linux-gnu ;;
  *) echo "unsupported platform: $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac

if [ -x "$DEST/tempo" ] && "$DEST/tempo" --version 2>/dev/null | grep -q "${VERSION#v}"; then
  echo "tempo ${VERSION} already at $DEST/tempo"
  exit 0
fi

BASE="https://github.com/tempoxyz/tempo/releases/download/${VERSION}"
ARCHIVE="tempo-${VERSION}-${TARGET}.tar.gz"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "downloading ${ARCHIVE}"
curl -fsSL "${BASE}/${ARCHIVE}" -o "$WORK/$ARCHIVE"
curl -fsSL "${BASE}/${ARCHIVE}.sha256" -o "$WORK/$ARCHIVE.sha256"

# The published .sha256 is the bare digest, so compare it against ours
EXPECTED=$(tr -d '[:space:]' < "$WORK/$ARCHIVE.sha256" | awk '{print tolower($0)}' | grep -oE '[0-9a-f]{64}')
ACTUAL=$(shasum -a 256 "$WORK/$ARCHIVE" | cut -d' ' -f1)
if [ "$EXPECTED" != "$ACTUAL" ]; then
  echo "checksum mismatch: expected $EXPECTED, got $ACTUAL" >&2
  exit 1
fi
echo "checksum ok"

mkdir -p "$DEST"
# The archive is a single bare binary named for the target, not a directory
tar xzf "$WORK/$ARCHIVE" -C "$WORK"
mv "$WORK/tempo-${VERSION}-${TARGET}" "$DEST/tempo"
chmod +x "$DEST/tempo"
"$DEST/tempo" --version
echo "installed to $DEST/tempo"
