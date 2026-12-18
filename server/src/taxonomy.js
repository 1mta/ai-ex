// 受控词表与分类维度：静态基线 + 数据库覆盖（审核员可维护同义词与领域名称/同义词）
import { nowIso } from './util.js';

export const MATERIAL_TYPES = ['audio', 'video', 'image', 'text', 'document', 'other'];

export const MATERIAL_LABELS = {
  audio: '音频',
  video: '视频',
  image: '图片',
  text: '文字',
  document: '文档',
  other: '其他'
};

export const DOMAINS = [
  { id: 'video-production', name: '视觉创作 / 短视频', synonyms: ['短视频', '视频', '剪辑', '分镜', '品牌短片'] },
  { id: 'software-web', name: '软件 / 前端开发', synonyms: ['官网', '网页', '前端', '网站', '代码', '落地页'] },
  { id: 'writing-marketing', name: '写作 / 营销文案', synonyms: ['文案', '小红书', '种草', '营销', '标题'] },
  { id: 'audio-podcast', name: '音频 / 播客制作', synonyms: ['播客', '音频', '录音', 'shownotes'] },
  { id: 'visual-design', name: '视觉创作 / 平面设计', synonyms: ['海报', '主视觉', '平面', '设计'] },
  { id: 'data-analysis', name: '数据 / 分析报表', synonyms: ['数据', '报表', '分析', '表格'] },
  { id: 'general', name: '通用 / 其他', synonyms: [] }
];

export const TASK_TYPES = ['create', 'improve', 'analyze', 'automate', 'fix', 'learn'];

export const OUTPUT_TYPES = ['video', 'image', 'copy', 'code', 'webpage', 'document', 'data', 'plan', 'audio', 'other'];

export const SOURCE_TOOLS = ['claude-code', 'trae', 'cursor', 'codex', 'chatgpt', 'generic'];

export const LANGUAGES = ['zh-CN', 'en', 'ja', 'other'];

export const LICENSES = ['CC-BY-4.0', 'CC-BY-NC-4.0', 'CC0-1.0'];

export const FEEDBACK_OUTCOMES = ['worked', 'adapted', 'failed'];

export const REPORT_CATEGORIES = ['spam', 'privacy', 'plagiarism', 'harmful', 'low_quality', 'other'];

export const STATUS_LABELS = {
  draft: '草稿',
  pending_review: '待审核',
  needs_changes: '待修改',
  rejected: '已驳回',
  published: '已发布',
  deprecated: '已过时',
  quarantined: '已隔离'
};

export const TERM_SYNONYMS = {
  '短视频': '视频 剪辑 分镜',
  '品牌短片': '视频 分镜',
  '官网': '网页 网站 前端 落地页',
  '网页': '官网 前端',
  '小红书': '文案 种草',
  '种草': '文案 小红书',
  '文案': '写作 营销 标题',
  '播客': '音频 录音',
  '剪辑': '视频 音频'
};

function safeJsonArray(raw) {
  try {
    const v = JSON.parse(raw || 'null');
    return Array.isArray(v) ? v.map((s) => String(s).trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export function loadDomainOverrides(db) {
  const map = new Map();
  if (!db) return map;
  try {
    for (const r of db.prepare('SELECT * FROM taxonomy_domains').all()) {
      map.set(r.id, { name: r.name || null, synonyms: safeJsonArray(r.synonyms), updated_by: r.updated_by, updated_at: r.updated_at });
    }
  } catch { /* 旧库无覆盖表时回退静态词表 */ }
  return map;
}

export function allDomains(db) {
  const overrides = loadDomainOverrides(db);
  return DOMAINS.map((d) => {
    const ov = overrides.get(d.id);
    if (!ov) return { id: d.id, name: d.name, synonyms: [...d.synonyms] };
    return { id: d.id, name: ov.name || d.name, synonyms: ov.synonyms.length ? ov.synonyms : [...d.synonyms] };
  });
}

export function domainById(id, db) {
  return allDomains(db).find((d) => d.id === id) || null;
}

export function loadSynonymOverrides(db) {
  const map = new Map();
  if (!db) return map;
  try {
    for (const r of db.prepare('SELECT * FROM taxonomy_synonyms ORDER BY term ASC').all()) {
      map.set(r.term, { synonyms: safeJsonArray(r.synonyms), updated_by: r.updated_by, updated_at: r.updated_at });
    }
  } catch { /* 旧库无覆盖表时回退静态词表 */ }
  return map;
}

export function allTermSynonyms(db) {
  const merged = { ...TERM_SYNONYMS };
  for (const [term, ov] of loadSynonymOverrides(db)) {
    if (ov.synonyms.length) merged[term] = ov.synonyms.join(' ');
  }
  return merged;
}

export function normalizeSynonyms(value) {
  const raw = Array.isArray(value)
    ? value
    : String(value || '').split(/[,，\s]+/);
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const s = String(item || '').trim();
    if (!s || s.length > 20) continue;
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= 10) break;
  }
  return out;
}

export function setSynonymOverride(db, term, synonyms, userId) {
  const cleanTerm = String(term || '').trim();
  const list = normalizeSynonyms(synonyms);
  db.prepare(`INSERT INTO taxonomy_synonyms (term, synonyms, updated_by, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(term) DO UPDATE SET synonyms = excluded.synonyms, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
    .run(cleanTerm, JSON.stringify(list), userId || null, nowIso());
  return { term: cleanTerm, synonyms: list };
}

export function deleteSynonymOverride(db, term) {
  const res = db.prepare('DELETE FROM taxonomy_synonyms WHERE term = ?').run(String(term || '').trim());
  return res.changes > 0;
}

export function setDomainOverride(db, id, { name, synonyms }, userId) {
  const base = DOMAINS.find((d) => d.id === id);
  if (!base) return null;
  const cleanName = name ? String(name).trim().slice(0, 40) : null;
  const list = normalizeSynonyms(synonyms);
  db.prepare(`INSERT INTO taxonomy_domains (id, name, synonyms, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, synonyms = excluded.synonyms, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
    .run(id, cleanName, JSON.stringify(list), userId || null, nowIso());
  return domainById(id, db);
}

export function taxonomyPayload(db) {
  return {
    domains: allDomains(db),
    term_synonyms: allTermSynonyms(db),
    material_types: MATERIAL_TYPES.map((id) => ({ id, label: MATERIAL_LABELS[id] })),
    task_types: TASK_TYPES,
    output_types: OUTPUT_TYPES,
    source_tools: SOURCE_TOOLS,
    languages: LANGUAGES,
    licenses: LICENSES,
    feedback_outcomes: FEEDBACK_OUTCOMES,
    report_categories: REPORT_CATEGORIES,
    status_labels: STATUS_LABELS
  };
}

export function expandQuery(text, synonyms = TERM_SYNONYMS) {
  if (!text) return '';
  const extras = [];
  for (const [k, v] of Object.entries(synonyms || {})) {
    if (text.includes(k)) extras.push(v);
  }
  return extras.length ? `${text} ${extras.join(' ')}` : text;
}
