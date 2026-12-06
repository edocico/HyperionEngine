#!/bin/sh
# Hermetic tests for scripts/mcp-chrome-gpu.sh and MCP JSON config parity.
# Runs under sh, dash, or bash from any cwd.

set -eu

HERE=$(CDPATH= cd "$(dirname "$0")" && pwd)
ROOT=$(CDPATH= cd "$HERE/.." && pwd)
SCRIPT="$HERE/mcp-chrome-gpu.sh"
PASS=0
FAIL=0

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  FAIL=$((FAIL + 1))
}

pass() {
  printf 'ok   %s\n' "$1"
  PASS=$((PASS + 1))
}

assert_eq() {
  _ae_name=$1
  _ae_expected=$2
  _ae_actual=$3
  if [ "$_ae_expected" = "$_ae_actual" ]; then
    pass "$_ae_name"
  else
    fail "$_ae_name"
    printf '  expected:\n%s\n  actual:\n%s\n' "$_ae_expected" "$_ae_actual" >&2
  fi
}

assert_not_contains() {
  _anc_name=$1
  _anc_needle=$2
  _anc_haystack=$3
  case $_anc_haystack in
    *"$_anc_needle"*)
      fail "$_anc_name (unexpectedly contained '$_anc_needle')"
      ;;
    *)
      pass "$_anc_name"
      ;;
  esac
}

# 1. Darwin branch
if [ -f "$SCRIPT" ]; then
  DARWIN_OUT=$(HYPERION_MCP_OS=Darwin HOME=/tmp/fake-mac-home XDG_CACHE_HOME=/tmp/ignored-xdg sh "$SCRIPT" --print-cmd 2>&1) || DARWIN_OUT="EXIT_ERR:$DARWIN_OUT"
else
  DARWIN_OUT="MISSING_SCRIPT"
fi
DARWIN_EXPECTED="npx
-y
chrome-devtools-mcp@latest
--userDataDir=/tmp/fake-mac-home/.cache/chrome-devtools-mcp/chrome-profile-webgpu
--chromeArg=--enable-webgpu-developer-features"
assert_eq "darwin exact args (ignores XDG_CACHE_HOME)" "$DARWIN_EXPECTED" "$DARWIN_OUT"
assert_not_contains "darwin omits --enable-unsafe-webgpu" "--enable-unsafe-webgpu" "$DARWIN_OUT"
assert_not_contains "darwin omits Vulkan" "Vulkan" "$DARWIN_OUT"
assert_not_contains "darwin omits default-low-power" "default-low-power" "$DARWIN_OUT"
assert_not_contains "darwin omits hardcoded /Users/" "/Users/" "$DARWIN_OUT"

# 2. Linux branch without XDG_CACHE_HOME (empty and unset)
if [ -f "$SCRIPT" ]; then
  LINUX_EMPTY_XDG=$(HYPERION_MCP_OS=Linux HOME=/tmp/fake-linux-home XDG_CACHE_HOME="" sh "$SCRIPT" --print-cmd 2>&1) || LINUX_EMPTY_XDG="EXIT_ERR:$LINUX_EMPTY_XDG"
  LINUX_UNSET_XDG=$(env -u XDG_CACHE_HOME HYPERION_MCP_OS=Linux HOME=/tmp/fake-linux-home sh "$SCRIPT" --print-cmd 2>&1) || LINUX_UNSET_XDG="EXIT_ERR:$LINUX_UNSET_XDG"
else
  LINUX_EMPTY_XDG="MISSING_SCRIPT"
  LINUX_UNSET_XDG="MISSING_SCRIPT"
fi
LINUX_EXPECTED="npx
-y
chrome-devtools-mcp@latest
--userDataDir=/tmp/fake-linux-home/.cache/chrome-devtools-mcp/chrome-profile-webgpu
--chromeArg=--enable-unsafe-webgpu
--chromeArg=--enable-features=Vulkan
--chromeArg=--use-angle=vulkan
--chromeArg=--use-webgpu-power-preference=default-low-power"
assert_eq "linux exact args with empty XDG_CACHE_HOME" "$LINUX_EXPECTED" "$LINUX_EMPTY_XDG"
assert_eq "linux exact args with unset XDG_CACHE_HOME" "$LINUX_EXPECTED" "$LINUX_UNSET_XDG"

# 3. Linux branch with custom XDG_CACHE_HOME
if [ -f "$SCRIPT" ]; then
  LINUX_CUSTOM_XDG=$(HYPERION_MCP_OS=Linux HOME=/tmp/fake-linux-home XDG_CACHE_HOME=/tmp/custom-cache sh "$SCRIPT" --print-cmd 2>&1) || LINUX_CUSTOM_XDG="EXIT_ERR:$LINUX_CUSTOM_XDG"
else
  LINUX_CUSTOM_XDG="MISSING_SCRIPT"
fi
LINUX_CUSTOM_EXPECTED="npx
-y
chrome-devtools-mcp@latest
--userDataDir=/tmp/custom-cache/chrome-devtools-mcp/chrome-profile-webgpu
--chromeArg=--enable-unsafe-webgpu
--chromeArg=--enable-features=Vulkan
--chromeArg=--use-angle=vulkan
--chromeArg=--use-webgpu-power-preference=default-low-power"
assert_eq "linux uses custom XDG_CACHE_HOME" "$LINUX_CUSTOM_EXPECTED" "$LINUX_CUSTOM_XDG"

# 4. Passthrough args with spaces
if [ -f "$SCRIPT" ]; then
  PASSTHROUGH_OUT=$(HYPERION_MCP_OS=Darwin HOME=/tmp/fake-mac-home sh "$SCRIPT" --print-cmd --extra "hello world" 2>&1) || PASSTHROUGH_OUT="EXIT_ERR:$PASSTHROUGH_OUT"
else
  PASSTHROUGH_OUT="MISSING_SCRIPT"
fi
PASSTHROUGH_EXPECTED="$DARWIN_EXPECTED
--extra
hello world"
assert_eq "passthrough preserves arguments with spaces" "$PASSTHROUGH_EXPECTED" "$PASSTHROUGH_OUT"

# 5. Unsupported OS exits 2 with stderr message
if [ -f "$SCRIPT" ]; then
  set +e
  UNSUPPORTED_ERR=$(HYPERION_MCP_OS=Windows_NT sh "$SCRIPT" --print-cmd 2>&1 >/dev/null)
  UNSUPPORTED_RC=$?
  set -e
else
  UNSUPPORTED_ERR=""
  UNSUPPORTED_RC=127
fi
assert_eq "unsupported OS exits 2" "2" "$UNSUPPORTED_RC"
if [ -n "$UNSUPPORTED_ERR" ]; then
  pass "unsupported OS writes stderr message"
else
  fail "unsupported OS writes stderr message"
fi

# 6. JSON consistency of .agents/mcp_config.json and .mcp.json
for cfg in "$ROOT/.agents/mcp_config.json" "$ROOT/.mcp.json"; do
  rel=${cfg#"$ROOT/"}
  if jq empty "$cfg" >/dev/null 2>&1; then
    pass "$rel is valid JSON"
  else
    fail "$rel is valid JSON"
    continue
  fi
  cmd=$(jq -r '.mcpServers["chrome-devtools-gpu"].command // empty' "$cfg")
  args_json=$(jq -c '.mcpServers["chrome-devtools-gpu"].args // empty' "$cfg")
  assert_eq "$rel chrome-devtools-gpu command is sh" "sh" "$cmd"
  assert_eq "$rel chrome-devtools-gpu args" '["scripts/mcp-chrome-gpu.sh"]' "$args_json"
  raw=$(cat "$cfg")
  assert_not_contains "$rel has no hardcoded /Users/" "/Users/" "$raw"
done

printf '%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
