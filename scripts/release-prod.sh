#!/usr/bin/env bash
# 统一正式发布入口：
# 1. 核对已合入 main 的提交，显式触发同 SHA 的网页和 PDA 发布（支持 --resume 续跑）
# 2. 同 SHA 的检查、浏览器及 PDA 完成后 push desktop tag
# 3. 等待桌面 tag 发布并核对线上三端版本
set -euo pipefail

RESUME_MODE=0
RESUME_BROWSER_RUN_ID="${BROWSER_RELEASE_RUN_ID:-}"
RESUME_PDA_RUN_ID="${PDA_RELEASE_RUN_ID:-}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --resume)
      RESUME_MODE=1
      ;;
    --browser-run-id=*)
      RESUME_BROWSER_RUN_ID="${1#*=}"
      ;;
    --browser-run-id)
      shift
      RESUME_BROWSER_RUN_ID="${1:-}"
      ;;
    --pda-run-id=*)
      RESUME_PDA_RUN_ID="${1#*=}"
      ;;
    --pda-run-id)
      shift
      RESUME_PDA_RUN_ID="${1:-}"
      ;;
    *)
      echo "❌ 未知参数：$1（支持：--resume --browser-run-id=<id> --pda-run-id=<id>）" >&2
      exit 2
      ;;
  esac
  shift
done

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if ! command -v node >/dev/null 2>&1; then
  echo "❌ 缺少 node，无法读取部署配置"
  exit 1
fi

CURRENT_BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [ "$CURRENT_BRANCH" != "main" ]; then
  echo "❌ 当前分支不是 main：$CURRENT_BRANCH"
  echo "请先切到 main 并确认需要发布的提交已在 main 上。"
  exit 1
fi

if [ -n "$(git status --porcelain)" ]; then
  echo "❌ 工作区有未提交变更，拒绝正式发布"
  git status --short
  exit 1
fi

DEPLOY_HOST="$(node scripts/read-deploy-config.js server.host)"
DEPLOY_APP_PATH="$(node scripts/read-deploy-config.js server.appPath)"
ERP_ORIGIN="$(node scripts/read-deploy-config.js erpOrigin)"
VERSION="$(node -p "require('./desktop/package.json').version")"
TAG="v${VERSION}"

echo "==> 生产环境：$DEPLOY_HOST"
echo "==> 服务器目录：$DEPLOY_APP_PATH"
echo "==> 浏览器地址：$ERP_ORIGIN"
echo "==> 发布版本：$VERSION ($TAG)"

# 触发前核对 GitHub 仓库和实际 main；token 只在环境中传递。
command -v gh >/dev/null 2>&1 || { echo '!! 缺少 gh，无法等待完整发布结果'; exit 1; }
GITHUB_TOKEN="${GITHUB_TOKEN:-$(gh auth token)}"
export GITHUB_TOKEN
[ -n "$GITHUB_TOKEN" ] || { echo '!! 缺少 GitHub 登录态'; exit 1; }
export GH_TOKEN="$GITHUB_TOKEN"
GITHUB_REPOSITORY="$(gh repo view --json nameWithOwner --jq .nameWithOwner)"
GITHUB_SHA="$(git rev-parse HEAD)"
REMOTE_MAIN_SHA="$(gh api "repos/$GITHUB_REPOSITORY/git/ref/heads/main" --jq '.object.sha')"
if [[ ! "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ || "$GITHUB_SHA" != "$REMOTE_MAIN_SHA" ]]; then
  echo '!! 本地 HEAD 必须等于 GitHub main 的实际提交，请先完成合并并同步。' >&2
  exit 1
fi
export GITHUB_REPOSITORY GITHUB_SHA
export RELEASE_TAG="$TAG" FLOWCUBE_ERP_ORIGIN="$ERP_ORIGIN"

# 默认走纯云端直传（GitHub Actions → 服务器 HTTPS 直拉 / WireGuard 分片 SCP），
# 不依赖操作端代理或本机中转。仅在跨境直传连续故障时显式设 FLOWCUBE_USE_LOCAL_RELAY=1 启用本机应急中转。
USE_LOCAL_RELAY="${FLOWCUBE_USE_LOCAL_RELAY:-0}"
RELAY_PID=""
CAFFEINATE_PID=""
cleanup_release() {
  if [ -n "$RELAY_PID" ] && kill -0 "$RELAY_PID" 2>/dev/null; then
    kill "$RELAY_PID" 2>/dev/null || true
    wait "$RELAY_PID" 2>/dev/null || true
  fi
  if [ -n "$CAFFEINATE_PID" ]; then kill "$CAFFEINATE_PID" 2>/dev/null || true; fi
}
trap cleanup_release EXIT
trap 'exit 130' INT TERM

# 核对 Actions 使用的域名与端口是否已在仓库可信主机键中（与操作端无关）。
bash scripts/check-release-ssh-trust.sh
if [ "$USE_LOCAL_RELAY" = "1" ]; then
  export FLOWCUBE_RELAY_SSH_TARGET="${FLOWCUBE_RELAY_SSH_TARGET:-flowcube-prod}"
  export FLOWCUBE_RELAY_PROXY="${FLOWCUBE_RELAY_PROXY:-${HTTPS_PROXY:-${https_proxy:-}}}"
  [ -n "$FLOWCUBE_RELAY_PROXY" ] || { echo '!! 已启用本地中转（FLOWCUBE_USE_LOCAL_RELAY=1），但缺少本机代理地址 FLOWCUBE_RELAY_PROXY / HTTPS_PROXY，拒绝发布'; exit 1; }
  command -v python3 >/dev/null 2>&1 || { echo '!! 本地中转需要 python3'; exit 1; }
  FLOWCUBE_RELAY_PREFLIGHT_ONLY=1 python3 scripts/local-release-relay.py
else
  echo '==> 传输模式：纯云端直传（GitHub Actions → 服务器直拉 / WireGuard 分片 SCP，不启动本机中转）'
fi

dispatch_release_workflow() {
  local workflow="$1" run_id
  shift
  if ! run_id="$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/$workflow/dispatches" \
    --method POST --header 'X-GitHub-Api-Version: 2026-03-10' --raw-field ref=main \
    --field return_run_details=true --raw-field "inputs[checkout_ref]=$GITHUB_SHA" \
    "$@" --jq '.workflow_run_id')"; then
    echo "!! $workflow 触发结果待核实（$GITHUB_SHA），请查询原运行；未自动重试。" >&2
    return 1
  fi
  if [[ ! "$run_id" =~ ^[1-9][0-9]*$ ]]; then
    echo "!! $workflow 未返回有效运行编号（$GITHUB_SHA），请查询原运行；未自动重试。" >&2
    return 1
  fi
  printf '%s\n' "$run_id"
}

if [ "$RESUME_MODE" = "1" ]; then
  if [[ ! "$RESUME_BROWSER_RUN_ID" =~ ^[1-9][0-9]*$ || ! "$RESUME_PDA_RUN_ID" =~ ^[1-9][0-9]*$ || "$RESUME_BROWSER_RUN_ID" = "$RESUME_PDA_RUN_ID" ]]; then
    echo '!! --resume 模式必须提供两个不同的有效运行编号：--browser-run-id=<id> --pda-run-id=<id>（或环境变量 BROWSER_RELEASE_RUN_ID / PDA_RELEASE_RUN_ID）' >&2
    exit 1
  fi
  BROWSER_RELEASE_RUN_ID="$RESUME_BROWSER_RUN_ID"
  PDA_RELEASE_RUN_ID="$RESUME_PDA_RUN_ID"
  echo "==> 断点续跑模式（不重复触发工作流）：网页=$BROWSER_RELEASE_RUN_ID，PDA=$PDA_RELEASE_RUN_ID"
else
  BROWSER_RELEASE_RUN_ID="$(dispatch_release_workflow deploy-browser.yml)"
  echo "==> 网页部署已触发：$GITHUB_SHA / $BROWSER_RELEASE_RUN_ID"
  PDA_RELEASE_RUN_ID="$(dispatch_release_workflow build-pda-apk.yml --raw-field "inputs[browser_run_id]=$BROWSER_RELEASE_RUN_ID")"
  echo "==> PDA 发布已触发：$GITHUB_SHA / $PDA_RELEASE_RUN_ID"
fi
export BROWSER_RELEASE_RUN_ID PDA_RELEASE_RUN_ID

if [ "$USE_LOCAL_RELAY" = "1" ]; then
  python3 scripts/local-release-relay.py &
  RELAY_PID=$!
fi
if command -v caffeinate >/dev/null 2>&1; then
  caffeinate -i -w "$$" &
  CAFFEINATE_PID=$!
fi

echo "==> 等待同一提交的检查、浏览器及 PDA，再发布桌面端并核对线上版本..."
node scripts/complete-release.js

if [ -n "$RELAY_PID" ]; then
  if wait "$RELAY_PID"; then
    echo '==> 本地中转及接收工作流核对通过'
  else
    echo '!! 三端发布已验收，但本地中转未完整通过；必须记录实际回退路径'
    exit 1
  fi
  RELAY_PID=""
fi

# 仅三端验收及可选中转全部成功后执行。运维收尾未完成时告警，不重发已上线的版本。
if ! FLOWCUBE_VERIFIED_SHA="$GITHUB_SHA" node scripts/release-image-retention.cjs; then
  echo '!! 三端发布已成功，镜像清理未完成。请核对盘点记录与服务器状态，不要重发或强制清理。' >&2
fi
if ! FLOWCUBE_VERIFIED_SHA="$GITHUB_SHA" node scripts/release-git-retention.cjs; then
  echo '!! 三端发布已成功，工作树或分支清理未完成。请核对收尾记录，不要重复发布。' >&2
fi
