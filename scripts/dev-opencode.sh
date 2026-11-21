#!/usr/bin/env bash
# dev-opencode.sh — run a STANDALONE OpenCode for manual testing with only this checkout's
# ModelTier plugin configured. Your real ~/.config/opencode is never modified.
#
#   scripts/dev-opencode.sh                  throwaway scratch project
#   scripts/dev-opencode.sh ~/code/my-app    start in an existing project
#   scripts/dev-opencode.sh --doctor         run preflight checks only, no UI
#   MODELTIER_SKIP_BUILD=1 scripts/dev-opencode.sh   reuse the current dist/server.js and dist/tui.js
#   MODELTIER_DEV_MODELS=prov/model-a,prov/model-b scripts/dev-opencode.sh
#   OPENCODE_PRINT_LOGS=1 scripts/dev-opencode.sh
#
# Run with --help for the full description.
#
# How isolation works:
#   - XDG_CONFIG_HOME, XDG_CACHE_HOME and XDG_STATE_HOME point at a temporary root. Its
#     opencode.jsonc lists exactly one plugin (this checkout) and six agents: primary test-<tier>
#     and subagent helper-<tier> for tiers low-cost, standard and premium (default primary
#     test-standard). modeltier.jsonc holds the three fixture pools. cli.json is empty. Your real
#     global config, plugins, MCP servers and agents are not loaded.
#   - OPENCODE_CONFIG, OPENCODE_CONFIG_CONTENT, OPENCODE_CONFIG_DIR and
#     OPENCODE_CLI_CONFIG_CONTENT are removed from the environment so inherited overrides
#     cannot add other plugins.
#   - XDG_DATA_HOME is NOT overridden: OpenCode uses your real credentials and session
#     database, so model calls reach real providers and can be paid calls (cost money).
#   - A project config in the target directory and system managed config are outside this
#     script's control and may still add plugins or settings.
#   - The temporary root is kept after exit so the config and modeltier.log can be inspected.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

usage() {
  cat <<'EOF'
Usage: scripts/dev-opencode.sh [--doctor] [options] [directory]

Starts a standalone OpenCode with only this checkout's ModelTier plugin configured.

Arguments:
  directory            Existing project directory to start in (default: a scratch directory)

Options:
  --doctor             Install/build/import-check only; do not start OpenCode (must be used alone)
  --print-logs         Print OpenCode logs to stderr (also: OPENCODE_PRINT_LOGS=1)
  --log-level LEVEL    Forwarded to OpenCode
  --continue, -c       Forwarded: continue the last session
  --session, -s ID     Forwarded: session id to continue or create
  --help, -h           Show this help

Not accepted (they would defeat isolation or are ambiguous): --standalone, --server, other flags.

Environment:
  MODELTIER_SKIP_BUILD=1      Reuse the current dist/server.js and dist/tui.js instead of building
  MODELTIER_DEV_MODELS=a/b,c/d  Comma-separated provider/model list that REPLACES only the
                              "standard" tier pool (low-cost and premium keep their fixtures).
                              Default standard: openai/gpt-6.1-terra,ollama-cloud/glm-5.3.
                              Choose models from providers you have authenticated in OpenCode;
                              unavailable ones are skipped or fail.
  OPENCODE_PRINT_LOGS=1       Same as --print-logs

WARNING: XDG_DATA_HOME is left unchanged. OpenCode uses your REAL provider credentials and
session database, and prompts you send call real, possibly paid, models. Config, cache and
state (including modeltier.log) live in a temporary directory that is RETAINED after exit.
EOF
}

die_usage() {
  echo "✗ $1" >&2
  echo "  see scripts/dev-opencode.sh --help" >&2
  exit 2
}

# --- argument parsing --------------------------------------------------------
DOCTOR=0
TARGET=""
FORWARD=()
PRINT_LOGS=0
while [ $# -gt 0 ]; do
  case "$1" in
    --help|-h)
      usage
      exit 0
      ;;
    --doctor)
      DOCTOR=1
      ;;
    --print-logs)
      PRINT_LOGS=1
      ;;
    --continue|-c)
      FORWARD+=(--continue)
      ;;
    --log-level|--session|-s)
      [ $# -ge 2 ] || die_usage "$1 requires a value"
      case "$2" in -*) die_usage "$1 requires a value, got: $2" ;; esac
      case "$1" in -s) FORWARD+=(--session "$2") ;; *) FORWARD+=("$1" "$2") ;; esac
      shift
      ;;
    --standalone|--server|--server=*)
      die_usage "$1 is managed by this script and cannot be passed"
      ;;
    -*)
      die_usage "unsupported option: $1"
      ;;
    *)
      [ -z "${TARGET}" ] || die_usage "only one directory may be given (got: ${TARGET} and $1)"
      TARGET="$1"
      ;;
  esac
  shift
done
if [ "${DOCTOR}" = "1" ] && { [ -n "${TARGET}" ] || [ "${PRINT_LOGS}" = "1" ] || [ "${#FORWARD[@]}" -gt 0 ]; }; then
  die_usage "--doctor takes no other arguments"
fi
if [ "${OPENCODE_PRINT_LOGS:-0}" = "1" ]; then
  PRINT_LOGS=1
fi
if [ "${PRINT_LOGS}" = "1" ]; then
  FORWARD+=(--print-logs)
fi
if [ -n "${TARGET}" ] && [ ! -d "${TARGET}" ]; then
  echo "✗ not a directory: ${TARGET}" >&2
  exit 1
fi

# --- preflight ---------------------------------------------------------------
if ! command -v opencode >/dev/null 2>&1; then
  echo "✗ opencode not on PATH" >&2
  exit 1
fi
OPENCODE_VERSION="$(env -u OPENCODE_PRINT_LOGS -u OPENCODE_LOG_LEVEL opencode --version 2>/dev/null | head -1 || true)"
echo "▶ OpenCode: ${OPENCODE_VERSION:-unknown}"
echo "▶ Plugin:   ${PLUGIN_ROOT}"

if command -v bun >/dev/null 2>&1 && bun --version >/dev/null 2>&1; then
  BUN=(bun)
else
  echo "▶ bun is not usable on PATH; falling back to npx -y bun@1.4.4"
  BUN=(npx -y bun@1.4.4)
fi

if [ ! -d "${PLUGIN_ROOT}/node_modules/@opencode/plugin" ]; then
  echo "▶ installing dependencies (frozen lockfile, scripts disabled)..."
  (cd "${PLUGIN_ROOT}" && "${BUN[@]}" install --frozen-lockfile --ignore-scripts)
fi

# The package entrypoints are dist/server.js and dist/tui.js, which are gitignored and must exist.
if [ "${MODELTIER_SKIP_BUILD:-0}" != "1" ]; then
  echo "▶ build..."
  (cd "${PLUGIN_ROOT}" && "${BUN[@]}" scripts/build.ts)
fi
for entry in server tui; do
  if [ ! -s "${PLUGIN_ROOT}/dist/${entry}.js" ]; then
    echo "✗ ${PLUGIN_ROOT}/dist/${entry}.js is missing; run without MODELTIER_SKIP_BUILD=1" >&2
    exit 1
  fi
done

echo "▶ import smoke..."
(cd "${PLUGIN_ROOT}" && "${BUN[@]}" -e "await import('./dist/server.js'); console.log('  imports ok')")
if [ "${DOCTOR}" = "1" ]; then
  echo "✓ doctor done"
  exit 0
fi

# --- isolated environment ----------------------------------------------------
TMP_BASE="${TMPDIR:-/tmp}"
TMP_BASE="${TMP_BASE%/}/opencode"
mkdir -p "${TMP_BASE}"
WORK="$(mktemp -d "${TMP_BASE}/modeltier-dev.XXXXXX")"
CONFIG_ROOT="${WORK}/config"
CACHE_DIR="${WORK}/cache"
STATE_DIR="${WORK}/state"
SCRATCH="${WORK}/scratch"
mkdir -p "${CONFIG_ROOT}/opencode" "${CACHE_DIR}" "${STATE_DIR}/opencode" "${SCRATCH}"

# Config files are generated by a Bun script that reads values from the environment, so paths
# and model names are JSON-encoded rather than interpolated into shell text.
MT_PLUGIN_ROOT="${PLUGIN_ROOT}" \
MT_CONFIG_DIR="${CONFIG_ROOT}/opencode" \
MT_STANDARD_OVERRIDE="${MODELTIER_DEV_MODELS:-}" \
  "${BUN[@]}" -e '
const { writeFileSync } = await import("node:fs")
const { join } = await import("node:path")
const dir = process.env.MT_CONFIG_DIR
const valid = (m) => /^[^/\s]+\/\S+$/.test(m)
// Approved fixture pools (spec table). Only "standard" may be replaced by MODELTIER_DEV_MODELS.
const tiers = {
  premium: ["openai/gpt-6.1-sol", "openai/gpt-6-astra"],
  standard: ["openai/gpt-6.1-terra", "ollama-cloud/glm-5.3"],
  "low-cost": ["ollama-cloud/deepseek-v4.1-flash:1017", "ollama-cloud/glm-5.3-flash", "openai/gpt-6-luna"],
}
const override = process.env.MT_STANDARD_OVERRIDE ?? ""
if (override !== "") {
  const models = override.split(",").map((m) => m.trim())
  if (!models.every(valid)) {
    console.error("✗ MODELTIER_DEV_MODELS must be a comma-separated list of provider/model entries, got: " + override)
    process.exit(1)
  }
  tiers.standard = models
}
const agents = {}
for (const tier of Object.keys(tiers)) {
  agents["test-" + tier] = {
    mode: "primary",
    description: "ModelTier manual test agent (tier: " + tier + ")",
    modelTier: tier,
  }
  agents["helper-" + tier] = {
    mode: "subagent",
    description: "ModelTier manual helper subagent (tier: " + tier + ")",
    modelTier: tier,
  }
}
const write = (name, value) => writeFileSync(join(dir, name), JSON.stringify(value, null, 2) + "\n")
write("opencode.jsonc", {
  $schema: "https://opencode.ai/config.json",
  plugins: [process.env.MT_PLUGIN_ROOT],
  default_agent: "test-standard",
  agents,
})
write("modeltier.jsonc", { tiers })
write("cli.json", { $schema: "https://opencode.ai/v2/cli.json" })
for (const tier of Object.keys(tiers)) {
  const note = tier === "standard" && override !== "" ? " (MODELTIER_DEV_MODELS override)" : ""
  console.log("▶ tier " + tier + note + ": primary test-" + tier + ", subagent helper-" + tier + ": " + tiers[tier].join(", "))
}
' || { echo "✗ could not generate config in ${CONFIG_ROOT}" >&2; exit 1; }

if [ -z "${TARGET}" ]; then
  TARGET="${SCRATCH}"
fi
TARGET_ABS="$(cd "${TARGET}" && pwd)"

echo "▶ isolated config root: ${CONFIG_ROOT}"
echo "▶ server config: ${CONFIG_ROOT}/opencode/opencode.jsonc"
echo "▶ default agent: test-standard (helpers: helper-<tier> are subagents of the same tier)"
echo "▶ tier file:     ${CONFIG_ROOT}/opencode/modeltier.jsonc"
echo "▶ log file:      ${STATE_DIR}/opencode/modeltier.log"
echo "▶ project:       ${TARGET_ABS}"
echo "▶ temp root RETAINED for inspection (delete it yourself): ${WORK}"
echo "⚠ XDG_DATA_HOME is untouched: your REAL credentials and session database are used."
echo "⚠ Prompts call real providers and can be paid calls (cost money). The fixture pools are real"
echo "  provider/model IDs, not a guarantee those providers are authenticated or available here."
echo "⚠ The isolated host may not expose every provider model you use elsewhere; unavailable pool"
echo "  members are skipped or fail. Your global config is intentionally NOT imported."
echo "  Use MODELTIER_DEV_MODELS to replace only the standard pool."
echo "▶ start a fresh session (tier picks apply to new sessions only; a session keeps its binding"
echo "  even if you later switch agents). The target project's own config is not isolated here."
echo "▶ inspect selections/fallbacks:  tail -f '${STATE_DIR}/opencode/modeltier.log'"
echo "  (event \"selection\" = a new session tier binding, not a completed provider request)"

# --- launch ------------------------------------------------------------------
cd "${TARGET_ABS}"
exec env \
  -u OPENCODE_CONFIG \
  -u OPENCODE_CONFIG_CONTENT \
  -u OPENCODE_CONFIG_DIR \
  -u OPENCODE_CLI_CONFIG_CONTENT \
  XDG_CONFIG_HOME="${CONFIG_ROOT}" \
  XDG_CACHE_HOME="${CACHE_DIR}" \
  XDG_STATE_HOME="${STATE_DIR}" \
  opencode --standalone ${FORWARD[@]+"${FORWARD[@]}"}
