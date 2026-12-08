#!/usr/bin/env bash
#
# 创建 LiteLLM 虚拟 key —— 这是发给最终用户的凭据
#
# 用法（在 VM 上 /opt/ghcp-pool 目录执行）：
#   ./deploy/create-key.sh <租户名> <池名> [每月预算美元] [rpm] [tpm] [模型白名单]
#
# 示例：
#   ./deploy/create-key.sh tenant-a team-pool 100 60 200000
#   ./deploy/create-key.sh tenant-a team-pool 100 60 200000 claude-opus-5,gpt-5.2
#
# 模型白名单用英文逗号分隔。不填时这把 key 能用网关上的全部模型，
# 包括 LiteLLM 算不出价的模型：这些模型每次按 0 美元记账，预算管不住它们。
#
# 预算、rpm、tpm 不能超过 litellm/config.yaml 里 upperbound_key_generate_params
# 的上限（默认 500 美元、600、1000000），超了 LiteLLM 返回 400。
#
# ⚠️ 关键：metadata.trusted_user_id 决定这把 key 的请求走哪个池。
#    客户端无法覆盖它 —— trusted_identity_hook 会剥掉客户端传的
#    X-User-Identity 头并按这里的值重写。这是多租户隔离的根基。
#
set -euo pipefail

USAGE="用法: ./deploy/create-key.sh <租户名> <池名> [预算] [rpm] [tpm] [模型白名单]"
ALIAS="${1:?$USAGE}"
POOL="${2:?$USAGE}"
BUDGET="${3:-100}"
RPM="${4:-60}"
TPM="${5:-200000}"
MODELS="${6:-}"

cd "$(dirname "$0")/.."
set -a; . ./.env; set +a

# 端口映射绑在 BIND_ADDR 上（默认 127.0.0.1）；绑 0.0.0.0 时从本机连回环地址
HOST_ADDR="${BIND_ADDR:-127.0.0.1}"
[ "$HOST_ADDR" = "0.0.0.0" ] && HOST_ADDR=127.0.0.1
PROXY="http://${HOST_ADDR}:${PROXY_PORT:-3000}"
LITELLM="http://${HOST_ADDR}:${LITELLM_PORT:-4000}"

# 先确认池存在，避免建出一把指向不存在的池的 key
POOL_CHECK=$(curl -s -o /dev/null -w '%{http_code}' \
  "${PROXY}/api/pools/${POOL}" \
  -H "X-Internal-Token: ${INTERNAL_API_TOKEN}")
if [ "$POOL_CHECK" != "200" ]; then
  echo "✗ 池 \"${POOL}\" 不存在（HTTP ${POOL_CHECK}）。请先用 provision.sh 创建。" >&2
  exit 1
fi

if [ -z "$MODELS" ]; then
  echo "⚠️  没给模型白名单：这把 key 能用全部模型，算不出价的模型不受预算限制。" >&2
fi

# 用 Python 拼 JSON，租户名、模型名里有引号也不会把请求体拼坏
BODY=$(ALIAS="$ALIAS" POOL="$POOL" BUDGET="$BUDGET" RPM="$RPM" TPM="$TPM" MODELS="$MODELS" python3 -c "
import json, os
models = [m.strip() for m in os.environ['MODELS'].split(',') if m.strip()]
print(json.dumps({
    'key_alias': os.environ['ALIAS'],
    'models': models,
    'metadata': {'trusted_user_id': os.environ['POOL']},
    'max_budget': float(os.environ['BUDGET']),
    'budget_duration': '30d',
    'rpm_limit': int(os.environ['RPM']),
    'tpm_limit': int(os.environ['TPM']),
    'max_parallel_requests': 5,
    'duration': '90d',
}))
")

RESP=$(curl -s -X POST "${LITELLM}/key/generate" \
  -H "Authorization: Bearer ${LITELLM_MASTER_KEY}" \
  -H "Content-Type: application/json" \
  -d "$BODY")

echo "$RESP" | python3 -c "
import sys, json
d = json.load(sys.stdin)
if 'error' in d or not d.get('key'):
    print('✗ 创建失败:', json.dumps(d, ensure_ascii=False)[:400]); sys.exit(1)
print('════════════════════════════════════════════════')
print('  租户       :', d.get('key_alias'))
print('  目标池     :', (d.get('metadata') or {}).get('trusted_user_id'))
print('  可用模型   :', ', '.join(d.get('models') or []) or '全部（未限制）')
print('  每月预算   : \$%s' % d.get('max_budget'))
print('  RPM / TPM  : %s / %s' % (d.get('rpm_limit'), d.get('tpm_limit')))
print('  并发上限   :', d.get('max_parallel_requests'))
print('  过期时间   :', d.get('expires'))
print('════════════════════════════════════════════════')
print()
print('  发给用户的 key（只显示这一次，请立即保存）：')
print()
print('   ', d['key'])
print()
"

echo "  客户端调用示例："
echo
echo "    curl -X POST https://api.\${PUBLIC_HOST}/v1/messages \\"
echo "      -H \"x-api-key: <上面那把key>\" \\"
echo "      -H \"anthropic-version: 2023-06-01\" \\"
echo "      -H \"Content-Type: application/json\" \\"
echo "      -d '{\"model\":\"claude-opus-5\",\"max_tokens\":1024,\"messages\":[{\"role\":\"user\",\"content\":\"你好\"}]}'"
echo
