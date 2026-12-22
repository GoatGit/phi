#!/usr/bin/env bash
set -euo pipefail

# 部署 PHI 双地域语音转写中转到阿里云函数计算 FC 3.0：
# - cn-hangzhou（方案 B，国内设备）：需设置环境变量 DASHSCOPE_API_KEY
# - cn-hongkong（方案 A，海外设备）：需设置环境变量 GROQ_API_KEY
#
# 用法：
#   DASHSCOPE_API_KEY=sk-... ./deploy.sh cn-hangzhou
#   GROQ_API_KEY=gsk_...     ./deploy.sh cn-hongkong

REGION="${1:-cn-hongkong}"
DIR="$(cd "$(dirname "$0")" && pwd)"

if [[ -n "${GROQ_API_KEY:-}" ]]; then
  FUNC_NAME="${FUNC_NAME:-phi-voice-relay-hk}"
  SUB="${CUSTOM_SUBDOMAIN:-voice-hk}"
  ENV_JSON="$(cat <<JSON
{"UPSTREAM_PROVIDER":"groq","GROQ_API_KEY":"${GROQ_API_KEY}","GROQ_MODEL":"${GROQ_MODEL:-whisper-large-v3-turbo}","DEVICE_QUOTA_SECONDS":"60000","VOICE_REGION":"${REGION}"}
JSON
)"
elif [[ -n "${DASHSCOPE_API_KEY:-}" ]]; then
  FUNC_NAME="${FUNC_NAME:-phi-voice-relay-cn}"
  SUB="${CUSTOM_SUBDOMAIN:-voice}"
  ENV_JSON="$(cat <<JSON
{"UPSTREAM_PROVIDER":"dashscope","DASHSCOPE_API_KEY":"${DASHSCOPE_API_KEY}","DASHSCOPE_MODEL":"${DASHSCOPE_MODEL:-qwen3-asr-flash}","DEVICE_QUOTA_SECONDS":"60000","VOICE_REGION":"${REGION}"}
JSON
)"
else
  echo "请先通过环境变量传入 DASHSCOPE_API_KEY 或 GROQ_API_KEY" >&2
  exit 1
fi

ZIP="/tmp/${FUNC_NAME}-${REGION}.zip"
rm -f "$ZIP"
(cd "$DIR" && zip -r "$ZIP" handler.cjs index.mjs lib/ >/dev/null)
B64="$(base64 < "$ZIP" | tr -d '\n')"

echo "[deploy] ${REGION} / ${FUNC_NAME}"
EXISTING_RUNTIME=""
if aliyun fc GetFunction --region "$REGION" --functionName "$FUNC_NAME" >/dev/null 2>&1; then
  EXISTING_RUNTIME="$(aliyun fc GetFunction --region "$REGION" --functionName "$FUNC_NAME" | python3 -c 'import sys,json; print(json.load(sys.stdin).get("runtime",""))')"
fi

if [[ "$EXISTING_RUNTIME" == "nodejs20" ]]; then
  aliyun fc UpdateFunction --region "$REGION" --functionName "$FUNC_NAME" --body "$(cat <<JSON
{
  "handler": "handler.handler",
  "code": { "zipFile": "${B64}" },
  "environmentVariables": ${ENV_JSON}
}
JSON
)"
else
  if [[ -n "$EXISTING_RUNTIME" ]]; then
    echo "[deploy] recreating function (${EXISTING_RUNTIME} -> nodejs20)"
    aliyun fc DeleteTrigger --region "$REGION" --functionName "$FUNC_NAME" --triggerName "http-public" >/dev/null 2>&1 || true
    aliyun fc DeleteFunction --region "$REGION" --functionName "$FUNC_NAME" >/dev/null
  fi
  aliyun fc CreateFunction --region "$REGION" --body "$(cat <<JSON
{
  "functionName": "${FUNC_NAME}",
  "runtime": "nodejs20",
  "handler": "handler.handler",
  "memorySize": 512,
  "timeout": 60,
  "cpu": 0.5,
  "diskSize": 512,
  "internetAccess": true,
  "code": { "zipFile": "${B64}" },
  "environmentVariables": ${ENV_JSON}
}
JSON
)"
fi

echo "[trigger] ensure anonymous HTTP trigger"
aliyun fc CreateTrigger --region "$REGION" --functionName "$FUNC_NAME" --body "$(cat <<JSON
{
  "triggerName": "http-public",
  "triggerType": "http",
  "triggerConfig": "{\"authType\":\"anonymous\",\"methods\":[\"GET\",\"POST\",\"OPTIONS\"]}"
}
JSON
)" >/dev/null 2>&1 || echo "[trigger] http-public already exists or skipped"

PUBLIC_URL="$(aliyun fc ListTriggers --region "$REGION" --functionName "$FUNC_NAME" 2>/dev/null | python3 -c 'import sys,json; ts=json.load(sys.stdin).get("triggers",[]); print(next((t.get("httpTrigger",{}).get("urlInternet","") for t in ts if t.get("triggerName")=="http-public"),""))' || true)"

rm -f "$ZIP"

echo "[deploy] done: ${REGION}/${FUNC_NAME}"
if [[ -n "$PUBLIC_URL" ]]; then
  echo "[url] ${PUBLIC_URL}"
fi
