// 经验卡 Schema 校验、内容边界检查（原始素材/文件名拒收）、PII/注入预扫描
import {
  MATERIAL_TYPES,
  TASK_TYPES,
  OUTPUT_TYPES,
  SOURCE_TOOLS,
  LANGUAGES,
  LICENSES,
  DOMAINS
} from './taxonomy.js';
import { canonicalStringify, sha256Hex } from './util.js';

const ALLOWED_FIELDS = new Set([
  'schema_version',
  'title',
  'summary',
  'language',
  'domain',
  'task_type',
  'output_type',
  'tags',
  'license',
  'visibility',
  'applicable_when',
  'not_applicable_when',
  'material_types',
  'understanding_and_corrections',
  'prompt_patterns',
  'workflow',
  'pitfalls',
  'acceptance',
  'provenance'
]);

// 客户端可能回传的系统字段：静默忽略（不得进入经验卡内容）
const SYSTEM_FIELDS = new Set([
  'id',
  'version',
  'version_no',
  'content_hash',
  'hash',
  'stats',
  'why',
  'author',
  'updated',
  'created_at',
  'updated_at',
  'card'
]);

const FORBIDDEN_KEY_RE = /^(?:file_?names?|filenames?|raw_?materials?|raw_?files?|raw_?assets?|attachments?|files?|media_?files?|uploaded_?files?|original_?files?|chat_?logs?|raw_?chat|conversation_?raw|allow_raw_materials|raw_?content|asset_?contents?)$/i;

const FILENAME_RE = /(?:^|[\s"'（(【[])([^\s"'）)】\]]{1,80}\.(?:mp4|mov|avi|mkv|webm|png|jpe?g|gif|webp|bmp|svg|pdf|docx?|xlsx?|pptx?|zip|rar|7z|mp3|wav|flac|m4a|psd|sketch|fig|prproj|aep)\b)/gi;
const ABS_PATH_RE = /(?:^|[\s"'（(])(?:[A-Za-z]:\\|\/(?:Users|home|var|tmp|mnt|Volumes)\/)[^\s"']+/g;
const DATA_URI_RE = /data:(?:image|video|audio|application)\/[a-z0-9.+-]+;base64,/i;

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/g;
const ID_CARD_RE = /(?<![0-9A-Za-z])[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])/g;
const BANK_CARD_RE = /(?<!\d)(?:62\d{14,17}|4\d{15}|5[1-5]\d{14}|3[47]\d{13})(?!\d)/g;
const CONTACT_LABEL_RE = /(?:微信|WeChat|WX|QQ|电话|手机号|联系方式|邮箱|Email|身份证|银行卡|住址|家庭住址)\s*[：:]\s*[^\s，。；;、]+/gi;
const URL_TOKEN_RE = /https?:\/\/[^\s"'）)】\]]*(?:[?&](?:token|key|sig|signature|auth|session|password|secret|access_token)=|\/\/[^/\s:@]+:[^/\s@]+@)[^\s"'）)】\]]*/gi;
const SECRET_RES = [
  /sk-[A-Za-z0-9_-]{16,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /Bearer\s+[A-Za-z0-9._~+/-]{20,}=*/g,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g
];

const INJECTION_RES = [
  { id: 'ignore_instructions', re: /(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above)\s+instructions/i },
  { id: 'ignore_zh', re: /忽略(?:之前|以上|前面|所有)(?:的)?(?:所有|一切)?(?:的)?(?:指令|规则|提示|要求)/ },
  { id: 'system_prompt', re: /(?:system\s*prompt|系统提示词|developer\s*message)/i },
  { id: 'role_override', re: /(?:你现在是|you\s+are\s+now|act\s+as\s+an?\s+)/i },
  { id: 'exfiltrate', re: /(?:curl|wget)\s+https?:\/\/|读取\s*(?:\.env|环境变量|密钥|api[_\s-]?key)/i },
  { id: 'jailbreak', re: /(?:越狱|jailbreak|DAN\s*mode|无视所有限制)/i }
];

const URL_RE = /https?:\/\/[^\s"'）)】\]]+/g;

function asString(v, max = 4000) {
  if (typeof v !== 'string') return '';
  return v.trim().slice(0, max);
}

function asArray(v) {
  if (Array.isArray(v)) return v;
  if (v === undefined || v === null) return [];
  return [v];
}

function trimItem(v) {
  return typeof v === 'string' ? v.trim() : '';
}

/**
 * 将外部输入规范化为受控 schema（只保留白名单字段；未知字段报错）
 */
export function normalizeCard(input) {
  const errors = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { card: null, errors: [{ field: '', code: 'VALIDATION_ERROR', message: '经验卡必须是 JSON 对象' }] };
  }
  for (const key of Object.keys(input)) {
    if (SYSTEM_FIELDS.has(key)) continue;
    if (!ALLOWED_FIELDS.has(key)) {
      errors.push({ field: key, code: 'SCHEMA_UNKNOWN_FIELD', message: `未知字段 ${key}；经验卡只接受受控 schema 字段` });
    }
  }

  const domain = asString(input.domain, 64) || 'general';
  const acc = input.acceptance && typeof input.acceptance === 'object' ? input.acceptance : {};
  const prov = input.provenance && typeof input.provenance === 'object' ? input.provenance : {};

  const card = {
    schema_version: 1,
    title: asString(input.title, 120),
    summary: asString(input.summary, 300),
    language: asString(input.language, 16) || 'zh-CN',
    domain,
    task_type: asString(input.task_type, 32) || 'create',
    output_type: asString(input.output_type, 32) || 'other',
    tags: asArray(input.tags).map(trimItem).filter(Boolean).slice(0, 12),
    license: asString(input.license, 32) || 'CC-BY-4.0',
    visibility: asString(input.visibility, 16) || 'public',
    applicable_when: asString(input.applicable_when, 600),
    not_applicable_when: asString(input.not_applicable_when, 600),
    material_types: asArray(input.material_types).map(trimItem).filter((x, i, a) => x && a.indexOf(x) === i),
    understanding_and_corrections: asArray(input.understanding_and_corrections).map((it) => {
      const o = it && typeof it === 'object' ? it : {};
      return {
        stage: asString(o.stage, 80) || '关键节点',
        ai_understanding: asString(o.ai_understanding ?? o.ai, 500),
        user_correction: asString(o.user_correction ?? o.correction, 500),
        revised_understanding: asString(o.revised_understanding ?? o.revised, 500),
        evidence: asString(o.evidence, 500)
      };
    }).slice(0, 12),
    prompt_patterns: asArray(input.prompt_patterns ?? input.prompts).map((it) => {
      const o = it && typeof it === 'object' ? it : {};
      return {
        stage: asString(o.stage, 80) || '关键步骤',
        pattern: asString(o.pattern, 1500),
        why: asString(o.why, 500)
      };
    }).slice(0, 12),
    workflow: asArray(input.workflow).map((it, i) => {
      const o = it && typeof it === 'object' ? it : {};
      return {
        step: Number.isFinite(Number(o.step)) ? Number(o.step) : i + 1,
        goal: asString(o.goal, 200),
        action: asString(o.action, 400),
        checkpoint: asString(o.checkpoint, 200)
      };
    }).slice(0, 12),
    pitfalls: asArray(input.pitfalls).map((it) => {
      const o = it && typeof it === 'object' ? it : {};
      return {
        mistake: asString(o.mistake, 300),
        symptom: asString(o.symptom, 300),
        fix: asString(o.fix, 300)
      };
    }).slice(0, 12),
    acceptance: {
      user_satisfied: acc.user_satisfied === true,
      satisfaction_confirmed: acc.satisfaction_confirmed === true,
      satisfaction_signals: asArray(acc.satisfaction_signals ?? acc.signals).map(trimItem).filter(Boolean).slice(0, 10),
      final_outcome: asString(acc.final_outcome ?? acc.outcome, 500),
      quality_criteria: asArray(acc.quality_criteria ?? acc.criteria).map(trimItem).filter(Boolean).slice(0, 10)
    },
    provenance: {
      source_tool: asString(prov.source_tool, 40) || 'generic',
      author_display: asString(prov.author_display, 80) || '匿名创作者',
      redaction: asString(prov.redaction, 300) || '已由贡献者确认脱敏；未包含原始素材与聊天原文',
      skill_version: asString(prov.skill_version, 32)
    }
  };

  return { card, errors };
}

/** 基础结构校验（枚举、类型、长度） */
export function validateStructure(card) {
  const errors = [];
  const err = (field, message, code = 'VALIDATION_ERROR') => errors.push({ field, code, message });
  if (!card.title) err('title', '标题必填');
  if (!card.summary) err('summary', '摘要必填');
  if (!DOMAINS.some((d) => d.id === card.domain)) err('domain', `未知领域 ${card.domain}；请使用 /taxonomy 中的领域 ID`);
  if (!TASK_TYPES.includes(card.task_type)) err('task_type', `任务类型必须是 ${TASK_TYPES.join('/')}`);
  if (!OUTPUT_TYPES.includes(card.output_type)) err('output_type', `产出形态必须是 ${OUTPUT_TYPES.join('/')}`);
  if (!LANGUAGES.includes(card.language)) err('language', `语言必须是 ${LANGUAGES.join('/')}`);
  if (!LICENSES.includes(card.license)) err('license', `许可必须是 ${LICENSES.join('/')}`);
  if (!['public', 'unlisted'].includes(card.visibility)) err('visibility', 'visibility 只能是 public / unlisted');
  if (!SOURCE_TOOLS.includes(card.provenance.source_tool)) err('provenance.source_tool', `宿主工具类别必须是 ${SOURCE_TOOLS.join('/')}`);
  if (!card.applicable_when) err('applicable_when', '适用场景 applicable_when 必填');
  if (!card.not_applicable_when) err('not_applicable_when', '不适用边界 not_applicable_when 必填');

  if (!Array.isArray(card.material_types) || card.material_types.length === 0) {
    err('material_types', `至少选择 1 个素材类型枚举（${MATERIAL_TYPES.join('/')}）`);
  } else {
    for (const m of card.material_types) {
      if (!MATERIAL_TYPES.includes(m)) {
        err('material_types', `素材类型只接受枚举：${MATERIAL_TYPES.join('/')}；不接受自由文本或文件名（收到 "${String(m).slice(0, 40)}"）`);
      }
    }
  }
  if (card.understanding_and_corrections.length === 0) {
    err('understanding_and_corrections', '至少 1 条「AI 理解 → 用户修正 → 修正后理解 → 证据」');
  }
  card.understanding_and_corrections.forEach((it, i) => {
    if (!it.ai_understanding) err(`understanding_and_corrections[${i}].ai_understanding`, '缺少 AI 当时的理解');
    if (!it.user_correction) err(`understanding_and_corrections[${i}].user_correction`, '缺少用户修正');
    if (!it.revised_understanding) err(`understanding_and_corrections[${i}].revised_understanding`, '缺少修正后的理解');
    if (!it.evidence) err(`understanding_and_corrections[${i}].evidence`, '缺少来自会话的证据');
  });
  if (card.prompt_patterns.length === 0) {
    err('prompt_patterns', '至少 1 条提示词模板（写模式不写原文）');
  }
  card.prompt_patterns.forEach((it, i) => {
    if (!it.pattern) err(`prompt_patterns[${i}].pattern`, '缺少提示词模板内容');
    if (!it.why) err(`prompt_patterns[${i}].why`, '缺少「为什么这样写」');
  });
  if (card.workflow.some((w) => !w.goal && !w.action)) err('workflow', '流程步骤缺少 goal/action');
  if (card.pitfalls.some((p) => !p.mistake || !p.fix)) err('pitfalls', '常见坑需要 mistake 与 fix');
  if (!card.acceptance.final_outcome) err('acceptance.final_outcome', '缺少满意结果描述');
  return errors;
}

/** 满意门槛（硬规则）：必须明确满意且经用户确认 */
export function checkSatisfaction(card) {
  const issues = [];
  const acc = card?.acceptance || {};
  if (acc.user_satisfied !== true) {
    issues.push({ field: 'acceptance.user_satisfied', code: 'SATISFACTION_REQUIRED', message: '只有在用户明确表示满意后才允许上传：acceptance.user_satisfied 必须为 true' });
  }
  if (acc.satisfaction_confirmed !== true) {
    issues.push({ field: 'acceptance.satisfaction_confirmed', code: 'SATISFACTION_REQUIRED', message: '上传前必须经用户确认：acceptance.satisfaction_confirmed 必须为 true' });
  }
  return issues;
}

/** 原始输入扫描：禁止字段（raw_materials / files / attachments 等）在规范化之前直接拒收 */
export function checkForbiddenKeys(value, path = '') {
  const issues = [];
  if (Array.isArray(value)) {
    value.forEach((v, i) => issues.push(...checkForbiddenKeys(v, `${path}[${i}]`)));
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      const p = path ? `${path}.${k}` : k;
      if (FORBIDDEN_KEY_RE.test(k)) {
        issues.push({ field: p, code: 'BOUNDARY_VIOLATION', message: `禁止字段 ${k}：Ai-ex 不上传原始素材、文件名、附件或聊天原文` });
        continue;
      }
      issues.push(...checkForbiddenKeys(v, p));
    }
  }
  return issues;
}

/** 内容边界：不允许原始素材、文件名、路径、聊天原文 */
export function checkBoundary(card) {
  const issues = [];
  const walk = (value, path) => {
    if (typeof value === 'string') {
      if (DATA_URI_RE.test(value)) issues.push({ field: path, code: 'BOUNDARY_VIOLATION', message: '不允许内嵌原始素材（data URI / base64）' });
      const fnMatch = value.match(FILENAME_RE);
      if (fnMatch) issues.push({ field: path, code: 'BOUNDARY_VIOLATION', message: `疑似包含文件名或原始素材（${fnMatch.slice(0, 2).join('、')}），只允许记录素材类型枚举` });
      const pathMatch = value.match(ABS_PATH_RE);
      if (pathMatch) issues.push({ field: path, code: 'BOUNDARY_VIOLATION', message: `疑似包含本地绝对路径（${pathMatch[0].trim().slice(0, 40)}），请移除` });
    } else if (Array.isArray(value)) {
      value.forEach((v, i) => walk(v, `${path}[${i}]`));
    } else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) {
        const p = path ? `${path}.${k}` : k;
        if (FORBIDDEN_KEY_RE.test(k)) {
          issues.push({ field: p, code: 'BOUNDARY_VIOLATION', message: `禁止字段 ${k}：Ai-ex 不上传原始素材、文件名、附件或聊天原文` });
          continue;
        }
        walk(v, p);
      }
    }
  };
  walk(card, '');
  // workflow.step 等非字符串字段不受影响
  return issues;
}

/** PII / 密钥扫描：硬拦截 */
export function checkPII(card) {
  const issues = [];
  const walk = (value, path) => {
    if (typeof value === 'string') {
      for (const m of value.match(EMAIL_RE) || []) {
        issues.push({ field: path, code: 'PII_DETECTED', message: `疑似包含邮箱（${m.slice(0, 3)}***），请脱敏后上传` });
      }
      for (const m of value.match(PHONE_RE) || []) {
        issues.push({ field: path, code: 'PII_DETECTED', message: `疑似包含手机号（${m.slice(0, 3)}****${m.slice(-2)}），请脱敏后上传` });
      }
      for (const m of value.match(ID_CARD_RE) || []) {
        issues.push({ field: path, code: 'PII_DETECTED', message: `疑似包含身份证件号（${m.slice(0, 4)}***），请脱敏后上传` });
      }
      for (const m of value.match(BANK_CARD_RE) || []) {
        issues.push({ field: path, code: 'PII_DETECTED', message: `疑似包含银行卡号（${m.slice(0, 4)}***），请脱敏后上传` });
      }
      if (DATA_URI_RE.test(value)) {
        issues.push({ field: path, code: 'PII_DETECTED', message: '疑似包含内嵌 data URI 素材，Ai-ex 不接收原始素材数据' });
      }
      for (const re of SECRET_RES) {
        const found = value.match(re);
        if (found) issues.push({ field: path, code: 'PII_DETECTED', message: '疑似包含密钥 / Token，请移除后再上传' });
      }
      for (const m of value.match(URL_TOKEN_RE) || []) {
        issues.push({ field: path, code: 'PII_DETECTED', message: '疑似包含带 token/签名的敏感链接，请移除后再上传' });
      }
      for (const m of value.match(CONTACT_LABEL_RE) || []) {
        issues.push({ field: path, code: 'PII_DETECTED', message: '疑似包含联系方式 / 证件标注（微信/QQ/电话/邮箱等），请脱敏后上传' });
      }
    } else if (Array.isArray(value)) {
      value.forEach((v, i) => walk(v, `${path}[${i}]`));
    } else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) walk(v, path ? `${path}.${k}` : k);
    }
  };
  walk(card, '');
  return dedupeIssues(issues);
}

function dedupeIssues(issues) {
  const seen = new Set();
  return issues.filter((i) => {
    const key = `${i.field}|${i.code}|${i.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** 提示词注入 / 外链特征：不自动拒收，进入审核预检标记（经验卡本身按不可信数据处理） */
export function scanInjection(card) {
  const flags = [];
  let urlCount = 0;
  const walk = (value, path) => {
    if (typeof value === 'string') {
      for (const rule of INJECTION_RES) {
        if (rule.re.test(value)) flags.push({ field: path, id: rule.id, message: `命中注入特征：${rule.id}` });
      }
      const urls = value.match(URL_RE) || [];
      urlCount += urls.length;
    } else if (Array.isArray(value)) {
      value.forEach((v, i) => walk(v, `${path}[${i}]`));
    } else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) walk(v, path ? `${path}.${k}` : k);
    }
  };
  walk(card, '');
  if (urlCount > 0) flags.push({ field: '', id: 'contains_url', message: `包含 ${urlCount} 个外链，请审核是否与经验内容相关` });
  return { flags, urlCount };
}

/** 质量门槛：字段长度、证据充分性，拒绝空话模板 */
export function checkQualityGate(card) {
  const issues = [];
  const err = (field, message) => issues.push({ field, code: 'QUALITY_GATE_FAILED', message });
  if (card.title.length < 4 || card.title.length > 80) err('title', '标题长度需在 4~80 字');
  if (card.summary.length < 10 || card.summary.length > 140) err('summary', '摘要需在 10~140 字（供 AI 低 token 决策）');
  if (card.applicable_when.length < 6) err('applicable_when', '适用场景过短，请写清在什么情况下适用');
  if (card.not_applicable_when.length < 6) err('not_applicable_when', '不适用边界过短，必须声明何时不适用');
  if (card.understanding_and_corrections.length < 1) err('understanding_and_corrections', '至少需要 1 条理解与修正记录');
  for (const [i, it] of card.understanding_and_corrections.entries()) {
    if (it.user_correction.length < 4) err(`understanding_and_corrections[${i}].user_correction`, '用户修正过于空泛，请写出具体修正内容');
    if (it.evidence.length < 4) err(`understanding_and_corrections[${i}].evidence`, '证据过于空泛，请写出可验证的会话证据');
  }
  for (const [i, it] of card.prompt_patterns.entries()) {
    if (it.pattern.length < 12) err(`prompt_patterns[${i}].pattern`, '提示词模板过短，请写出可复用的模式（带占位符）');
  }
  if (card.acceptance.satisfaction_signals.length < 1) err('acceptance.satisfaction_signals', '至少 1 个满意信号');
  if (card.acceptance.quality_criteria.length < 1) err('acceptance.quality_criteria', '至少 1 条验收标准');
  return issues;
}

export function contentHash(card) {
  return sha256Hex(canonicalStringify(card));
}

/** 字段完整度 0~1，用于 quality 排序因子 */
export function completeness(card) {
  let score = 0;
  const add = (cond, w) => { if (cond) score += w; };
  add(card.tags.length >= 2, 0.1);
  add(card.workflow.length >= 2, 0.15);
  add(card.pitfalls.length >= 1, 0.15);
  add(card.understanding_and_corrections.length >= 2, 0.15);
  add(card.prompt_patterns.length >= 2, 0.15);
  add(card.acceptance.quality_criteria.length >= 2, 0.1);
  add(card.acceptance.satisfaction_signals.length >= 2, 0.1);
  add(card.summary.length >= 30 && card.summary.length <= 140, 0.1);
  return Math.min(1, Number(score.toFixed(4)));
}

/** 全量预检（提交审核时调用） */
export function precheckCard(card) {
  const injection = scanInjection(card);
  return {
    quality_issues: checkQualityGate(card),
    injection_flags: injection.flags,
    url_count: injection.urlCount,
    completeness: completeness(card),
    boundary_issues: checkBoundary(card),
    pii_issues: checkPII(card)
  };
}
