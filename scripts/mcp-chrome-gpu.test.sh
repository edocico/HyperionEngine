#!/bin/sh
# Hermetic tests for the cwd-independent chrome-devtools-gpu launcher in
# .agents/mcp_config.json and .mcp.json. Runs under sh, dash, or bash.

set -eu

HERE=$(CDPATH= cd "$(dirname "$0")" && pwd)
ROOT=$(CDPATH= cd "$HERE/.." && pwd)
PASS=0
FAIL=0

TMPWORK=$(mktemp -d)
trap 'rm -rf "$TMPWORK"' EXIT
mkdir -p "$TMPWORK/bin"

cat > "$TMPWORK/bin/uname" << 'EOF'
#!/bin/sh
if [ -n "${FAKE_UNAME:-}" ]; then
  printf '%s\n' "$FAKE_UNAME"
  exit 0
fi
exec /usr/bin/uname ${1+"$@"}
EOF

cat > "$TMPWORK/bin/npx" << 'EOF'
#!/bin/sh
printf 'npx\n'
for a in ${1+"$@"}; do
  printf '%s\n' "$a"
done
EOF

chmod +x "$TMPWORK/bin/uname" "$TMPWORK/bin/npx"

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

# 1. JSON consistency of .agents/mcp_config.json and .mcp.json
for cfg in "$ROOT/.agents/mcp_config.json" "$ROOT/.mcp.json"; do
  rel=${cfg#"$ROOT/"}
  if jq empty "$cfg" >/dev/null 2>&1; then
    pass "$rel is valid JSON"
  else
    fail "$rel is valid JSON"
    continue
  fi
  cmd=$(jq -r '.mcpServers["chrome-devtools-gpu"].command // empty' "$cfg")
  arg_len=$(jq -r '.mcpServers["chrome-devtools-gpu"].args | length // 0' "$cfg")
  arg0=$(jq -r '.mcpServers["chrome-devtools-gpu"].args[0] // empty' "$cfg")
  assert_eq "$rel chrome-devtools-gpu command is sh" "sh" "$cmd"
  assert_eq "$rel chrome-devtools-gpu has 2 args" "2" "$arg_len"
  assert_eq "$rel chrome-devtools-gpu args[0] is -c" "-c" "$arg0"
  raw=$(cat "$cfg")
  assert_not_contains "$rel has no hardcoded /Users/" "/Users/" "$raw"
done

AGENTS_OBJ=$(jq -cS '.mcpServers["chrome-devtools-gpu"]' "$ROOT/.agents/mcp_config.json")
CLAUDE_OBJ=$(jq -cS '.mcpServers["chrome-devtools-gpu"]' "$ROOT/.mcp.json")
assert_eq ".agents/mcp_config.json and .mcp.json match for chrome-devtools-gpu" "$AGENTS_OBJ" "$CLAUDE_OBJ"

CMD=$(jq -r '.mcpServers["chrome-devtools-gpu"].command // empty' "$ROOT/.agents/mcp_config.json")
ARG0=$(jq -r '.mcpServers["chrome-devtools-gpu"].args[0] // empty' "$ROOT/.agents/mcp_config.json")
ARG1=$(jq -r '.mcpServers["chrome-devtools-gpu"].args[1] // empty' "$ROOT/.agents/mcp_config.json")

run_from_tmp() {
  (
    cd /tmp
    if [ -n "$ARG1" ]; then
      PATH="$TMPWORK/bin:$PATH" "$CMD" "$ARG0" "$ARG1"
    else
      PATH="$TMPWORK/bin:$PATH" "$CMD" "$ARG0"
    fi
  )
}

# 2. Darwin branch from /tmp
set +e
DARWIN_OUT=$(FAKE_UNAME=Darwin HOME="$TMPWORK/mac-home" XDG_CACHE_HOME="$TMPWORK/ignored" run_from_tmp 2>&1)
DARWIN_RC=$?
set -e
DARWIN_EXPECTED="npx
-y
chrome-devtools-mcp@latest
--userDataDir=$TMPWORK/mac-home/.cache/chrome-devtools-mcp/chrome-profile-webgpu
--chromeArg=--enable-webgpu-developer-features"
assert_eq "darwin exits 0 from /tmp" "0" "$DARWIN_RC"
assert_eq "darwin exact args (ignores XDG_CACHE_HOME)" "$DARWIN_EXPECTED" "$DARWIN_OUT"
assert_not_contains "darwin omits --enable-unsafe-webgpu" "--enable-unsafe-webgpu" "$DARWIN_OUT"
assert_not_contains "darwin omits Vulkan" "Vulkan" "$DARWIN_OUT"
assert_not_contains "darwin omits default-low-power" "default-low-power" "$DARWIN_OUT"
assert_not_contains "darwin omits hardcoded /Users/" "/Users/" "$DARWIN_OUT"
if [ -d "$TMPWORK/mac-home/.cache/chrome-devtools-mcp/chrome-profile-webgpu" ]; then
  pass "darwin creates profile dir"
else
  fail "darwin creates profile dir"
fi

# 3. Linux branch without XDG_CACHE_HOME (empty and unset) from /tmp
set +e
LINUX_EMPTY_OUT=$(FAKE_UNAME=Linux HOME="$TMPWORK/linux-home-empty" XDG_CACHE_HOME="" run_from_tmp 2>&1)
LINUX_EMPTY_RC=$?
LINUX_UNSET_OUT=$(env -u XDG_CACHE_HOME FAKE_UNAME=Linux HOME="$TMPWORK/linux-home-unset" TMPWORK="$TMPWORK" CMD="$CMD" ARG0="$ARG0" ARG1="$ARG1" sh -c 'cd /tmp && if [ -n "$ARG1" ]; then PATH="$TMPWORK/bin:$PATH" "$CMD" "$ARG0" "$ARG1"; else PATH="$TMPWORK/bin:$PATH" "$CMD" "$ARG0"; fi' 2>&1)
LINUX_UNSET_RC=$?
set -e
LINUX_EMPTY_EXPECTED="npx
-y
chrome-devtools-mcp@latest
--userDataDir=$TMPWORK/linux-home-empty/.cache/chrome-devtools-mcp/chrome-profile-webgpu
--chromeArg=--enable-unsafe-webgpu
--chromeArg=--enable-features=Vulkan
--chromeArg=--use-angle=vulkan
--chromeArg=--use-webgpu-power-preference=default-low-power"
LINUX_UNSET_EXPECTED="npx
-y
chrome-devtools-mcp@latest
--userDataDir=$TMPWORK/linux-home-unset/.cache/chrome-devtools-mcp/chrome-profile-webgpu
--chromeArg=--enable-unsafe-webgpu
--chromeArg=--enable-features=Vulkan
--chromeArg=--use-angle=vulkan
--chromeArg=--use-webgpu-power-preference=default-low-power"
assert_eq "linux (empty XDG_CACHE_HOME) exits 0 from /tmp" "0" "$LINUX_EMPTY_RC"
assert_eq "linux exact args with empty XDG_CACHE_HOME" "$LINUX_EMPTY_EXPECTED" "$LINUX_EMPTY_OUT"
assert_eq "linux (unset XDG_CACHE_HOME) exits 0 from /tmp" "0" "$LINUX_UNSET_RC"
assert_eq "linux exact args with unset XDG_CACHE_HOME" "$LINUX_UNSET_EXPECTED" "$LINUX_UNSET_OUT"
if [ -d "$TMPWORK/linux-home-empty/.cache/chrome-devtools-mcp/chrome-profile-webgpu" ] && \
   [ -d "$TMPWORK/linux-home-unset/.cache/chrome-devtools-mcp/chrome-profile-webgpu" ]; then
  pass "linux creates default profile dirs"
else
  fail "linux creates default profile dirs"
fi

# 4. Linux branch with custom XDG_CACHE_HOME (trailing slash normalized) from /tmp
set +e
LINUX_CUSTOM_OUT=$(FAKE_UNAME=Linux HOME="$TMPWORK/linux-home-ignored" XDG_CACHE_HOME="$TMPWORK/custom-cache/" run_from_tmp 2>&1)
LINUX_CUSTOM_RC=$?
set -e
LINUX_CUSTOM_EXPECTED="npx
-y
chrome-devtools-mcp@latest
--userDataDir=$TMPWORK/custom-cache/chrome-devtools-mcp/chrome-profile-webgpu
--chromeArg=--enable-unsafe-webgpu
--chromeArg=--enable-features=Vulkan
--chromeArg=--use-angle=vulkan
--chromeArg=--use-webgpu-power-preference=default-low-power"
assert_eq "linux (custom XDG_CACHE_HOME) exits 0 from /tmp" "0" "$LINUX_CUSTOM_RC"
assert_eq "linux uses custom XDG_CACHE_HOME and strips trailing slash" "$LINUX_CUSTOM_EXPECTED" "$LINUX_CUSTOM_OUT"
if [ -d "$TMPWORK/custom-cache/chrome-devtools-mcp/chrome-profile-webgpu" ]; then
  pass "linux creates custom XDG profile dir"
else
  fail "linux creates custom XDG profile dir"
fi

# 5. Unsupported OS exits 2 with stderr message
set +e
UNSUPPORTED_ERR=$(FAKE_UNAME=Windows_NT run_from_tmp 2>&1 >/dev/null)
UNSUPPORTED_RC=$?
set -e
assert_eq "unsupported OS exits 2" "2" "$UNSUPPORTED_RC"
if [ -n "$UNSUPPORTED_ERR" ]; then
  pass "unsupported OS writes stderr message"
else
  fail "unsupported OS writes stderr message"
fi

printf '%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
