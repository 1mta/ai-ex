// 本地蒸馏（启发式，不调用大模型）：把会话事件整理成经验卡草稿；未满意绝不生成可上传草稿
import { SKILL_VERSION } from './store.js';

export const MATERIAL_TYPES = ['audio', 'video', 'image', 'text', 'document', 'other'];

export const PRIVACY_ASK_NOTE = '隐私保护：上传前必须向用户展示草稿摘要与扫描结果并询问确认；检测到任何敏感项时不得上传，先询问用户是否执行 ai-ex redact 自动脱敏或放弃上传。';

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/g;
const ID_CARD_RE = /(?<![0-9A-Za-z])[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])/g;
const BANK_CARD_RE = /(?<!\d)(?:62\d{14,17}|4\d{15}|5[1-5]\d{14}|3[47]\d{13})(?!\d)/g;
const DATA_URI_RE = /data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{8,}/gi;
const URL_TOKEN_RE = /https?:\/\/[^\s"'）)】\]]*(?:[?&](?:token|key|sig|signature|auth|session|password|secret|access_token)=|\/\/[^/\s:@]+:[^/\s@]+@)[^\s"'）)】\]]*/gi;
const CONTACT_LABEL_RE = /(?:微信|WeChat|WX|QQ|电话|手机号|联系方式|邮箱|Email|身份证|银行卡|住址|家庭住址)\s*[：:]\s*[^\s，。；;、]+/gi;
const FILENAME_RE = /(?:^|[\s"'（(【[])([^\s"'）)】\]]{1,80}\.(?:mp4|mov|avi|mkv|webm|png|jpe?g|gif|webp|bmp|svg|pdf|docx?|xlsx?|pptx?|zip|rar|7z|mp3|wav|flac|m4a|psd|sketch|fig|prproj|aep)\b)/gi;
const ABS_PATH_RE = /(?:[A-Za-z]:\\|\/(?:Users|home|var|tmp|mnt|Volumes)\/)[^\s"']+/g;
const SECRET_RE = /(?:sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|Bearer\s+[A-Za-z0-9._~+/-]{20,}=*|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g;

// 命中这些类型的草稿一律禁止上传，必须先让用户选择：自动脱敏（ai-ex redact）或放弃上传
export const BLOCKING_SCAN_TYPES = new Set([
  'email', 'phone', 'id_card', 'bank_card', 'secret', 'data_uri', 'url_token', 'filename', 'path', 'contact'
]);

// 自动脱敏类型 -> 占位符（从最具体到最宽泛依次替换，避免误伤占位符）
const REDACT_RULES = [
  { type: 'data_uri', re: DATA_URI_RE, placeholder: '[已移除内嵌数据]' },
  { type: 'secret', re: SECRET_RE, placeholder: '[已隐藏密钥]' },
  { type: 'url_token', re: URL_TOKEN_RE, placeholder: '[已隐藏敏感链接]' },
  { type: 'email', re: EMAIL_RE, placeholder: '[已隐藏邮箱]' },
  { type: 'phone', re: PHONE_RE, placeholder: '[已隐藏手机号]' },
  { type: 'id_card', re: ID_CARD_RE, placeholder: '[已隐藏证件号]' },
  { type: 'bank_card', re: BANK_CARD_RE, placeholder: '[已隐藏银行卡号]' },
  { type: 'abs_path', re: ABS_PATH_RE, placeholder: '[本地路径已移除]' },
  { type: 'filename', re: FILENAME_RE, placeholder: '[文件名已移除]', keepPrefix: true },
  { type: 'contact', re: CONTACT_LABEL_RE, placeholder: '[联系方式已脱敏]' }
];

export function newBuilder() {
  return {
    meta: {},
    materials: [],
    understanding: [],
    errorCorrections: [],
    prompts: [],
    workflow: [],
    pitfalls: [],
    acceptanceSignals: [],
    qualityCriteria: [],
    finalOutcome: '',
    satisfaction: { user_satisfied: false, satisfaction_confirmed: false, signals: [] }
  };
}

export function applyEvent(builder, ev) {
  if (!ev || typeof ev !== 'object') return builder;
  const type = ev.type;
  if (type === 'meta') {
    for (const key of ['title', 'summary', 'domain', 'task_type', 'output_type', 'language', 'license', 'applicable_when', 'not_applicable_when', 'author_display']) {
      if (typeof ev[key] === 'string' && ev[key].trim()) builder.meta[key] = ev[key].trim();
    }
    if (Array.isArray(ev.tags)) builder.meta.tags = ev.tags.map((t) => String(t).trim()).filter(Boolean);
  } else if (type === 'material') {
    for (const m of ev.material_types || []) {
      if (!MATERIAL_TYPES.includes(m)) {
        throw new Error(`素材类型只允许枚举 ${MATERIAL_TYPES.join('/')}，不接受文件名或自由文本：「${String(m).slice(0, 40)}」`);
      }
      if (!builder.materials.includes(m)) builder.materials.push(m);
    }
  } else if (type === 'understanding') {
    builder.understanding.push({
      stage: ev.stage || '关键节点',
      ai_understanding: ev.ai_understanding || '',
      user_correction: ev.user_correction || '',
      revised_understanding: ev.revised_understanding || '',
      evidence: ev.evidence || ''
    });
  } else if (type === 'ai_error' || type === 'ai_error_correction' || type === 'error_correction') {
    builder.errorCorrections.push({
      stage: ev.stage || '关键节点',
      error: ev.error || ev.ai_error || ev.mistake || '',
      symptom: ev.symptom || '',
      cause: ev.cause || ev.reason || '',
      correction: ev.correction || ev.fix || '',
      prevention: ev.prevention || ev.avoid || ''
    });
  } else if (type === 'prompt') {
    builder.prompts.push({ stage: ev.stage || '关键步骤', pattern: ev.pattern || '', why: ev.why || '' });
  } else if (type === 'workflow') {
    builder.workflow.push({
      step: builder.workflow.length + 1,
      goal: ev.goal || '',
      action: ev.action || '',
      checkpoint: ev.checkpoint || ''
    });
  } else if (type === 'pitfall') {
    builder.pitfalls.push({ mistake: ev.mistake || '', symptom: ev.symptom || '', fix: ev.fix || '' });
  } else if (type === 'acceptance') {
    if (typeof ev.final_outcome === 'string' && ev.final_outcome.trim()) builder.finalOutcome = ev.final_outcome.trim();
    if (Array.isArray(ev.signals)) builder.acceptanceSignals.push(...ev.signals.filter(Boolean));
    if (Array.isArray(ev.quality_criteria)) builder.qualityCriteria.push(...ev.quality_criteria.filter(Boolean));
  } else if (type === 'satisfaction') {
    builder.satisfaction = {
      user_satisfied: ev.user_satisfied === true,
      satisfaction_confirmed: ev.satisfaction_confirmed === true,
      signals: Array.isArray(ev.signals) ? ev.signals.filter(Boolean) : []
    };
  }
  return builder;
}

export function cardFromBuilder(builder, config = {}) {
  const unique = (arr) => [...new Set(arr.map((s) => String(s).trim()).filter(Boolean))];
  return {
    schema_version: 1,
    title: builder.meta.title || '',
    summary: builder.meta.summary || '',
    language: builder.meta.language || config.language || 'zh-CN',
    domain: builder.meta.domain || 'general',
    task_type: builder.meta.task_type || 'create',
    output_type: builder.meta.output_type || 'other',
    tags: builder.meta.tags || [],
    license: builder.meta.license || 'CC-BY-4.0',
    visibility: 'public',
    applicable_when: builder.meta.applicable_when || '',
    not_applicable_when: builder.meta.not_applicable_when || '',
    material_types: builder.materials,
    understanding_and_corrections: builder.understanding,
    ai_error_corrections: builder.errorCorrections,
    prompt_patterns: builder.prompts,
    workflow: builder.workflow,
    pitfalls: builder.pitfalls,
    acceptance: {
      user_satisfied: builder.satisfaction.user_satisfied,
      satisfaction_confirmed: builder.satisfaction.satisfaction_confirmed,
      satisfaction_signals: unique([...builder.acceptanceSignals, ...builder.satisfaction.signals]),
      final_outcome: builder.finalOutcome,
      quality_criteria: unique(builder.qualityCriteria)
    },
    provenance: {
      source_tool: config.source_tool || 'generic',
      author_display: builder.meta.author_display || '匿名创作者',
      redaction: '已由 Skill 本地脱敏扫描；未包含原始素材与聊天原文',
      skill_version: SKILL_VERSION
    }
  };
}

export function buildDraft(events, config = {}) {
  const builder = newBuilder();
  for (const ev of events) applyEvent(builder, ev);
  const card = cardFromBuilder(builder, config);
  return {
    generated_at: new Date().toISOString(),
    skill_version: SKILL_VERSION,
    satisfied: card.acceptance.user_satisfied === true && card.acceptance.satisfaction_confirmed === true,
    card,
    missing: missingFields(card),
    scan: redactionScan(card)
  };
}

export function missingFields(card) {
  const missing = [];
  if (!card.title || card.title.length < 4 || card.title.length > 80) missing.push('title（4~80 字）');
  if (!card.summary || card.summary.length < 10 || card.summary.length > 140) missing.push('summary（10~140 字）');
  if (!card.applicable_when || card.applicable_when.length < 6) missing.push('applicable_when（适用场景）');
  if (!card.not_applicable_when || card.not_applicable_when.length < 6) missing.push('not_applicable_when（不适用边界）');
  if (!card.material_types || card.material_types.length === 0) missing.push('material_types（至少 1 个素材类型枚举）');
  if (!card.understanding_and_corrections || card.understanding_and_corrections.length === 0) {
    missing.push('understanding_and_corrections（AI 理解 → 用户修正 → 修正后理解 → 证据）');
  } else {
    card.understanding_and_corrections.forEach((u, i) => {
      for (const k of ['ai_understanding', 'user_correction', 'revised_understanding', 'evidence']) {
        if (!u[k] || u[k].length < 4) missing.push(`understanding_and_corrections[${i}].${k}`);
      }
    });
  }
  if (Array.isArray(card.ai_error_corrections)) {
    card.ai_error_corrections.forEach((e, i) => {
      if (!e.error || e.error.length < 4) missing.push(`ai_error_corrections[${i}].error（AI 工具错误点 ≥4 字）`);
      if (!e.correction || e.correction.length < 4) missing.push(`ai_error_corrections[${i}].correction（修正经验 ≥4 字）`);
    });
  }
  if (!card.prompt_patterns || card.prompt_patterns.length === 0) {
    missing.push('prompt_patterns（至少 1 条提示词模板）');
  } else {
    card.prompt_patterns.forEach((p, i) => {
      if (!p.pattern || p.pattern.length < 12) missing.push(`prompt_patterns[${i}].pattern（≥12 字）`);
      if (!p.why) missing.push(`prompt_patterns[${i}].why`);
    });
  }
  if (!card.acceptance.final_outcome || card.acceptance.final_outcome.length < 4) missing.push('acceptance.final_outcome（满意结果）');
  if (!card.acceptance.satisfaction_signals || card.acceptance.satisfaction_signals.length === 0) missing.push('acceptance.satisfaction_signals（满意信号）');
  if (!card.acceptance.quality_criteria || card.acceptance.quality_criteria.length === 0) missing.push('acceptance.quality_criteria（验收标准）');
  if (!card.acceptance.user_satisfied || !card.acceptance.satisfaction_confirmed) missing.push('acceptance.user_satisfied / satisfaction_confirmed（用户明确满意并确认）');
  return missing;
}

export function redactionScan(card) {
  const issues = [];
  let urlCount = 0;
  const walk = (value, path) => {
    if (typeof value === 'string') {
      for (const m of value.match(EMAIL_RE) || []) issues.push({ field: path, type: 'email', message: `疑似邮箱：${m.slice(0, 3)}***` });
      for (const m of value.match(PHONE_RE) || []) issues.push({ field: path, type: 'phone', message: `疑似手机号：${m.slice(0, 3)}****${m.slice(-2)}` });
      for (const m of value.match(ID_CARD_RE) || []) issues.push({ field: path, type: 'id_card', message: `疑似身份证件号：${m.slice(0, 4)}***` });
      for (const m of value.match(BANK_CARD_RE) || []) issues.push({ field: path, type: 'bank_card', message: `疑似银行卡号：${m.slice(0, 4)}***` });
      for (const m of value.match(SECRET_RE) || []) issues.push({ field: path, type: 'secret', message: '疑似密钥 / Token' });
      for (const m of value.match(URL_TOKEN_RE) || []) issues.push({ field: path, type: 'url_token', message: '疑似带 token/签名的敏感链接' });
      for (const m of value.match(DATA_URI_RE) || []) issues.push({ field: path, type: 'data_uri', message: '疑似内嵌 data URI 素材' });
      for (const m of value.match(FILENAME_RE) || []) issues.push({ field: path, type: 'filename', message: `疑似文件名：${m.trim()}（只允许素材类型枚举）` });
      for (const m of value.match(ABS_PATH_RE) || []) issues.push({ field: path, type: 'path', message: `疑似本地路径：${m.slice(0, 40)}` });
      for (const m of value.match(CONTACT_LABEL_RE) || []) issues.push({ field: path, type: 'contact', message: '疑似联系方式 / 证件标注（如 微信/QQ/电话/邮箱/身份证）' });
      urlCount += (value.match(/https?:\/\/[^\s"'）)]+/g) || []).length;
    } else if (Array.isArray(value)) {
      value.forEach((v, i) => walk(v, `${path}[${i}]`));
    } else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) walk(v, path ? `${path}.${k}` : k);
    }
  };
  walk(card, '');
  const seen = new Set();
  const unique = issues.filter((i) => {
    const k = `${i.field}|${i.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (urlCount > 0) unique.push({ field: '', type: 'url', message: `包含 ${urlCount} 个外链，请询问用户是否保留（服务端会做安全预检）` });
  return unique;
}

/** 自动脱敏：把草稿中命中的敏感片段替换为占位符，返回新草稿与替换统计（不直接上传） */
export function redactCard(card) {
  const counts = {};
  let total = 0;
  const cleanString = (value) => {
    let s = value;
    for (const rule of REDACT_RULES) {
      const re = new RegExp(rule.re.source, rule.re.flags);
      s = s.replace(re, (...args) => {
        const match = args[0];
        const groups = args.slice(1, -2);
        counts[rule.type] = (counts[rule.type] || 0) + 1;
        total += 1;
        if (rule.keepPrefix) return `${groups[0] || ''}${rule.placeholder}`;
        return rule.placeholder;
      });
    }
    return s;
  };
  const walk = (value) => {
    if (typeof value === 'string') return value ? cleanString(value) : value;
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) out[k] = walk(v);
      return out;
    }
    return value;
  };
  const redactedCard = walk(JSON.parse(JSON.stringify(card || {})));
  return { card: redactedCard, redacted: { total, counts } };
}

export function summarizeDraft(draft) {
  const c = draft.card;
  const lines = [];
  lines.push(`标题：${c.title || '（未填写）'}`);
  lines.push(`摘要：${c.summary || '（未填写）'}`);
  lines.push(`领域：${c.domain} · 素材类型：${c.material_types.join(', ') || '（未填写）'}`);
  lines.push(`适用：${c.applicable_when || '（未填写）'}`);
  lines.push(`不适用：${c.not_applicable_when || '（未填写）'}`);
  lines.push('经验核心（AI 所犯错误 + 用户修正）：');
  lines.push(`  理解与修正链：${c.understanding_and_corrections.length} 条`);
  lines.push(`  AI 工具错误点与修正经验：${(c.ai_error_corrections || []).length} 条`);
  lines.push(`  常见坑：${c.pitfalls.length} 条`);
  lines.push('辅助上下文：');
  lines.push(`  提示词模板：${c.prompt_patterns.length} 条`);
  lines.push(`  流程：${c.workflow.length} 步`);
  lines.push(`满意门槛：user_satisfied=${c.acceptance.user_satisfied} · satisfaction_confirmed=${c.acceptance.satisfaction_confirmed}`);
  lines.push(`本次将上传：AI 所犯错误与用户修正（核心）+ 素材类型 + 提示词/流程等辅助上下文（不含原始素材、文件名、聊天原文）`);
  if (draft.llm?.used) lines.push(`整理增强：LLM 润色（${draft.llm.model || 'unknown'}）`);
  else if (draft.llm?.configured && draft.llm?.error) lines.push(`整理增强：LLM 不可用，已降级本地启发式（${draft.llm.error}）`);
  else if (draft.llm?.skipped) lines.push('整理增强：本地脱敏扫描存在敏感项，已跳过外部 LLM 润色');
  else lines.push('整理增强：本地启发式（未配置外部 LLM，可通过 AIEX_LLM_* 开启）');
  if (draft.missing.length) {
    lines.push(`待补充字段（${draft.missing.length}）：`);
    for (const m of draft.missing) lines.push(`  - ${m}`);
  }
  if (draft.scan.length) {
    lines.push(`本地脱敏扫描提示（${draft.scan.length}）：`);
    for (const s of draft.scan) lines.push(`  - [${s.type}] ${s.field}: ${s.message}`);
    lines.push('处理要求：请询问用户 —— 是否执行 ai-ex redact 自动脱敏后重新确认，或放弃上传；在用户明确同意前不得上传。');
  } else {
    lines.push('隐私扫描：未发现邮箱/手机号/证件号/银行卡/密钥/文件名/路径等明显敏感内容。');
  }
  lines.push(PRIVACY_ASK_NOTE);
  return lines.join('\n');
}
