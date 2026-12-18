// 部署后冒烟检查：对运行中的 Ai-ex 服务执行只读健康探测
// 用法：node server/scripts/smoke.js [baseUrl]（默认取 AIEX_BASE_URL 或 http://127.0.0.1:8787）
const target = String(process.argv[2] || process.env.AIEX_BASE_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');

const checks = [];

async function jsonRequest(pathname) {
  const res = await fetch(`${target}${pathname}`, { headers: { Accept: 'application/json' } });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 200) }; }
  return { status: res.status, headers: res.headers, data };
}

async function check(name, fn) {
  const started = performance.now();
  try {
    const detail = await fn();
    checks.push({ name, ok: true, latency_ms: Number((performance.now() - started).toFixed(2)), detail });
  } catch (err) {
    checks.push({ name, ok: false, latency_ms: Number((performance.now() - started).toFixed(2)), error: String(err?.message || err).slice(0, 300) });
  }
}

function expect(cond, message) {
  if (!cond) throw new Error(message);
}

await check('healthz', async () => {
  const r = await jsonRequest('/healthz');
  expect(r.status === 200, `HTTP ${r.status}`);
  expect(r.data?.ok === true, 'ok !== true');
  expect(r.data?.checks?.db === 'ok', `checks.db=${r.data?.checks?.db}`);
  return { build: r.data.build, maintenance_mode: Boolean(r.data.maintenance_mode), uptime_ms: r.data.uptime_ms };
});

await check('meta', async () => {
  const r = await jsonRequest('/api/v1/meta');
  expect(r.status === 200, `HTTP ${r.status}`);
  expect(typeof r.data?.build_version === 'string', '缺少 build_version');
  expect(typeof r.data?.web?.version === 'string', '缺少 web.version');
  return {
    build_version: r.data.build_version,
    ranking_version: r.data.ranking_version,
    web_version: r.data.web.version,
    flags: r.data.release?.flags || null
  };
});

await check('web_home', async () => {
  const res = await fetch(`${target}/`);
  const html = await res.text();
  expect(res.status === 200, `HTTP ${res.status}`);
  expect(/text\/html/.test(res.headers.get('content-type') || ''), 'Content-Type 不是 HTML');
  expect(/window\.__AIEX_WEB_VERSION__/.test(html), '缺少 __AIEX_WEB_VERSION__ 注入');
  expect(/\/app\.js\?v=[a-f0-9]+/.test(html), '缺少版本化 app.js 引用');
  return { status: res.status, cache_control: res.headers.get('cache-control') };
});

await check('taxonomy', async () => {
  const r = await jsonRequest('/api/v1/taxonomy');
  expect(r.status === 200, `HTTP ${r.status}`);
  expect(Array.isArray(r.data?.domains) && r.data.domains.length > 0, 'domains 为空');
  return { domains: r.data.domains.length };
});

await check('changelog', async () => {
  const r = await jsonRequest('/api/v1/changelog');
  expect(r.status === 200, `HTTP ${r.status}`);
  expect(Array.isArray(r.data?.items) && r.data.items.length > 0, 'changelog 为空');
  return { latest: r.data.items[0]?.version || null };
});

let firstExperienceId = null;
await check('search', async () => {
  const r = await jsonRequest(`/api/v1/search?q=${encodeURIComponent('官网 大气')}&limit=3`);
  expect(r.status === 200, `HTTP ${r.status}`);
  expect(Array.isArray(r.data?.items), 'items 不是数组');
  if (r.data.items[0]?.id) firstExperienceId = r.data.items[0].id;
  return {
    items: r.data.items.length,
    server_latency_ms: r.data.latency_ms,
    degraded: Boolean(r.data.degraded),
    rerank_used: Boolean(r.data.rerank?.used)
  };
});

if (firstExperienceId) {
  await check('experience_detail', async () => {
    const r = await jsonRequest(`/api/v1/experiences/${encodeURIComponent(firstExperienceId)}`);
    expect(r.status === 200, `HTTP ${r.status}`);
    expect(r.data?.id === firstExperienceId, '详情 id 不一致');
    return { id: r.data.id, etag: r.headers.get('etag') || null };
  });
}

const failed = checks.filter((c) => !c.ok);
const summary = {
  smoke_version: 'smoke-v1',
  target,
  checked_at: new Date().toISOString(),
  ok: failed.length === 0,
  passed: checks.length - failed.length,
  failed: failed.length,
  checks
};
console.log(JSON.stringify(summary, null, 2));
if (failed.length) process.exitCode = 1;
