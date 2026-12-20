// 可选 LLM 蒸馏增强：OpenAI 兼容 /chat/completions；未配置或失败时自动降级本地启发式，绝不放宽满意门槛
import { MATERIAL_TYPES, missingFields, redactionScan, BLOCKING_SCAN_TYPES } from './distill.js';

const ALLOWED_DOMAINS = ['video-production', 'software-web', 'writing-marketing', 'audio-podcast', 'visual-design', 'data-analysis', 'general'];
const TASK_TYPES = ['create', 'improve', 'analyze', 'automate', 'fix', 'learn'];
const OUTPUT_TYPES = ['video', 'image', 'copy', 'code', 'webpage', 'document', 'data', 'plan', 'audio', 'other'];

export function llmConfig(env = process.env) {
  const baseUrl = String(env.AIEX_LLM_BASE_URL || '').trim().replace(/\/+$/, '');
  const apiKey = String(env.AIEX_LLM_API_KEY || '').trim();
  const model = String(env.AIEX_LLM_MODEL || 'gpt-4o-mini').trim();
  const timeoutRaw = Number(env.AIEX_LLM_TIMEOUT_MS || 20000);
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 20000;
  return { enabled: Boolean(baseUrl && model), baseUrl, apiKey, model, timeoutMs };
}

function cleanString(v, max = 300) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function cleanList(value, minLen = 2, maxItems = 10, maxLen = 120) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    const s = String(item || '').trim().slice(0, maxLen);
    if (s.length < minLen || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

/** 把 LLM 返回的字段安全合并进本地草稿：拒绝越界/非法值，绝不允许修改满意门槛字段 */
export function mergeRefinedCard(originalCard, candidate) {
  const card = JSON.parse(JSON.stringify(originalCard));
  if (!candidate || typeof candidate !== 'object') return card;

  const title = cleanString(candidate.title, 80);
  if (title.length >= 4) card.title = title;
  const summary = cleanString(candidate.summary, 140);
  if (summary.length >= 10) card.summary = summary;
  const applicable = cleanString(candidate.applicable_when, 300);
  if (applicable.length >= 6) card.applicable_when = applicable;
  const notApplicable = cleanString(candidate.not_applicable_when, 300);
  if (notApplicable.length >= 6) card.not_applicable_when = notApplicable;

  const tags = cleanList(candidate.tags, 2, 8, 20);
  if (tags.length) card.tags = tags;

  if (ALLOWED_DOMAINS.includes(candidate.domain)) card.domain = candidate.domain;
  if (TASK_TYPES.includes(candidate.task_type)) card.task_type = candidate.task_type;
  if (OUTPUT_TYPES.includes(candidate.output_type)) card.output_type = candidate.output_type;
  if (Array.isArray(candidate.material_types)) {
    const mats = [...new Set(candidate.material_types.filter((m) => MATERIAL_TYPES.includes(m)))];
    if (mats.length) card.material_types = mats;
  }

  if (Array.isArray(candidate.understanding_and_corrections)) {
    const arr = candidate.understanding_and_corrections
      .map((u) => ({
        stage: cleanString(u?.stage || '关键节点', 60) || '关键节点',
        ai_understanding: cleanString(u?.ai_understanding, 500),
        user_correction: cleanString(u?.user_correction, 500),
        revised_understanding: cleanString(u?.revised_understanding, 500),
        evidence: cleanString(u?.evidence, 500)
      }))
      .filter((u) => ['ai_understanding', 'user_correction', 'revised_understanding', 'evidence'].every((k) => u[k].length >= 4))
      .slice(0, 8);
    if (arr.length) card.understanding_and_corrections = arr;
  }

  if (Array.isArray(candidate.ai_error_corrections)) {
    const arr = candidate.ai_error_corrections
      .map((e) => ({
        stage: cleanString(e?.stage || '关键节点', 60) || '关键节点',
        error: cleanString(e?.error, 500),
        symptom: cleanString(e?.symptom, 300),
        cause: cleanString(e?.cause, 400),
        correction: cleanString(e?.correction, 500),
        prevention: cleanString(e?.prevention, 400)
      }))
      .filter((e) => e.error.length >= 4 && e.correction.length >= 4)
      .slice(0, 8);
    if (arr.length) card.ai_error_corrections = arr;
  }

  if (Array.isArray(candidate.prompt_patterns)) {
    const arr = candidate.prompt_patterns
      .map((p) => ({
        stage: cleanString(p?.stage || '关键步骤', 60) || '关键步骤',
        pattern: cleanString(p?.pattern, 1000),
        why: cleanString(p?.why, 300)
      }))
      .filter((p) => p.pattern.length >= 12 && p.why.length >= 1)
      .slice(0, 6);
    if (arr.length) card.prompt_patterns = arr;
  }

  if (Array.isArray(candidate.workflow)) {
    const arr = candidate.workflow
      .map((w, i) => ({
        step: i + 1,
        goal: cleanString(w?.goal, 200),
        action: cleanString(w?.action, 500),
        checkpoint: cleanString(w?.checkpoint, 300)
      }))
      .filter((w) => w.goal.length >= 1 && w.action.length >= 1)
      .slice(0, 10);
    if (arr.length) card.workflow = arr;
  }

  if (Array.isArray(candidate.pitfalls)) {
    const arr = candidate.pitfalls
      .map((p) => ({
        mistake: cleanString(p?.mistake, 200),
        symptom: cleanString(p?.symptom, 300),
        fix: cleanString(p?.fix, 400)
      }))
      .filter((p) => p.mistake.length >= 1 && p.fix.length >= 1)
      .slice(0, 8);
    if (arr.length) card.pitfalls = arr;
  }

  if (candidate.acceptance && typeof candidate.acceptance === 'object') {
    const outcome = cleanString(candidate.acceptance.final_outcome, 300);
    if (outcome.length >= 4) card.acceptance.final_outcome = outcome;
    const criteria = cleanList(candidate.acceptance.quality_criteria, 2, 10, 200);
    if (criteria.length) card.acceptance.quality_criteria = criteria;
    const signals = cleanList(candidate.acceptance.satisfaction_signals, 2, 10, 200);
    if (signals.length) card.acceptance.satisfaction_signals = signals;
  }

  // 满意门槛字段永远以本地记录为准：LLM 不得修改 user_satisfied / satisfaction_confirmed
  card.acceptance.user_satisfied = originalCard.acceptance.user_satisfied;
  card.acceptance.satisfaction_confirmed = originalCard.acceptance.satisfaction_confirmed;
  // 溯源信息保持本地生成的脱敏说明与版本，不采纳模型输出
  card.provenance = originalCard.provenance;
  return card;
}

function parseJsonFromContent(content) {
  const text = String(content || '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const raw = fenced ? fenced[1].trim() : text;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('LLM 返回不包含 JSON 对象');
  return JSON.parse(raw.slice(start, end + 1));
}

function buildMessages(card) {
  const system = [
    '你是经验卡整理助手。只能基于给定草稿内容润色与补全表达，不得编造用户未提供的具体事实。',
    '经验卡的核心是「AI 所犯错误 + 用户修正」：title 与 summary 应优先概括关键错误点与修正办法，理解与修正链、AI 工具错误点与修正经验是主体内容，其余字段仅作辅助上下文。',
    '不得修改满意门槛字段；不得输出原始素材、文件名、本地路径、邮箱、手机号或密钥。',
    '严格返回 JSON 对象，字段：title, summary, tags, applicable_when, not_applicable_when, material_types, domain, task_type, output_type, understanding_and_corrections, ai_error_corrections[{stage, error, symptom, cause, correction, prevention}], prompt_patterns, workflow, pitfalls, acceptance{final_outcome, quality_criteria, satisfaction_signals}。',
    `domain 只允许：${ALLOWED_DOMAINS.join(', ')}`,
    `material_types 只允许：${MATERIAL_TYPES.join(', ')}`,
    `task_type 只允许：${TASK_TYPES.join(', ')}；output_type 只允许：${OUTPUT_TYPES.join(', ')}`
  ].join('\n');
  const user = `当前经验卡草稿（JSON）：\n${JSON.stringify(card)}`;
  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ];
}

async function callLlm(cfg, messages, fetchImpl) {
  const url = `${cfg.baseUrl}/chat/completions`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  const request = async (withResponseFormat) => {
    const body = {
      model: cfg.model,
      temperature: 0.2,
      messages
    };
    if (withResponseFormat) body.response_format = { type: 'json_object' };
    return fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal });
  };
  try {
    let res = await request(true);
    if (res.status === 400 || res.status === 422) {
      // 部分 OpenAI 兼容服务不支持 response_format：去掉后重试一次
      res = await request(false);
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`LLM 请求失败：HTTP ${res.status}${errText ? ` ${errText.slice(0, 120)}` : ''}`);
    }
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) throw new Error('LLM 响应缺少 choices[0].message.content');
    return { candidate: parseJsonFromContent(content), model: data.model || cfg.model };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 可选 LLM 润色草稿：
 * - 未配置 LLM → 原样返回（llm.used=false, configured=false）
 * - 本地脱敏扫描命中阻断项 → 跳过外部调用，避免泄露敏感内容
 * - 调用/解析失败/超时 → 原样返回并标记 error，不阻塞蒸馏上传流程
 */
export async function refineDraftWithLlm(draft, { env = process.env, fetchImpl = fetch } = {}) {
  const cfg = llmConfig(env);
  if (!cfg.enabled) {
    return { ...draft, llm: { used: false, configured: false } };
  }
  const blocking = (draft.scan || []).filter((s) => BLOCKING_SCAN_TYPES.has(s.type));
  if (blocking.length) {
    return {
      ...draft,
      llm: { used: false, configured: true, skipped: true, reason: 'local_scan_blocked', message: '本地脱敏扫描存在敏感项，已跳过外部 LLM 润色' }
    };
  }
  try {
    const messages = buildMessages(draft.card);
    const { candidate, model } = await callLlm(cfg, messages, fetchImpl);
    const merged = mergeRefinedCard(draft.card, candidate);
    return {
      ...draft,
      card: merged,
      missing: missingFields(merged),
      scan: redactionScan(merged),
      llm: { used: true, configured: true, provider: 'openai-compatible', model, refined_at: new Date().toISOString() }
    };
  } catch (err) {
    return {
      ...draft,
      llm: {
        used: false,
        configured: true,
        provider: 'openai-compatible',
        model: cfg.model,
        error: String(err?.message || err).slice(0, 300)
      }
    };
  }
}
