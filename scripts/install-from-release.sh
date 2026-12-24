#!/usr/bin/env bash
set -euo pipefail

REPO="${API_RELAY_REPO:-Floatw007/antigravity-api-relay}"
ASSET_PREFIX="api-relay-v"
TARGET_DIR="${ANTIGRAVITY_PLUGINS_DIR:-$HOME/.gemini/config/plugins}/api-relay"

resolve_token() {
  if [ -n "${GH_TOKEN:-}" ]; then
    echo "$GH_TOKEN"
  elif [ -n "${GITHUB_TOKEN:-}" ]; then
    echo "$GITHUB_TOKEN"
  elif command -v gh >/dev/null 2>&1; then
    gh auth token 2>/dev/null || true
  fi
}

TOKEN="$(resolve_token)"
AUTH_ARGS=()
if [ -n "$TOKEN" ]; then
  AUTH_ARGS=(-H "Authorization: Bearer $TOKEN")
fi

echo "Checking latest release for $REPO..."
META="$(curl -fsSL -H "Accept: application/vnd.github+json" -H "User-Agent: api-relay-installer" "${AUTH_ARGS[@]}" "https://api.github.com/repos/$REPO/releases/latest")"

ARCHIVE_INFO="$(node -e '
const data = JSON.parse(process.argv[1]);
const prefix = process.argv[2];
const archive = (data.assets || []).find(a => a.name && a.name.startsWith(prefix) && a.name.endsWith(".tar.gz"));
const sums = (data.assets || []).find(a => a.name === "SHA256SUMS.txt");
if (!archive || !sums) { console.error("Release missing archive or SHA256SUMS.txt"); process.exit(1); }
console.log(JSON.stringify({ tag: data.tag_name, archiveName: archive.name, archiveUrl: archive.url, sumsUrl: sums.url }));
' "$META" "$ASSET_PREFIX")"

TAG="$(node -e 'console.log(JSON.parse(process.argv[1]).tag)' "$ARCHIVE_INFO")"
ARCHIVE_NAME="$(node -e 'console.log(JSON.parse(process.argv[1]).archiveName)' "$ARCHIVE_INFO")"
ARCHIVE_URL="$(node -e 'console.log(JSON.parse(process.argv[1]).archiveUrl)' "$ARCHIVE_INFO")"
SUMS_URL="$(node -e 'console.log(JSON.parse(process.argv[1]).sumsUrl)' "$ARCHIVE_INFO")"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "Downloading $ARCHIVE_NAME ($TAG)..."
curl -fsSL -L -H "Accept: application/octet-stream" -H "User-Agent: api-relay-installer" "${AUTH_ARGS[@]}" "$ARCHIVE_URL" -o "$TMP_DIR/$ARCHIVE_NAME"
curl -fsSL -L -H "Accept: application/octet-stream" -H "User-Agent: api-relay-installer" "${AUTH_ARGS[@]}" "$SUMS_URL" -o "$TMP_DIR/SHA256SUMS.txt"

echo "Verifying SHA256 checksum..."
(cd "$TMP_DIR" && grep " $ARCHIVE_NAME\$" SHA256SUMS.txt | sha256sum -c -)

echo "Installing to $TARGET_DIR..."
STAGE_DIR="$TMP_DIR/stage"
mkdir -p "$STAGE_DIR" "$TARGET_DIR"
tar -xzf "$TMP_DIR/$ARCHIVE_NAME" -C "$STAGE_DIR"
cp -a "$STAGE_DIR/." "$TARGET_DIR/"
[ -f "$TARGET_DIR/server/mcp-server.mjs" ] && chmod 755 "$TARGET_DIR/server/mcp-server.mjs"

echo "Done! api-relay $TAG installed into $TARGET_DIR (existing plugin_data preserved)."
echo "Please restart api-relay in Antigravity Plugins Manager if it was already running."
