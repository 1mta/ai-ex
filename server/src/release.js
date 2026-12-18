// 发布控制：功能开关、灰度分桶、维护只读模式与发布状态总览
import { sha256Hex, nowIso } from './util.js';
import { ApiError } from './errors.js';

export const RELEASE_CONTROL_VERSION = 'release-v1';

// 内置开关定义：DB 中无记录时使用默认值；public 表示可暴露在 /api/v1/meta
export const FLAG_DEFS = [
  {
    key: 'maintenance_readonly',
    name: '维护只读模式',
    description: '开启后普通用户的写操作返回 503 MAINTENANCE_MODE；管理员仍可操作并关闭开关',
    default_enabled: false,
    default_rollout: 100,
    public: true
  },
  {
    key: 'external_rerank',
    name: '外部重排',
    description: '开启且配置 AIEX_RERANK_BASE_URL 时调用外部重排；关闭则强制使用本地排序',
    default_enabled: true,
    default_rollout: 100,
    public: true
  },
  {
    key: 'auto_publish',
    name: '可信贡献者自动发布',
    description: '开启后达标作者提交/修订可自动发布并抽检；关闭则全部转人工审核',
    default_enabled: true,
    default_rollout: 100,
    public: true
  }
];

function flagRow(db, key) {
  try {
    return db.prepare('SELECT * FROM feature_flags WHERE key = ?').get(key) || null;
  } catch {
    return null;
  }
}

/** 读取开关当前状态（默认定义 + DB 覆盖） */
export function getFlag(db, key) {
  const def = FLAG_DEFS.find((d) => d.key === key);
  if (!def) return null;
  const row = flagRow(db, key);
  return {
    key: def.key,
    name: def.name,
    description: def.description,
    public: def.public,
    default_enabled: def.default_enabled,
    default_rollout_percent: def.default_rollout,
    enabled: row ? Boolean(row.enabled) : def.default_enabled,
    rollout_percent: row ? Number(row.rollout_percent) : def.default_rollout,
    note: row?.note || null,
    updated_by: row?.updated_by || null,
    updated_at: row?.updated_at || null
  };
}

export function listFlags(db) {
  return FLAG_DEFS.map((d) => getFlag(db, d.key));
}

/** 确定性灰度分桶：同一开关 + 同一用户永远落在同一桶（0~99） */
export function rolloutBucket(flagKey, userId) {
  const hex = sha256Hex(`${flagKey}:${userId || 'anonymous'}`).slice(0, 8);
  return Number.parseInt(hex, 16) % 100;
}

/** 判定某用户视角下开关是否生效（匿名用户仅在 100% 灰度时生效） */
export function isFlagEnabled(db, flagKey, userId = null) {
  const flag = getFlag(db, flagKey);
  if (!flag || !flag.enabled) return false;
  if (flag.rollout_percent >= 100) return true;
  if (!userId) return false;
  return rolloutBucket(flagKey, userId) < flag.rollout_percent;
}

/** 更新开关：enabled / rollout_percent / note，返回最新状态与是否发生变化 */
export function setFlag(db, key, patch = {}, actorId = null) {
  const current = getFlag(db, key);
  if (!current) throw new ApiError(404, 'NOT_FOUND', `未知功能开关：${key}`);
  const b = patch && typeof patch === 'object' ? patch : {};
  if (b.enabled === undefined && b.rollout_percent === undefined && b.note === undefined) {
    throw new ApiError(422, 'VALIDATION_ERROR', '请提供 enabled、rollout_percent 或 note');
  }
  let enabled = current.enabled;
  if (b.enabled !== undefined) {
    if (typeof b.enabled !== 'boolean') throw new ApiError(422, 'VALIDATION_ERROR', 'enabled 必须是布尔值');
    enabled = b.enabled;
  }
  let rollout = current.rollout_percent;
  if (b.rollout_percent !== undefined) {
    const n = Number(b.rollout_percent);
    if (!Number.isInteger(n) || n < 0 || n > 100) {
      throw new ApiError(422, 'VALIDATION_ERROR', 'rollout_percent 必须是 0~100 的整数');
    }
    rollout = n;
  }
  const note = b.note !== undefined ? String(b.note || '').trim().slice(0, 200) : current.note;
  const now = nowIso();
  db.prepare(`INSERT INTO feature_flags (key, enabled, rollout_percent, note, updated_by, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET enabled = excluded.enabled, rollout_percent = excluded.rollout_percent,
      note = excluded.note, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
    .run(key, enabled ? 1 : 0, rollout, note, actorId, now);
  return {
    ...getFlag(db, key),
    changed: enabled !== current.enabled || rollout !== current.rollout_percent
  };
}

/** 公开开关状态（/api/v1/meta 使用，仅包含 public 开关的布尔结果） */
export function publicReleaseFlags(db, userId = null) {
  const out = {};
  for (const def of FLAG_DEFS) {
    if (def.public) out[def.key] = isFlagEnabled(db, def.key, userId);
  }
  return out;
}
