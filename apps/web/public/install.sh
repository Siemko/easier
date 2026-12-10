#!/usr/bin/env sh
set -eu

REPO="Siemko/easier"
INSTALL_DIR="${EASIER_INSTALL_DIR:-$HOME/.local/bin}"

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"

case "$OS" in
  darwin) OS="darwin" ;;
  linux)  OS="linux" ;;
  *) echo "Unsupported OS: $OS" >&2; exit 1 ;;
esac

case "$ARCH" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|amd64)  ARCH="x64" ;;
  *) echo "Unsupported architecture: $ARCH" >&2; exit 1 ;;
esac

ASSET="easier-${OS}-${ARCH}"
BASE_URL="https://github.com/${REPO}/releases/latest/download"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    echo "Error: neither sha256sum nor shasum is available to verify the download." >&2
    return 1
  fi
}

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

mkdir -p "$INSTALL_DIR"
echo "Installing easier (${OS}/${ARCH}) to ${INSTALL_DIR}/easier ..."
curl -fsSL "${BASE_URL}/${ASSET}" -o "${TMP_DIR}/${ASSET}"

if curl -fsSL "${BASE_URL}/SHA256SUMS" -o "${TMP_DIR}/SHA256SUMS" 2>/dev/null; then
  EXPECTED="$(awk -v f="$ASSET" '$2 == f || $2 == "*" f {print $1; exit}' "${TMP_DIR}/SHA256SUMS")"
  if [ -z "$EXPECTED" ]; then
    echo "Error: no checksum for ${ASSET} in SHA256SUMS; refusing to install." >&2
    exit 1
  fi
  ACTUAL="$(sha256_of "${TMP_DIR}/${ASSET}")"
  if [ "$ACTUAL" != "$EXPECTED" ]; then
    echo "Error: checksum mismatch for ${ASSET} (expected ${EXPECTED}, got ${ACTUAL}); refusing to install." >&2
    exit 1
  fi
  echo "✓ Verified SHA-256 checksum"
else
  echo "Warning: SHA256SUMS not found for this release; skipping checksum verification." >&2
fi

chmod +x "${TMP_DIR}/${ASSET}"
mv "${TMP_DIR}/${ASSET}" "${INSTALL_DIR}/easier"

echo ""
echo "✓ Installed easier to ${INSTALL_DIR}/easier"
case ":$PATH:" in
  *":$INSTALL_DIR:"*) ;;
  *) echo "Add to your PATH: export PATH=\"$INSTALL_DIR:\$PATH\"" ;;
esac
echo "Get started: create a CLI token at https://www.easier.sh, then run: easier login --token <token>"
