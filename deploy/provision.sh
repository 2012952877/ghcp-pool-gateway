#!/usr/bin/env bash
#
# 账号池初始化：建 SSO 用户 → 导入 Copilot token → 建池 → 加成员 → 打印状态
#
# 用法（在 VM 上 /opt/ghcp-pool 目录执行）：
#   ./deploy/provision.sh <池名> <账号清单文件>
#
# 账号清单文件格式：每行 `账号名,gho_token`，例如
#   alice,gho_xxxxxxxxxxxxxxxxxxxx
#   bob,gho_yyyyyyyyyyyyyyyyyyyy
#
# 注意：
#   - 账号名会被系统转成小写
#   - SSO 用户必须先存在，本脚本会自动创建
#   - Proxy 的 /api 管理接口（包括导入）只校验 X-Internal-Token
#   - 可以重复执行：池已存在时不改它的策略、参数和启用状态；
#     已经在池里的成员跳过，不会把权重和状态改回默认值
#   - 端口跟随 .env 里的 PROXY_PORT、SSO_PORT（默认 3000、7001）
#
set -euo pipefail

POOL="${1:?用法: ./deploy/provision.sh <池名> <账号清单文件>}"
LIST="${2:?用法: ./deploy/provision.sh <池名> <账号清单文件>}"
[ -f "$LIST" ] || { echo "找不到账号清单文件: $LIST" >&2; exit 1; }

cd "$(dirname "$0")/.."
set -a; . ./.env; set +a

# 端口映射绑在 BIND_ADDR 上（默认 127.0.0.1）；绑 0.0.0.0 时从本机连回环地址
HOST_ADDR="${BIND_ADDR:-127.0.0.1}"
[ "$HOST_ADDR" = "0.0.0.0" ] && HOST_ADDR=127.0.0.1
PROXY="http://${HOST_ADDR}:${PROXY_PORT:-3000}"
SSO="http://${HOST_ADDR}:${SSO_PORT:-7001}"
H_INT=(-H "X-Internal-Token: ${INTERNAL_API_TOKEN}" -H "Content-Type: application/json")

# 含 token 的临时文件放在只有自己能读的临时目录里；脚本无论成功还是中途失败都会删掉
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# 生成 SSO 用户的初始密码（导入模式下不会真正用到，但接口要求非空）
SSO_PASSWORD="$(node -e "console.log(require('crypto').randomBytes(12).toString('base64url'))" 2>/dev/null \
  || openssl rand -base64 16 | tr -d '/+=')"

echo "════════ 1. 创建 SSO 用户 ════════"
while IFS=, read -r name token; do
  name="$(echo "$name" | tr -d ' \r' | tr '[:upper:]' '[:lower:]')"
  [ -z "$name" ] && continue
  code=$(curl -s -o "$WORK/sso_out" -w '%{http_code}' -X POST "${SSO}/api/users" \
    "${H_INT[@]}" -d "{\"ssoUser\":\"${name}\",\"password\":\"${SSO_PASSWORD}\"}")
  case "$code" in
    200|201) echo "  ✓ ${name}" ;;
    # 已存在是正常情况（重复执行本脚本时必然发生）。
    # SSO 对此返回 400 + already exists，不是 409，所以要看消息体判断。
    409)     echo "  = ${name}（已存在）" ;;
    400)
      if grep -qi "already exists" "$WORK/sso_out"; then
        echo "  = ${name}（已存在）"
      else
        echo "  ✗ ${name}  HTTP ${code}  $(head -c 160 "$WORK/sso_out")"
      fi
      ;;
    *)       echo "  ✗ ${name}  HTTP ${code}  $(head -c 160 "$WORK/sso_out")" ;;
  esac
done < "$LIST"

echo
echo "════════ 2. 导入 Copilot token ════════"
# CSV 表头必须精确为 name,copilotOauthToken
{
  echo "name,copilotOauthToken"
  while IFS=, read -r name token; do
    name="$(echo "$name" | tr -d ' \r' | tr '[:upper:]' '[:lower:]')"
    token="$(echo "$token" | tr -d ' \r')"
    [ -z "$name" ] || [ -z "$token" ] && continue
    echo "${name},${token}"
  done < "$LIST"
} > "$WORK/import.csv"

python3 - "$WORK/import.csv" "$WORK/import.json" <<'PY'
import io, json, sys
csv = io.open(sys.argv[1], encoding='utf-8').read()
io.open(sys.argv[2], 'w', encoding='utf-8').write(json.dumps({'csvText': csv}))
PY

curl -s -X POST "${PROXY}/api/accounts/copilot-oauth-token/import" "${H_INT[@]}" -d @"$WORK/import.json" \
  | python3 -c "
import sys, json
d = json.load(sys.stdin)
s = d.get('summary', {})
print('  总计 %s  成功 %s  失败 %s' % (s.get('total'), s.get('success'), s.get('failed')))
for r in d.get('rows', []):
    if r.get('status') != 'success':
        print('  ✗ %s: %s' % (r.get('name'), str(r.get('detail'))[:140]))
"
rm -f "$WORK/import.csv" "$WORK/import.json"

echo
echo "════════ 3. 账号状态 ════════"
curl -s "${PROXY}/api/accounts?pageSize=100" "${H_INT[@]}" | python3 -c "
import sys, json
for a in json.load(sys.stdin).get('items', []):
    print('  %-20s %s' % (a['identity'], a['copilotOauthStatus']))
"

echo
echo "════════ 4. 创建账号池 ════════"
code=$(curl -s -o /dev/null -w '%{http_code}' "${PROXY}/api/pools/${POOL}" "${H_INT[@]}")
if [ "$code" = "200" ]; then
  # POST /api/pools 是 upsert：对已有的池再 POST 一次，会把策略、参数和启用状态覆盖成下面的固定值
  echo "  = ${POOL} 已存在，保留现有的策略、参数和启用状态（要改请用 Console 或 PATCH /api/pools/${POOL}）"
else
  curl -s -X POST "${PROXY}/api/pools" "${H_INT[@]}" \
    -d "{\"poolId\":\"${POOL}\",\"strategy\":\"least-loaded\",\"sessionTtlSeconds\":1800,\"cooldownSeconds\":300,\"failureThreshold\":3}" \
    | python3 -c "
import sys, json
d = json.load(sys.stdin)
if 'error' in d: print('  ✗', json.dumps(d['error'], ensure_ascii=False)[:180])
else: print('  ✓ %s  策略=%s' % (d['poolId'], d['strategy']))
"
fi

echo
echo "════════ 5. 加入池成员 ════════"
# 已经在池里的成员跳过：再 POST 一次会把权重改回 1、状态改回 active
EXISTING="$(curl -s "${PROXY}/api/pools/${POOL}/members" "${H_INT[@]}" | python3 -c "
import sys, json
try:
    items = json.load(sys.stdin).get('items', [])
except Exception:
    items = []
for m in items:
    print(m.get('identity', ''))
")"
while IFS=, read -r name token; do
  name="$(echo "$name" | tr -d ' \r' | tr '[:upper:]' '[:lower:]')"
  [ -z "$name" ] && continue
  if printf '%s\n' "$EXISTING" | grep -qxF -- "$name"; then
    echo "  = ${name}（已在池里，保留现有权重和状态）"
    continue
  fi
  curl -s -X POST "${PROXY}/api/pools/${POOL}/members" "${H_INT[@]}" -d "{\"identity\":\"${name}\"}" \
    | python3 -c "
import sys, json
d = json.load(sys.stdin)
if 'error' in d: print('  ✗ $name: %s' % json.dumps(d['error'], ensure_ascii=False)[:140])
else: print('  + %s [%s] 权重=%s' % (d['identity'], d['state'], d.get('weight')))
"
done < "$LIST"

echo
echo "════════ 6. 池状态 ════════"
curl -s "${PROXY}/api/pools/${POOL}" "${H_INT[@]}" | python3 -c "
import sys, json
p = json.load(sys.stdin)
print('  池名     :', p['poolId'])
print('  策略     :', p['strategy'])
print('  会话TTL  :', p['sessionTtlSeconds'], '秒')
print('  冷却     :', p['cooldownSeconds'], '秒')
print('  失败阈值 :', p['failureThreshold'])
print('  可用     : %s/%s' % (p['activeMembers'], p['totalMembers']))
for m in p['members']:
    print('    %-20s %-10s 最近使用 %s' % (m['identity'], m['state'], m.get('lastUsedAt') or '从未'))
"

echo
echo "完成。下一步：创建 LiteLLM 虚拟 key，把 metadata.trusted_user_id 设为 \"${POOL}\"。"
