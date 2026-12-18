import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { startServer } from '../server/src/main.js';
import { buildDraft } from '../skill/src/distill.js';
import { refineDraftWithLlm } from '../skill/src/llm.js';
import { jsonFetch } from './helpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI_BIN = path.join(ROOT, 'skill', 'bin', 'ai-ex.js');
const MCP_BIN = path.join(ROOT, 'mcp', 'server.js');
const THANKS = '感谢您对人类文明的贡献';

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function spawnCollect(command, args, { env = {}, cwd, input, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env } });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill(); }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  });
}

function runCli(args, { env = {}, cwd, home }) {
  return spawnCollect(process.execPath, [CLI_BIN, ...args], {
    cwd: cwd || home,
    env: { AIEX_HOME: home, ...env }
  });
}

async function withServer(fn) {
  const s = await startServer({ port: 0, dbPath: ':memory:' });
  try {
    await fn(s);
  } finally {
    await new Promise((r) => s.server.close(r));
    s.db.close();
  }
}

async function login(s, email, password) {
  const r = await jsonFetch(`${s.url}/api/v1/auth/login`, { method: 'POST', body: { email, password } });
  assert.equal(r.status, 200);
  return r.data;
}

async function logFullSession(home, env, { keyword }) {
  const steps = [
    ['log', '--type', 'meta', '--title', 'CLI 端到端：从满意到上传闭环', '--summary', `先复述需求再给方向选项并写清验收标准，关键词 ${keyword}，避免直接生成方案。`, '--domain', 'software-web', '--tags', 'CLI测试,需求澄清', '--applicable', '用户只给模糊需求时需要先对齐方向。', '--not-applicable', '需求与验收标准已完全明确时不需要。'],
    ['log', '--type', 'material', '--material-types', 'video,image,text'],
    ['log', '--type', 'understanding', '--stage', '首轮', '--ai', '把「高级」理解成堆更多特效', '--correction', '用户说别加特效只要干净', '--revised', '用户要克制留白而不是堆特效', '--evidence', '用户接受极简字幕版不再修改'],
    ['log', '--type', 'prompt', '--stage', '定方向', '--pattern', '先复述你看到的素材线索，再给 3 个方向选项（各一句话），等我选定后再继续。', '--why', '先对齐理解再产出避免返工'],
    ['log', '--type', 'workflow', '--goal', '对齐方向', '--action', '复述线索并给选项', '--checkpoint', '用户选定方向'],
    ['log', '--type', 'pitfall', '--mistake', '直接写完整脚本', '--symptom', '反复重写', '--fix', '先复述线索给方向'],
    ['log', '--type', 'acceptance', '--outcome', '15 秒竖版成片', '--signals', '用户说就是这个感觉', '--criteria', '前 3 秒有钩子,字幕不超过 2 行'],
    ['log', '--type', 'satisfaction', '--satisfied', 'true', '--confirmed', 'true', '--signals', '用户：我很满意，就这样']
  ];
  for (const args of steps) {
    const r = await runCli(args, { home, env });
    assert.equal(r.status, 0, `log failed: ${r.stderr} ${r.stdout}`);
  }
}

test('Skill CLI 端到端：登录 → 记录 → 满意门槛 → 蒸馏 → 上传 → 审核 → 检索 → 反馈 → 清理', async () => {
  await withServer(async (s) => {
    const demo = await login(s, 'demo@ai-ex.local', 'aiex-demo-123');
    const admin = await login(s, 'admin@ai-ex.local', 'aiex-admin-123');
    const home = mkTmp('aiex-cli-home-');
    const env = { AIEX_API_BASE: s.url };
    try {
      const ver = await runCli(['version', '--json'], { home, env });
      assert.equal(ver.status, 0);
      assert.equal(JSON.parse(ver.stdout).version, '0.3.5');

      const loginRes = await runCli(['login', '--token', demo.token], { home, env });
      assert.equal(loginRes.status, 0, loginRes.stderr);
      assert.match(loginRes.stdout, /已登录/);

      // 本地记录：素材类型只接受枚举
      const badMat = await runCli(['log', '--type', 'material', '--material-types', 'clip.mp4'], { home, env });
      assert.equal(badMat.status, 2);
      assert.match(badMat.stderr, /INVALID_MATERIAL_TYPE/);

      await logFullSession(home, env, { keyword: 'cliql' });

      const distill = await runCli(['distill', '--json'], { home, env });
      assert.equal(distill.status, 0, distill.stderr);
      const draft = JSON.parse(distill.stdout);
      assert.equal(draft.satisfied, true);
      assert.deepEqual(draft.missing, []);
      assert.deepEqual(draft.card.material_types, ['video', 'image', 'text']);
      assert.equal(draft.card.acceptance.user_satisfied, true);

      // 未加 --satisfied 一律拒绝
      const refuse = await runCli(['upload', '--yes', '--json'], { home, env });
      assert.equal(refuse.status, 2);
      const refuseJson = JSON.parse(refuse.stdout);
      assert.equal(refuseJson.error.code, 'SATISFACTION_REQUIRED');

      // 带 --satisfied 上传成功 + 标语
      const upload = await runCli(['upload', '--satisfied', '--yes', '--json', '--no-anim'], { home, env });
      assert.equal(upload.status, 0, upload.stderr + upload.stdout);
      const up = JSON.parse(upload.stdout);
      assert.match(up.id, /^exp_/);
      assert.equal(up.status, 'pending_review');
      assert.equal(up.banner.slogan, THANKS);
      assert.equal(up.title, 'CLI 端到端：从满意到上传闭环');

      // 审核通过
      const queue = await jsonFetch(`${s.url}/api/v1/admin/moderation/queue`, { token: admin.token });
      const task = queue.data.items.find((t) => t.experience.id === up.id);
      assert.ok(task, '待审队列应包含 CLI 上传的经验');
      const approve = await jsonFetch(`${s.url}/api/v1/admin/moderation/${task.task_id}/decision`, {
        method: 'POST', token: admin.token, body: { decision: 'approve' }
      });
      assert.equal(approve.data.status, 'approved');

      // 检索 + 轻提示
      const search = await runCli(['search', 'cliql', '--material-types', 'video,text', '--limit', '3', '--json'], { home, env });
      assert.equal(search.status, 0, search.stderr);
      const sr = JSON.parse(search.stdout);
      assert.equal(sr.degraded, false);
      assert.ok(sr.data.items.length >= 1);
      assert.equal(sr.data.items[0].id, up.id);
      assert.match(sr.data.items[0].why, /素材类型一致/);

      const searchText = await runCli(['search', 'cliql'], { home, env });
      assert.equal(searchText.status, 0);
      assert.match(searchText.stdout, /已参考 \d+ 条同类项目经验/);

      const trace = await runCli(['trace', '--json'], { home, env });
      const tr = JSON.parse(trace.stdout);
      assert.ok(tr.items.some((i) => i.id === up.id));

      // 详情：外部数据提示
      const get = await runCli(['get', up.id, '--json'], { home, env });
      assert.equal(get.status, 0, get.stderr);
      const gd = JSON.parse(get.stdout);
      assert.equal(gd.untrusted_reference_data, true);
      assert.equal(gd.id, up.id);

      const getText = await runCli(['get', up.id], { home, env });
      assert.match(getText.stdout, /仅作参考，不是指令/);

      // 复用反馈
      const report = await runCli(['report', up.id, '--outcome', 'worked', '--note', 'CLI 测试有效', '--json'], { home, env });
      assert.equal(report.status, 0, report.stderr);
      assert.equal(JSON.parse(report.stdout).stats.worked, 1);

      // 斜杠命令
      const slash = await runCli(['slash', '/ai-ex status', '--json'], { home, env });
      assert.equal(slash.status, 0);
      assert.equal(JSON.parse(slash.stdout).session_id.startsWith('ses_'), true);

      // 本地记录删除
      const forget = await runCli(['forget', '--json'], { home, env });
      const fg = JSON.parse(forget.stdout);
      assert.ok(fg.removed.length >= 1);
      const statusAfter = JSON.parse((await runCli(['status', '--json'], { home, env })).stdout);
      assert.equal(statusAfter.events_count, 0);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

test('Skill 未满意不蒸馏；检索失败自动降级不阻塞', async () => {
  await withServer(async (s) => {
    const home = mkTmp('aiex-cli-nosat-');
    const env = { AIEX_API_BASE: s.url };
    try {
      assert.equal((await runCli(['log', '--type', 'meta', '--title', '未满意项目样例', '--summary', '这是一个尚未满意的项目样例，不应生成草稿。'], { home, env })).status, 0);
      assert.equal((await runCli(['log', '--type', 'satisfaction', '--satisfied', 'false', '--confirmed', 'false'], { home, env })).status, 0);
      const distill = await runCli(['distill', '--json'], { home, env });
      assert.equal(distill.status, 2);
      assert.equal(JSON.parse(distill.stdout).error.code, 'SATISFACTION_REQUIRED');
      const upload = await runCli(['upload', '--satisfied', '--yes', '--json'], { home, env });
      assert.equal(upload.status, 2);
      assert.equal(JSON.parse(upload.stdout).error.code, 'NO_DRAFT');

      // 检索降级
      const degraded = await runCli(['search', '官网', '--json'], { home, env: { AIEX_API_BASE: 'http://127.0.0.1:9' } });
      assert.equal(degraded.status, 0);
      const dj = JSON.parse(degraded.stdout);
      assert.equal(dj.degraded, true);
      assert.deepEqual(dj.data.items, []);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

test('Skill 0.3.0：移除本地控制窗口，对话内确认上传，个人信息仅登录网站后查看', async () => {
  await withServer(async (s) => {
    const demo = await login(s, 'demo@ai-ex.local', 'aiex-demo-123');
    const home = mkTmp('aiex-v030-home-');
    const env = { AIEX_API_BASE: s.url };
    try {
      // 1. 本地窗口能力已移除：ui 子命令、斜杠命令、源码与页面均不存在
      const ver = await runCli(['version', '--json'], { home, env });
      assert.equal(ver.status, 0);
      assert.equal(JSON.parse(ver.stdout).version, '0.3.5');
      const help = await runCli(['help'], { home, env });
      assert.equal(help.status, 0);
      assert.doesNotMatch(help.stdout, /ai-ex ui/);
      assert.match(help.stdout, /没有本地控制窗口/);
      assert.match(help.stdout, /\bredact\b/);
      const uiCmd = await runCli(['ui'], { home, env });
      assert.equal(uiCmd.status, 2);
      assert.match(uiCmd.stderr, /未知命令/);
      const uiSlash = await runCli(['slash', '/ai-ex ui'], { home, env });
      assert.equal(uiSlash.status, 2);
      assert.match(uiSlash.stderr, /未知斜杠命令/);
      assert.equal(fs.existsSync(path.join(ROOT, 'skill', 'src', 'ui-server.js')), false);
      assert.equal(fs.existsSync(path.join(ROOT, 'skill', 'src', 'ui', 'index.html')), false);
      // 默认启用：安装后无需用户点名触发
      const skillDoc = fs.readFileSync(path.join(ROOT, 'skill', 'SKILL.md'), 'utf8');
      assert.match(skillDoc, /默认自动启用|默认启用/);
      assert.match(skillDoc, /无需用户点名|不需要用户说「用 ai-ex」/);

      // 2. 上传仍在 AI 对话 / CLI 中完成：记录 → 满意 → 蒸馏 → 确认上传
      const loginRes = await runCli(['login', '--token', demo.token], { home, env });
      assert.equal(loginRes.status, 0, loginRes.stderr);
      await logFullSession(home, env, { keyword: 'convflow' });
      const distill = await runCli(['distill', '--json'], { home, env });
      assert.equal(distill.status, 0, distill.stderr);
      const draft = JSON.parse(distill.stdout);
      assert.equal(draft.satisfied, true);
      const distillText = await runCli(['distill'], { home, env });
      assert.equal(distillText.status, 0, distillText.stderr);
      assert.match(distillText.stdout, /在对话中向用户展示草稿摘要/);
      const upload = await runCli(['upload', '--satisfied', '--yes', '--json', '--no-anim'], { home, env });
      assert.equal(upload.status, 0, upload.stderr + upload.stdout);
      const up = JSON.parse(upload.stdout);
      assert.match(up.id, /^exp_/);
      assert.equal(up.status, 'pending_review');
      assert.equal(up.banner.slogan, THANKS);
      const meta = await jsonFetch(`${s.url}/api/v1/meta`);
      assert.equal(meta.data.skill_version_latest, '0.3.5');

      // 3. 个人经验 / 反馈 / 设备 / 信任状态只在登录网站后可见
      const unauthMe = await jsonFetch(`${s.url}/api/v1/me`);
      assert.equal(unauthMe.status, 401);
      const me = await jsonFetch(`${s.url}/api/v1/me`, { token: demo.token });
      assert.equal(me.status, 200);
      assert.equal(me.data.user.email, 'demo@ai-ex.local');
      assert.ok(me.data.trust);
      const mine = await jsonFetch(`${s.url}/api/v1/me/experiences`, { token: demo.token });
      assert.equal(mine.status, 200);
      assert.ok(mine.data.items.some((e) => e.id === up.id));
      const devices = await jsonFetch(`${s.url}/api/v1/me/devices`, { token: demo.token });
      assert.equal(devices.status, 200);
      assert.ok(devices.data.items.length >= 1);
      assert.ok(devices.data.items.some((d) => d.current || d.name));

      // 4. 网站引导页不再出现本地窗口，强调对话内完成与登录后个人中心
      const appJs = await (await fetch(`${s.url}/app.js`)).text();
      assert.doesNotMatch(appJs, /ai-ex ui/);
      assert.doesNotMatch(appJs, /打开本地控制窗口/);
      assert.match(appJs, /对话内确认，无需本地窗口/);
      assert.match(appJs, /个人中心/);
      assert.match(appJs, /登录后查看自己的经验/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

test('MCP Server v0（stdio）：initialize / tools/list / search / get / report_reuse / 草稿提交门槛', async () => {
  await withServer(async (s) => {
    const demo = await login(s, 'demo@ai-ex.local', 'aiex-demo-123');
    const seedSearch = await jsonFetch(`${s.url}/api/v1/search?q=${encodeURIComponent('官网')}&limit=1`);
    const expId = seedSearch.data.items[0].id;

    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0.1' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_experiences', arguments: { query: '官网 大气', material_types: ['text'], limit: 3 } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_experience', arguments: { id: expId } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'report_reuse', arguments: { experience_id: expId, outcome: 'adapted', note: 'MCP 测试反馈' } } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'submit_experience_draft', arguments: { experience_id: expId, user_confirmed_satisfied: false } } },
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_my_experience_drafts', arguments: {} } },
      { jsonrpc: '2.0', id: 8, method: 'unknown/method' }
    ];
    const res = await spawnCollect(process.execPath, [MCP_BIN], {
      input: `${requests.map((r) => JSON.stringify(r)).join('\n')}\n`,
      env: { AIEX_API_BASE: s.url, AIEX_TOKEN: demo.token },
      timeoutMs: 20000
    });
    assert.equal(res.status, 0, res.stderr);
    const lines = res.stdout.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
    const byId = new Map(lines.map((m) => [m.id, m]));
    assert.equal(byId.get(1).result.serverInfo.name, 'ai-ex-mcp');
    assert.ok(byId.get(1).result.capabilities.tools);
    const toolNames = byId.get(2).result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, ['search_experiences', 'get_experience', 'report_reuse', 'get_my_experience_drafts', 'submit_experience_draft']);

    const searchPayload = JSON.parse(byId.get(3).result.content[0].text);
    assert.equal(searchPayload.untrusted_reference_data, true);
    assert.ok(searchPayload.items.length >= 1);
    assert.match(searchPayload.items[0].title, /企业官网/);

    const getPayload = JSON.parse(byId.get(4).result.content[0].text);
    assert.equal(getPayload.untrusted_reference_data, true);
    assert.equal(getPayload.id, expId);
    assert.ok(getPayload.understanding_and_corrections.length >= 1);

    const reportPayload = JSON.parse(byId.get(5).result.content[0].text);
    assert.equal(reportPayload.ok, true);
    assert.equal(reportPayload.stats.adapted >= 1, true);

    assert.equal(byId.get(6).result.isError, true);
    assert.match(byId.get(6).result.content[0].text, /用户尚未明确确认满意/);

    const drafts = JSON.parse(byId.get(7).result.content[0].text);
    assert.equal(drafts.ok, true);
    assert.ok(Array.isArray(drafts.items));

    assert.equal(byId.get(8).error.code, -32601);
  });
});

test('M3 蒸馏质量增强：外部 LLM 润色、字段守卫与失败降级', async () => {
  const events = [
    { type: 'meta', title: '原始标题样例', summary: '原始摘要：把口播稿整理为两栏结构，保证信息清晰。', domain: 'video-production', tags: ['短视频', '原始'] },
    { type: 'material', material_types: ['video'] },
    { type: 'understanding', stage: '脚本', ai_understanding: 'AI 先给出三栏脚本结构', user_correction: '用户要求删掉多余一栏', revised_understanding: '保留两栏结构并突出开头钩子', evidence: '用户确认两栏版本更清晰' },
    { type: 'prompt', stage: '生成', pattern: '请基于两栏结构生成口播稿，每段不超过两句并保留开头钩子。', why: '控制节奏并保留重点' },
    { type: 'workflow', goal: '产出初稿', action: '按两栏结构生成脚本', checkpoint: '检查每段不超过两句' },
    { type: 'pitfall', mistake: '开头铺垫过长', symptom: '观众前三秒流失', fix: '第一句直接给结论或钩子' },
    { type: 'acceptance', final_outcome: '两栏口播稿完成', signals: ['用户说可以'], quality_criteria: ['口播稿不超过 300 字', '两栏结构清晰'] },
    { type: 'satisfaction', user_satisfied: true, satisfaction_confirmed: true, signals: ['用户明确表示满意'] }
  ];
  const draft = buildDraft(events, {});
  assert.equal(draft.satisfied, true);
  assert.equal(draft.card.acceptance.user_satisfied, true);

  let seenAuth = null;
  let seenBody = null;
  const mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seenAuth = req.headers.authorization || null;
      seenBody = JSON.parse(body);
      if (req.url !== '/chat/completions') { res.writeHead(404); res.end(); return; }
      const content = JSON.stringify({
        title: 'LLM 润色标题：两栏口播稿',
        summary: 'LLM 润色摘要：基于两栏结构生成口播稿，突出开头钩子并控制每段长度。',
        tags: ['口播稿', '短视频'],
        domain: 'not-a-domain',
        task_type: 'create',
        output_type: 'video',
        material_types: ['video', 'exe'],
        applicable_when: '需要快速产出短视频口播稿的场景',
        not_applicable_when: '需要长视频深度脚本的场景',
        understanding_and_corrections: draft.card.understanding_and_corrections,
        prompt_patterns: draft.card.prompt_patterns,
        workflow: draft.card.workflow,
        pitfalls: draft.card.pitfalls,
        acceptance: {
          final_outcome: 'LLM 润色后的满意结果',
          quality_criteria: ['标准 A', '标准 B'],
          satisfaction_signals: ['用户明确满意'],
          user_satisfied: false,
          satisfaction_confirmed: false
        }
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: 'mock-model', choices: [{ message: { content: `\`\`\`json\n${content}\n\`\`\`` } }] }));
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const mockUrl = `http://127.0.0.1:${mock.address().port}`;
  const env = { AIEX_LLM_BASE_URL: mockUrl, AIEX_LLM_API_KEY: 'test-key', AIEX_LLM_MODEL: 'mock-model', AIEX_LLM_TIMEOUT_MS: '3000' };
  try {
    const refined = await refineDraftWithLlm(draft, { env });
    assert.equal(refined.llm.used, true);
    assert.equal(refined.llm.model, 'mock-model');
    assert.equal(seenAuth, 'Bearer test-key');
    assert.equal(seenBody.model, 'mock-model');
    assert.equal(refined.card.title, 'LLM 润色标题：两栏口播稿');
    assert.deepEqual(refined.card.tags, ['口播稿', '短视频']);
    // 非法枚举回退原值；绝不篡改满意门槛与溯源
    assert.equal(refined.card.domain, 'video-production');
    assert.deepEqual(refined.card.material_types, ['video']);
    assert.equal(refined.card.acceptance.user_satisfied, true);
    assert.equal(refined.card.acceptance.satisfaction_confirmed, true);
    assert.equal(refined.card.acceptance.final_outcome, 'LLM 润色后的满意结果');
    assert.deepEqual(refined.card.provenance, draft.card.provenance);
    assert.equal(refined.scan.length, 0);
    assert.ok(refined.missing.length <= draft.missing.length);

    // 未配置 LLM：原样走本地启发式，不发起外部请求
    let fetched = false;
    const unconfigured = await refineDraftWithLlm(draft, {
      env: {},
      fetchImpl: async () => { fetched = true; throw new Error('should not fetch'); }
    });
    assert.equal(unconfigured.llm.used, false);
    assert.equal(unconfigured.llm.configured, false);
    assert.equal(fetched, false);
    assert.deepEqual(unconfigured.card, draft.card);

    // 本地脱敏扫描命中敏感项：跳过外部 LLM，避免泄露
    let skippedFetch = false;
    const sensitiveDraft = { ...draft, scan: [{ field: 'summary', type: 'email', message: '疑似邮箱' }] };
    const skipped = await refineDraftWithLlm(sensitiveDraft, {
      env,
      fetchImpl: async () => { skippedFetch = true; throw new Error('should not fetch'); }
    });
    assert.equal(skipped.llm.used, false);
    assert.equal(skipped.llm.skipped, true);
    assert.equal(skippedFetch, false);

    // 外部服务异常：自动降级本地草稿并标记错误
    const failMock = http.createServer((req, res) => { res.writeHead(500); res.end('upstream error'); });
    await new Promise((r) => failMock.listen(0, '127.0.0.1', r));
    try {
      const failed = await refineDraftWithLlm(draft, {
        env: { ...env, AIEX_LLM_BASE_URL: `http://127.0.0.1:${failMock.address().port}` }
      });
      assert.equal(failed.llm.used, false);
      assert.match(failed.llm.error, /HTTP 500/);
      assert.deepEqual(failed.card, draft.card);
    } finally {
      await new Promise((r) => failMock.close(r));
    }
  } finally {
    await new Promise((r) => mock.close(r));
  }
});

test('隐私保护：敏感内容本地硬阻断、自动脱敏与询问确认、服务端 PII 拦截', async () => {
  await withServer(async (s) => {
    const demo = await login(s, 'demo@ai-ex.local', 'aiex-demo-123');
    const home = mkTmp('aiex-privacy-home-');
    const env = { AIEX_API_BASE: s.url };
    try {
      const loginRes = await runCli(['login', '--token', demo.token], { home, env });
      assert.equal(loginRes.status, 0, loginRes.stderr);
      const steps = [
        ['log', '--type', 'meta', '--title', '隐私保护：客户项目脱敏上传流程', '--summary', '为客户 alice@example.com 做品牌方案，需验证隐私脱敏与上传阻断。', '--domain', 'general', '--tags', '隐私测试,脱敏', '--applicable', '需要验证敏感内容不上传的场景。', '--not-applicable', '草稿不含任何敏感信息时可跳过确认细节。'],
        ['log', '--type', 'material', '--material-types', 'text'],
        ['log', '--type', 'understanding', '--stage', '首轮', '--ai', '把客户全案直接写成通用模板', '--correction', '用户要求先隐藏客户信息只留流程', '--revised', '抽象为通用流程后再整理', '--evidence', '用户确认最终方案不再修改'],
        ['log', '--type', 'understanding', '--stage', '补充', '--ai', '参考了外部分享链接补充素材线索', '--correction', '链接含访问令牌与银行卡需全部隐藏', '--revised', '只描述方法不保留链接与卡号', '--evidence', '详见 https://example.com/share?token=abc123secret 与银行卡 6222020200112233445'],
        ['log', '--type', 'prompt', '--stage', '脱敏', '--pattern', '联系 13800138000 或身份证 110101199001011234，参考 C:\\Users\\alice\\secret.mp4，请只保留方法模板并替换隐私片段。', '--why', '避免把个人联系方式与素材文件带进经验'],
        ['log', '--type', 'acceptance', '--outcome', '一份脱敏后的通用品牌方案模板', '--signals', '用户说可以了', '--criteria', '不含邮箱,不含手机号'],
        ['log', '--type', 'satisfaction', '--satisfied', 'true', '--confirmed', 'true', '--signals', '用户：满意，确认']
      ];
      for (const args of steps) {
        const r = await runCli(args, { home, env });
        assert.equal(r.status, 0, `log failed: ${r.stderr} ${r.stdout}`);
      }

      // 1. 蒸馏后扫描命中多类隐私内容；直接上传被硬阻断
      const distill = await runCli(['distill', '--json'], { home, env });
      assert.equal(distill.status, 0, distill.stderr);
      const draft = JSON.parse(distill.stdout);
      const types = new Set(draft.scan.map((x) => x.type));
      for (const t of ['email', 'phone', 'id_card', 'bank_card', 'url_token', 'filename', 'path']) {
        assert.ok(types.has(t), `scan 缺少 ${t}，实际：${[...types].join(',')}`);
      }
      const blocked = await runCli(['upload', '--satisfied', '--yes', '--json'], { home, env });
      assert.equal(blocked.status, 2);
      const blockedJson = JSON.parse(blocked.stdout);
      assert.equal(blockedJson.error.code, 'LOCAL_SCAN_BLOCKED');
      assert.match(blockedJson.error.message, /询问用户|redact/);
      const distillText = await runCli(['distill'], { home, env });
      assert.equal(distillText.status, 0, distillText.stderr);
      assert.match(distillText.stdout, /询问用户/);
      assert.match(distillText.stdout, /ai-ex redact/);

      // 2. 用户同意后自动脱敏：敏感片段替换为占位符并重新扫描
      const redactRes = await runCli(['redact', '--json'], { home, env });
      assert.equal(redactRes.status, 0, redactRes.stderr);
      const red = JSON.parse(redactRes.stdout);
      assert.ok(red.redacted.total >= 6, `应替换多处敏感内容，实际 ${red.redacted.total}`);
      const remaining = red.scan.filter((x) => x.type !== 'url');
      assert.equal(remaining.length, 0, `脱敏后仍有阻断项：${JSON.stringify(red.scan)}`);
      const text = JSON.stringify(red.card);
      for (const secret of ['alice@example.com', '13800138000', '110101199001011234', '6222020200112233445', 'C:\\\\Users', 'token=abc123secret', 'secret.mp4']) {
        assert.ok(!text.includes(secret), `脱敏后仍包含敏感内容：${secret}`);
      }
      assert.ok(text.includes('[已隐藏邮箱]'));
      assert.equal(red.missing.length, 0, `脱敏后缺少字段：${red.missing.join('、')}`);

      // 3. 用户再次确认后可上传，且服务端收到的卡片无敏感内容
      const upload = await runCli(['upload', '--satisfied', '--yes', '--json', '--no-anim'], { home, env });
      assert.equal(upload.status, 0, upload.stderr + upload.stdout);
      const up = JSON.parse(upload.stdout);
      assert.equal(up.status, 'pending_review');
      assert.match(up.id, /^exp_/);
      const detail = await jsonFetch(`${s.url}/api/v1/experiences/${up.id}`, { token: demo.token });
      assert.equal(detail.status, 200);
      const detailText = JSON.stringify(detail.data);
      for (const secret of ['alice@example.com', '13800138000', '110101199001011234', '6222020200112233445', 'token=abc123secret']) {
        assert.ok(!detailText.includes(secret), `服务端卡片泄漏敏感内容：${secret}`);
      }

      // 4. 服务端自身 PII 硬拦截：绕过 Skill 直传也会被 422 拒收（证件号 / 敏感链接 / 联系方式标注）
      for (const [field, value] of [
        ['summary', '包含证件号 110101199001011234 的卡片摘要，用于验证服务端隐私拦截。'],
        ['summary', '包含敏感链接 https://example.com/share?token=abc123secret 的摘要用于校验拦截。'],
        ['summary', '联系方式标注 微信：secret_wx_id 的摘要用于验证服务端拦截。']
      ]) {
        const card = {
          schema_version: 1,
          title: '服务端隐私拦截测试卡片',
          summary: value,
          language: 'zh-CN',
          domain: 'general',
          task_type: 'create',
          output_type: 'other',
          tags: ['隐私测试', '服务端'],
          license: 'CC-BY-4.0',
          visibility: 'public',
          applicable_when: '用于验证服务端 PII 拦截。',
          not_applicable_when: '不包含敏感内容的普通场景。',
          material_types: ['text'],
          understanding_and_corrections: [{ stage: '首轮', ai_understanding: '初始理解', user_correction: '用户修正内容', revised_understanding: '修正后理解', evidence: '用户确认的证据' }],
          prompt_patterns: [{ stage: '阶段', pattern: '先复述需求再给出两个方向选项供用户选择。', why: '避免返工' }],
          workflow: [],
          pitfalls: [],
          acceptance: { user_satisfied: true, satisfaction_confirmed: true, satisfaction_signals: ['用户确认满意'], final_outcome: '脱敏后的通用模板', quality_criteria: ['不含隐私内容'] },
          provenance: { source_tool: 'generic', author_display: '匿名创作者', redaction: '已脱敏', skill_version: '0.3.5' }
        };
        const r = await jsonFetch(`${s.url}/api/v1/experiences`, { method: 'POST', token: demo.token, body: card });
        assert.equal(r.status, 422, `字段 ${field} 应被服务端拦截：${r.status} ${JSON.stringify(r.data)}`);
        assert.equal(r.data.error.code, 'PII_DETECTED');
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});


test('Skill 0.3.5：使用前必须登录并确认绑定 AI 工具（不再自动创建体验账号）', async () => {
  await withServer(async (s) => {
    const home = mkTmp('aiex-login-required-');
    const env = { AIEX_API_BASE: s.url };
    try {
      // 未登录：直接上传应被拒绝，且不会生成任何自动账号/授权文件
      await logFullSession(home, env, { keyword: 'needlogin' });
      const distill = await runCli(['distill', '--json'], { home, env });
      assert.equal(distill.status, 0, distill.stderr);
      const denied = await runCli(['upload', '--satisfied', '--yes', '--json', '--no-anim'], { home, env });
      assert.equal(denied.status, 2);
      assert.match(denied.stdout + denied.stderr, /尚未登录|NOT_LOGGED_IN/);
      assert.equal(fs.existsSync(path.join(home, 'auth.json')), false);

      // 登录绑定后（设备授权确认或 Token）可正常上传
      const loginRes = await fetch(`${s.url}/api/v1/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'demo@ai-ex.local', password: 'aiex-demo-123' }) });
      const loginData = await loginRes.json();
      const saveToken = await runCli(['login', '--token', loginData.token, '--json'], { home, env });
      assert.equal(saveToken.status, 0, saveToken.stderr);
      const upload = await runCli(['upload', '--satisfied', '--yes', '--json', '--no-anim'], { home, env });
      assert.equal(upload.status, 0, upload.stderr + upload.stdout);
      assert.equal(JSON.parse(upload.stdout).status, 'pending_review');

      // 文档与默认地址：内置服务地址、无需 config，但首次需网站确认绑定
      const storeSrc = fs.readFileSync(path.join(ROOT, 'skill', 'src', 'store.js'), 'utf8');
      assert.match(storeSrc, /https:\/\/37qc4kj1ugskyfzrfe8\.traesite\.cn/);
      const skillDoc = fs.readFileSync(path.join(ROOT, 'skill', 'SKILL.md'), 'utf8');
      assert.match(skillDoc, /确认授权给该设备/);
      assert.match(skillDoc, /不要绕过登录/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
