#!/usr/bin/env bash
# 批量将本地 OAuth Secrets JSON 上传至 Cloudflare Worker `phi-oauth-broker`。
# 用法：
#   scripts/sync-oauth-secrets.sh /path/to/secrets.json [--delete-after]
#
# 安全约定：
# - 绝不把 secrets.json 提交进 git；
# - 切换到 $HOME 执行，规避外接盘路径下偶发的 uv_cwd (EPERM)；
# - 自动加载 ~/.zshrc 中的 CLOUDFLARE_API_TOKEN（若当前环境未设置）。

set -euo pipefail

SECRETS_FILE="${1:-}"
DELETE_AFTER="${2:-}"

if [[ -z "$SECRETS_FILE" || ! -f "$SECRETS_FILE" ]]; then
  echo "用法: $0 <secrets.json> [--delete-after]" >&2
  exit 1
fi

ABS_FILE="$(cd "$(dirname "$SECRETS_FILE")" && pwd)/$(basename "$SECRETS_FILE")"

if [[ -z "${CLOUDFLARE_API_TOKEN:-}" && -f "$HOME/.zshrc" ]]; then
  # shellcheck disable=SC1090
  source "$HOME/.zshrc" >/dev/null 2>&1 || true
fi

cd "$HOME"
npx --yes wrangler secret bulk "$ABS_FILE" --name phi-oauth-broker

if [[ "$DELETE_AFTER" == "--delete-after" ]]; then
  rm -f "$ABS_FILE"
  echo "已安全删除临时文件: $ABS_FILE"
fi

echo "当前线上健康检查:"
curl -sS --max-time 10 https://phi-oauth.semibot.ai/health
echo ""
