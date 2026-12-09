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
URL="https://github.com/${REPO}/releases/latest/download/${ASSET}"

mkdir -p "$INSTALL_DIR"
echo "Installing easier (${OS}/${ARCH}) to ${INSTALL_DIR}/easier ..."
curl -fsSL "$URL" -o "${INSTALL_DIR}/easier"
chmod +x "${INSTALL_DIR}/easier"

echo ""
echo "✓ Installed easier to ${INSTALL_DIR}/easier"
case ":$PATH:" in
  *":$INSTALL_DIR:"*) ;;
  *) echo "Add to your PATH: export PATH=\"$INSTALL_DIR:\$PATH\"" ;;
esac
echo "Get started: easier login --email you@company.com"
