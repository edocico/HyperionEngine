#!/bin/sh
# Portable launcher for the chrome-devtools-gpu MCP server (Darwin and Linux).
# Invoked by .agents/mcp_config.json and .mcp.json.

set -e

PRINT_CMD=0
if [ "${1:-}" = "--print-cmd" ]; then
  PRINT_CMD=1
  shift
fi

OS=${HYPERION_MCP_OS:-$(uname -s)}

case $OS in
  Darwin)
    PROFILE_DIR="${HOME}/.cache/chrome-devtools-mcp/chrome-profile-webgpu"
    set -- npx -y chrome-devtools-mcp@latest \
      "--userDataDir=$PROFILE_DIR" \
      --chromeArg=--enable-webgpu-developer-features \
      ${1+"$@"}
    ;;
  Linux)
    CACHE_ROOT=${XDG_CACHE_HOME:-${HOME}/.cache}
    PROFILE_DIR="${CACHE_ROOT%/}/chrome-devtools-mcp/chrome-profile-webgpu"
    set -- npx -y chrome-devtools-mcp@latest \
      "--userDataDir=$PROFILE_DIR" \
      --chromeArg=--enable-unsafe-webgpu \
      --chromeArg=--enable-features=Vulkan \
      --chromeArg=--use-angle=vulkan \
      --chromeArg=--use-webgpu-power-preference=default-low-power \
      ${1+"$@"}
    ;;
  *)
    printf 'mcp-chrome-gpu: unsupported OS: %s\n' "$OS" >&2
    exit 2
    ;;
esac

if [ "$PRINT_CMD" -eq 1 ]; then
  for arg in "$@"; do
    printf '%s\n' "$arg"
  done
  exit 0
fi

exec "$@"
