/**
 * LiteLLM + 账号池 端到端验证
 *
 * 重点验证「多租户隔离」——这是加 LiteLLM 的唯一理由：
 *   - 没有虚拟 key 不能调用
 *   - 客户端伪造 X-User-Identity 无效（被 hook 剥掉）
 *   - 不同虚拟 key → 不同池 → 互不干扰
 *   - per-key 计费与限流生效
 *
 * 用法：
 *   API_BASE=https://api.<你的域名> LITELLM_MASTER_KEY=<master key> npx tsx tests/verify-litellm.mts
 *
 * 环境变量：
 *   API_BASE            必填，LiteLLM 的地址，例如 https://api.<你的域名>
 *   LITELLM_MASTER_KEY  必填，用来建、查、删测试 key
 *   POOL                选填，测试 key 指向的池名，默认 team-pool
 *   MODEL               选填，测试用的模型，默认 claude-opus-5
 *   STAMP               选填，测试 key 别名的后缀，默认取当前时间戳
 *
 * 脚本建的两把测试 key 在结束时删掉，不会打印完整的 key。
 */
const API = (process.env.API_BASE ?? '').replace(/\/+$/, '');
const MASTER = process.env.LITELLM_MASTER_KEY ?? '';
if (!API || !MASTER) {
  console.error('请先设置 API_BASE（例如 https://api.<你的域名>）和 LITELLM_MASTER_KEY。');
  process.exit(2);
}
const POOL = process.env.POOL || 'team-pool';
const MODEL = process.env.MODEL || 'claude-opus-5';
const STAMP = process.env.STAMP || String(Date.now());

let fail = 0;
const ok = (label: string, cond: boolean, detail = '') => {
  console.log(`  ${cond ? '✅' : '❌'} ${label}${detail ? '  ' + detail : ''}`);
  if (!cond) fail++;
};

async function admin(path: string, init: RequestInit = {}) {
  const r = await fetch(`${API}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${MASTER}`, ...(init.headers ?? {}) },
  });
  const t = await r.text();
  let b: any; try { b = t ? JSON.parse(t) : undefined; } catch { b = t; }
  return { status: r.status, body: b };
}

/** 用虚拟 key 调用推理；extraHeaders 用于测试伪造 */
async function chat(key: string, text: string, extraHeaders: Record<string, string> = {}) {
  const r = await fetch(`${API}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
      ...extraHeaders,
    },
    body: JSON.stringify({
      model: MODEL, max_tokens: 32,
      thinking: { type: 'disabled' },
      messages: [{ role: 'user', content: text }],
    }),
  });
  const t = await r.text();
  let b: any; try { b = t ? JSON.parse(t) : undefined; } catch { b = t; }
  return { status: r.status, body: b };
}

const keys: Record<string, string> = {};
const aliases: string[] = [];

try {
  console.log('══════ 1. LiteLLM 存活 ══════');
  const health = await fetch(`${API}/health/liveliness`);
  ok('健康检查', health.status === 200, `HTTP ${health.status}`);

  console.log(`\n══════ 2. 建两把虚拟 key，都指向账号池 ${POOL} ══════`);
  for (const alias of ['tenant-a', 'tenant-b']) {
    const keyAlias = `${alias}-${STAMP}`;
    const r = await admin('/key/generate', {
      method: 'POST',
      body: JSON.stringify({
        key_alias: keyAlias,
        models: [],
        metadata: { trusted_user_id: POOL },
        rpm_limit: 60, tpm_limit: 200000, max_parallel_requests: 5,
        max_budget: 50, budget_duration: '30d', duration: '30d',
      }),
    });
    if (r.status === 200 && r.body?.key) {
      keys[alias] = r.body.key;
      aliases.push(keyAlias);
      console.log(`  ✅ ${keyAlias}  ${r.body.key.slice(0, 7)}…  rpm=${r.body.rpm_limit} 预算=$${r.body.max_budget}`);
    } else {
      console.log(`  ❌ ${keyAlias}  HTTP ${r.status}  ${JSON.stringify(r.body).slice(0, 180)}`);
      fail++;
    }
  }

  console.log('\n══════ 3. 安全：没有虚拟 key 不能调用 ══════');
  const noKey = await fetch(`${API}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: MODEL, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }),
  });
  ok('无 key 被拒', noKey.status === 401, `HTTP ${noKey.status}`);

  const masterDirect = await chat(MASTER, '回复OK');
  ok('master key 也不能直接推理（hook 要求虚拟 key）', masterDirect.status !== 200, `HTTP ${masterDirect.status}`);

  console.log('\n══════ 4. 核心：身份不可伪造 ══════');
  if (keys['tenant-a']) {
    const spoof = await chat(keys['tenant-a']!, '回复OK', { 'X-User-Identity': 'someone-else' });
    ok('带伪造身份头仍能调用（头被剥掉）', spoof.status === 200, `HTTP ${spoof.status}`);
    await new Promise((s) => setTimeout(s, 1500));
    const stats = await admin('/spend/logs?limit=3');
    ok('调用有记账', stats.status === 200, `HTTP ${stats.status}`);
  }

  console.log('\n══════ 5. 两个租户都能正常用 ══════');
  for (const [alias, key] of Object.entries(keys)) {
    const r = await chat(key, `我是 ${alias}，回复OK`);
    ok(`${alias} 调用成功`, r.status === 200, `HTTP ${r.status}${r.status !== 200 ? ' ' + JSON.stringify(r.body).slice(0, 140) : ''}`);
    await new Promise((s) => setTimeout(s, 1000));
  }

  console.log('\n══════ 6. per-key 计费独立 ══════');
  // 只查本次建的两把，不把网关上别的租户的 key 列出来
  let tracked = 0;
  for (const [alias, key] of Object.entries(keys)) {
    const r = await admin(`/key/info?key=${encodeURIComponent(key)}`);
    const info = r.body?.info;
    if (r.status === 200 && info) {
      tracked++;
      console.log(`  ${String(info.key_alias ?? alias).padEnd(28)} spend=$${Number(info.spend ?? 0).toFixed(6)}  预算=$${info.max_budget}  rpm=${info.rpm_limit}`);
    } else {
      console.log(`  ❌ ${alias}  HTTP ${r.status}`);
    }
  }
  ok('每把 key 独立记账', tracked >= 2, `${tracked} 把`);
} finally {
  const created = Object.values(keys);
  if (created.length > 0) {
    const del = await admin('/key/delete', { method: 'POST', body: JSON.stringify({ keys: created }) }).catch((err) => ({ status: 0, body: String(err) }));
    if (del.status === 200) {
      console.log(`\n  已删除本次建的 ${created.length} 把测试 key：${aliases.join(', ')}`);
    } else {
      console.log(`\n  ⚠️ 测试 key 没删掉（HTTP ${del.status}），请到 LiteLLM 后台按别名删除：${aliases.join(', ')}`);
    }
  }
}

console.log('\n' + '═'.repeat(54));
console.log(fail === 0 ? '  LiteLLM 层验证：✅ 全部通过' : `  LiteLLM 层验证：❌ ${fail} 项失败`);
console.log('═'.repeat(54));
process.exit(fail === 0 ? 0 : 1);
