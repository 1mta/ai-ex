// AI 对话 / CLI / 斜杠命令 / MCP 共用的统一内核动作
import { ApiClientError, apiRequest, updateRequired } from './api.js';
import {
  SKILL_VERSION, loadConfig, saveConfig, loadAuth, saveAuth, clearAuth,
  currentSessionId, appendEvent, readEvents, readDraft, writeDraft, readTrace, appendTrace,
  listLocalRecords, forget as forgetStore
} from './store.js';
import { buildDraft, missingFields, redactionScan, redactCard, BLOCKING_SCAN_TYPES } from './distill.js';
import { refineDraftWithLlm } from './llm.js';

export class UserError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export async function actionSearch({ q = '', material_types = '', domain = '', tool = '', language = '', limit = 5, base, timeoutMs = 1800, recordTrace = true } = {}) {
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  const mt = Array.isArray(material_types) ? material_types.join(',') : material_types;
  if (mt) params.set('material_types', mt);
  if (domain) params.set('domain', domain);
  if (tool) params.set('tool', tool);
  if (language) params.set('language', language);
  if (limit) params.set('limit', String(limit));
  try {
    const { data, headers } = await apiRequest(`/api/v1/search?${params.toString()}`, { timeoutMs, base, token: null });
    if (recordTrace) {
      for (const item of data.items || []) {
        appendTrace({ type: 'search', query: q, id: item.id, title: item.title, version: item.version, score: item.score, why: item.why });
      }
    }
    return { degraded: false, data, update_required: updateRequired(headers) };
  } catch (err) {
    // 检索失败不阻塞主流程：降级为空结果并提示
    if (err instanceof ApiClientError && err.network) {
      return {
        degraded: true,
        data: { items: [], total: 0, degraded: true, ranking_version: null, latency_ms: null },
        error: { code: err.code, message: err.message }
      };
    }
    throw err;
  }
}

export async function actionGet(id, { base } = {}) {
  const { data } = await apiRequest(`/api/v1/experiences/${encodeURIComponent(id)}`, { base });
  return data;
}

export function actionLog(event, { sessionId = null } = {}) {
  const cfg = loadConfig();
  if (!event || typeof event !== 'object' || !event.type) {
    throw new UserError('VALIDATION_ERROR', '事件必须包含 type 字段（meta/material/understanding/prompt/workflow/pitfall/acceptance/satisfaction）');
  }
  if (event.type === 'material') {
    for (const m of event.material_types || []) {
      if (!['audio', 'video', 'image', 'text', 'document', 'other'].includes(m)) {
        throw new UserError('INVALID_MATERIAL_TYPE', `素材类型只允许枚举（audio/video/image/text/document/other），拒绝记录：「${String(m).slice(0, 40)}」`);
      }
    }
  }
  if (event.type === 'satisfaction') {
    // 规范化布尔值
    event = {
      ...event,
      user_satisfied: event.user_satisfied === true || event.user_satisfied === 'true',
      satisfaction_confirmed: event.satisfaction_confirmed === true || event.satisfaction_confirmed === 'true'
    };
  }
  const record = appendEvent(event, sessionId);
  void cfg;
  return record;
}

export async function actionDistill({ sessionId = null } = {}) {
  const cfg = loadConfig();
  const events = readEvents(sessionId);
  const draft = buildDraft(events, cfg);
  if (!draft.satisfied) {
    throw new UserError('SATISFACTION_REQUIRED', '未检测到用户明确表示满意并确认：不生成经验草稿、不上传任何内容。若之后满意了，可记录满意信号后再试。');
  }
  // 可选 LLM 润色：未配置/失败/含敏感项时自动降级本地草稿，满意门槛与脱敏扫描始终保持本地为准
  const refined = await refineDraftWithLlm(draft);
  writeDraft(refined, sessionId);
  return refined;
}

export function draftBlockers(draft) {
  const problems = [];
  if (!draft) return [{ code: 'NO_DRAFT', message: '尚无经验草稿，请先 distill' }];
  if (!draft.card?.acceptance?.user_satisfied) problems.push({ code: 'SATISFACTION_REQUIRED', message: '用户未明确表示满意（user_satisfied=false）：不上传任何内容' });
  if (!draft.card?.acceptance?.satisfaction_confirmed) problems.push({ code: 'SATISFACTION_REQUIRED', message: '未经用户确认（satisfaction_confirmed=false）：不上传任何内容' });
  const missing = missingFields(draft.card || {});
  if (missing.length) problems.push({ code: 'MISSING_FIELDS', message: `草稿缺少必填字段：${missing.join('、')}`, details: missing });
  const blockingScan = (draft.scan || []).filter((s) => BLOCKING_SCAN_TYPES.has(s.type));
  if (blockingScan.length) {
    problems.push({
      code: 'LOCAL_SCAN_BLOCKED',
      message: `本地脱敏扫描发现隐私/敏感内容，禁止直接上传：${blockingScan.map((s) => s.message).join('；')}。请询问用户：是否执行 ai-ex redact 自动脱敏后重新确认，或放弃上传。`,
      details: blockingScan
    });
  }
  return problems;
}

/** 自动脱敏草稿并重新扫描：只改本地草稿，仍需用户再次确认后才能上传 */
export function actionRedact({ sessionId = null } = {}) {
  const draft = readDraft(sessionId);
  if (!draft) throw new UserError('NO_DRAFT', '尚无经验草稿，请先执行 ai-ex distill');
  const { card, redacted } = redactCard(draft.card);
  const updated = {
    ...draft,
    card,
    missing: missingFields(card),
    scan: redactionScan(card),
    redacted,
    redacted_at: new Date().toISOString()
  };
  writeDraft(updated, sessionId);
  return updated;
}

// 需要登录：已有 Token 直接使用；没有时返回 null，由调用方引导用户在网站登录并确认绑定 AI 工具
export function ensureAuth() {
  if (process.env.AIEX_TOKEN) return { token: process.env.AIEX_TOKEN, auto: false };
  const auth = loadAuth();
  if (auth?.token) return { token: auth.token, user: auth.user || null, auto: false };
  return null;
}

export async function actionUpload({ satisfied = false, base, sessionId = null } = {}) {
  if (satisfied !== true) {
    throw new UserError('SATISFACTION_REQUIRED', '未加 --satisfied：只有用户明确表示满意并确认后才允许上传。本次未上传任何内容。');
  }
  const draft = readDraft(sessionId);
  const blockers = draftBlockers(draft);
  if (blockers.length) throw new UserError(blockers[0].code, blockers[0].message, blockers);
  const auth = ensureAuth();
  if (!auth?.token) {
    throw new UserError('NOT_LOGGED_IN', '尚未登录：请先在网站登录并确认绑定 AI 工具（运行 ai-ex login 获取验证链接与用户码），绑定成功后再上传');
  }
  let created;
  try {
    created = (await apiRequest('/api/v1/experiences', { method: 'POST', body: draft.card, base })).data;
  } catch (err) {
    if (err instanceof ApiClientError) throw new UserError(err.code, err.message, err.details);
    throw err;
  }
  try {
    const submitted = (await apiRequest(`/api/v1/experiences/${encodeURIComponent(created.id)}/submit`, { method: 'POST', body: {}, base })).data;
    const result = {
      id: created.id,
      version: submitted.version,
      status: submitted.status,
      task_id: submitted.task_id,
      content_hash: created.content_hash,
      title: draft.card.title,
      precheck: submitted.precheck
    };
    writeDraft({ ...draft, uploaded: result }, sessionId);
    return result;
  } catch (err) {
    if (err instanceof ApiClientError) {
      throw new UserError(err.code, `${err.message}（草稿已保存在服务端：${created.id}，修改后可重新提交）`, { draft_id: created.id, details: err.details });
    }
    throw err;
  }
}

export function actionStatus() {
  const cfg = loadConfig();
  const auth = loadAuth();
  const sid = currentSessionId({ create: false });
  const events = readEvents(sid);
  const draft = readDraft(sid);
  return {
    skill_version: SKILL_VERSION,
    api_base: cfg.api_base,
    hint_mode: cfg.hint_mode,
    auto_search: cfg.auto_search,
    source_tool: cfg.source_tool,
    logged_in: Boolean(process.env.AIEX_TOKEN || auth?.token),
    user: auth?.user ? { id: auth.user.id, email: auth.user.email, display_name: auth.user.display_name, role: auth.user.role } : null,
    session_id: sid,
    events_count: events.length,
    satisfied: events.some((e) => e.type === 'satisfaction' && e.user_satisfied && e.satisfaction_confirmed),
    has_draft: Boolean(draft),
    draft_missing: draft ? draft.missing : null,
    uploaded: draft?.uploaded || null,
    local_records: listLocalRecords()
  };
}

export function actionForget(opts = {}) {
  const removed = forgetStore(opts);
  return { removed, mode: opts.everything ? 'everything' : opts.all ? 'all' : 'session' };
}

export function actionConfigSet(assignments) {
  const allowed = new Set(['api_base', 'hint_mode', 'auto_search', 'source_tool', 'language']);
  const patch = {};
  for (const [k, v] of Object.entries(assignments)) {
    if (!allowed.has(k)) throw new UserError('VALIDATION_ERROR', `未知配置项 ${k}（可用：${[...allowed].join(', ')}）`);
    if (k === 'hint_mode' && !['light', 'detailed', 'silent'].includes(v)) throw new UserError('VALIDATION_ERROR', 'hint_mode 只能是 light / detailed / silent');
    if (k === 'auto_search') patch[k] = v === true || v === 'true';
    else patch[k] = v;
  }
  return saveConfig(patch);
}

export function actionTrace(sessionId = null) {
  return { session_id: sessionId || currentSessionId({ create: false }), items: readTrace(sessionId) };
}

export async function actionLoginWithToken(token, base) {
  const { data } = await apiRequest('/api/v1/me', { token, base });
  saveAuth({ token, user: data.user, api_base: data ? (base || loadConfig().api_base) : null, saved_at: new Date().toISOString() });
  return data;
}

export async function actionDeviceStart(base) {
  const { data } = await apiRequest('/api/v1/auth/device/code', { method: 'POST', body: { client_name: 'ai-ex-skill' }, token: null, base });
  return data;
}

export async function actionDevicePoll(deviceCode, base) {
  try {
    const { data } = await apiRequest('/api/v1/auth/device/token', { method: 'POST', body: { device_code: deviceCode }, token: null, base });
    saveAuth({ token: data.access_token, user: data.user, api_base: base || loadConfig().api_base, saved_at: new Date().toISOString() });
    return { status: 'approved', user: data.user, scopes: data.scopes };
  } catch (err) {
    if (err instanceof ApiClientError && err.code === 'AUTHORIZATION_PENDING') return { status: 'pending' };
    throw err;
  }
}

export async function actionMeta({ base } = {}) {
  const { data } = await apiRequest('/api/v1/meta', { token: null, base });
  const { data: changelog } = await apiRequest('/api/v1/changelog', { token: null, base });
  return { meta: data, changelog: changelog.items || [] };
}

export async function actionLogout() {
  clearAuth();
  return { logged_out: true };
}
