/**
 * 直连 Proxy 验证账号池：统计归因 / 多会话分散 / 池状态 / 1:1 回归
 *
 * Proxy 是内部服务，公网的 api.<你的域名> 指向的是 LiteLLM，不能拿来跑这个脚本。
 * 在 VM 上直接跑，或者先在本机开一个到 VM 的 SSH 隧道：
 *   ssh -N -L 3000:127.0.0.1:3000 <VM 登录用户>@<公网IP>
 *
 * 用法：
 *   PROXY_BASE=http://127.0.0.1:3000 POOL_API_KEY=<.env 的 API_KEY> \
 *   POOL_INTERNAL=<.env 的 INTERNAL_API_TOKEN> npx tsx tests/verify-cloud.mts
 *
 * 环境变量：
 *   PROXY_BASE     必填，Proxy 的地址
 *   POOL_API_KEY   必填，.env 里的 API_KEY
 *   POOL_INTERNAL  必填，.env 里的 INTERNAL_API_TOKEN
 *   POOL           选填，池名，默认 team-pool；成员从池详情里读，不写死
 *   MODEL          选填，测试用的模型，默认 claude-opus-5
 *
 * 只统计本次运行新产生的请求记录（按记录 id 和运行前对比），不拿历史数据凑数。
 */
const API = (process.env.PROXY_BASE ?? '').replace(/\/+$/, '');
const API_KEY = process.env.POOL_API_KEY ?? '';
const INTERNAL = process.env.POOL_INTERNAL ?? '';
if (!API || !API_KEY || !INTERNAL) {
  console.error('请先设置 PROXY_BASE（例如 http://127.0.0.1:3000）、POOL_API_KEY 和 POOL_INTERNAL。');
  process.exit(2);
}
const POOL = process.env.POOL || 'team-pool';
const MODEL = process.env.MODEL || 'claude-opus-5';

async function chat(identity: string, text: string, sessionId: string) {
  const res = await fetch(`${API}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': API_KEY,
      'X-User-Identity': identity,
      'X-Session-Id': sessionId,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 40,
      thinking: { type: 'disabled' },
      messages: [{ role: 'user', content: text }],
    }),
  });
  const t = await res.text();
  let body: any; try { body = JSON.parse(t); } catch { body = t; }
  return { status: res.status, body };
}

async function poolDetail() {
  const res = await fetch(`${API}/api/pools/${encodeURIComponent(POOL)}`, {
    headers: { 'X-Internal-Token': INTERNAL },
  });
  return { status: res.status, body: await res.json().catch(() => undefined) as any };
}

/** 某个成员账号最近的请求记录（/api/request-stats 不认 identity 参数，要用按账号查的接口） */
async function statsOf(identity: string): Promise<any[]> {
  const res = await fetch(`${API}/api/accounts/${encodeURIComponent(identity)}/request-stats?limit=1000`, {
    headers: { 'X-Internal-Token': INTERNAL },
  });
  const j = await res.json() as any;
  return Array.isArray(j) ? j : (j.items ?? []);
}

let fail = 0;
const ok = (label: string, cond: boolean, detail = '') => {
  console.log(`  ${cond ? '✅' : '❌'} ${label}${detail ? '  ' + detail : ''}`);
  if (!cond) fail++;
};
const sleep = (ms: number) => new Promise((s) => setTimeout(s, ms));

const before = await poolDetail();
if (before.status !== 200 || !before.body?.poolId) {
  console.error(`读不到池 ${POOL}（HTTP ${before.status}）。检查 PROXY_BASE、POOL_INTERNAL 和池名。`);
  process.exit(1);
}
const members: string[] = before.body.members.map((m: any) => m.identity);
const lastUsedBefore = new Map<string, string | null>(before.body.members.map((m: any) => [m.identity, m.lastUsedAt ?? null]));
if (members.length === 0) {
  console.error(`池 ${POOL} 里没有成员。`);
  process.exit(1);
}

// 记下运行前已有的记录，后面只看新增的
const seen = new Set<string>();
for (const id of members) for (const s of await statsOf(id)) seen.add(s.id);
async function newPoolStats() {
  await sleep(1000); // 请求统计在响应结束后才写入
  const fresh: any[] = [];
  for (const id of members) for (const s of await statsOf(id)) if (!seen.has(s.id) && s.poolId === POOL) fresh.push(s);
  return fresh;
}

console.log(`══════ 1. 同一会话连发 5 次（池 ${POOL}，${members.length} 个成员）══════`);
const SID = `cloud-sticky-${Date.now()}`;
let sent = 0;
for (let i = 0; i < 5; i++) {
  const r = await chat(POOL, `第 ${i + 1} 次，回复OK`, SID);
  if (r.status === 200) sent++;
  else console.log(`     第 ${i + 1} 次 HTTP ${r.status}: ${JSON.stringify(r.body).slice(0, 160)}`);
}
ok('5 次请求全部成功', sent === 5, `${sent}/5`);
const stickyHits = await newPoolStats();
ok('请求都记在成员账号名下并带 pool_id', stickyHits.length >= 5, `${stickyHits.length} 条（保留条数受 REQUEST_STATS_PER_ACCOUNT_LIMIT 限制）`);
console.log(`     落在: ${[...new Set(stickyHits.map((s) => s.identity))].join(', ')}`);
for (const s of stickyHits) seen.add(s.id);

console.log();
console.log('══════ 2. 多会话分散 ══════');
for (let i = 0; i < 10; i++) {
  const r = await chat(POOL, '回复OK', `cloud-spread-${Date.now()}-${i}`);
  if (r.status !== 200) console.log(`     会话 ${i} HTTP ${r.status}`);
}
const spreadAccounts = new Set((await newPoolStats()).map((s) => s.identity));
const want = Math.min(2, members.length);
ok(`多会话覆盖到至少 ${want} 个账号`, spreadAccounts.size >= want, `覆盖: ${[...spreadAccounts].join(', ')}`);

console.log();
console.log('══════ 3. 池状态 ══════');
const after = await poolDetail();
ok('池详情可读', Boolean(after.body?.poolId));
const used = (after.body?.members ?? []).filter((m: any) => m.lastUsedAt && m.lastUsedAt !== lastUsedBefore.get(m.identity));
console.log(`     成员: ${(after.body?.members ?? []).map((m: any) => `${m.identity}=${m.state}`).join(', ')}`);
console.log(`     可用: ${after.body?.activeMembers}/${after.body?.totalMembers}`);
ok(`本次运行中至少 ${want} 个成员承接过流量`, used.length >= want, `${used.length}/${members.length}`);

console.log();
console.log(`══════ 4. 1:1 模式回归（直接用成员 ${members[0]}）══════`);
const direct = await chat(members[0]!, '回复OK', `cloud-direct-${Date.now()}`);
ok('单账号直连仍正常', direct.status === 200, `HTTP ${direct.status}`);

console.log();
console.log('═'.repeat(50));
console.log(fail === 0 ? '  账号池验证：✅ 全部通过' : `  账号池验证：❌ ${fail} 项失败`);
console.log('═'.repeat(50));
process.exit(fail === 0 ? 0 : 1);
