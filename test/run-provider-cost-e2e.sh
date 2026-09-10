#!/bin/sh
# 峰谷定价 UI 端到端检查入口：启动隔离的隐藏 Electron 实例（动态 DevTools 端口），
# 运行 test/cdp-provider-cost-check.js 后清理。勿与用户正在运行的实例混用。
#
# 通过 test_run 运行（自动继承隔离环境 HOME/PI_CODING_AGENT_DIR/TMP 等）：
#   test_run: cd <项目目录> && sh test/run-provider-cost-e2e.sh
# 手动运行需自行保证 PI_CODING_AGENT_DIR 指向隔离目录。
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
RUN_ROOT=${PI_TEST_ROOT:-$(mktemp -d "${TMPDIR:-/tmp}/pi-provider-cost.XXXXXX")}
USER_DATA="$RUN_ROOT/udd-provider-cost"
ARTIFACTS=${PI_TEST_ARTIFACT_DIR:-$RUN_ROOT/artifacts}
mkdir -p "$USER_DATA" "$ARTIFACTS"

cd "$ROOT"
node tools/start.js --remote-debugging-port=0 --user-data-dir="$USER_DATA" >"$RUN_ROOT/provider-cost-app.log" 2>&1 &
APP_PID=$!
cleanup() {
  kill "$APP_PID" 2>/dev/null || true
  wait "$APP_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

PORT_FILE="$USER_DATA/DevToolsActivePort"
WAIT_COUNT=0
while [ ! -f "$PORT_FILE" ]; do
  if ! kill -0 "$APP_PID" 2>/dev/null; then
    echo "隐藏 Electron 提前退出，日志末尾："
    tail -n 40 "$RUN_ROOT/provider-cost-app.log" || true
    exit 1
  fi
  WAIT_COUNT=$((WAIT_COUNT + 1))
  if [ "$WAIT_COUNT" -gt 480 ]; then
    echo "等待 DevToolsActivePort 超时"
    tail -n 40 "$RUN_ROOT/provider-cost-app.log" || true
    exit 1
  fi
  sleep 0.25
done

CDP_PORT=$(head -n 1 "$PORT_FILE")
export CDP_PORT
export PI_TEST_ARTIFACT_DIR="$ARTIFACTS"
node test/cdp-provider-cost-check.js
