// 「有用经验优先」排序 v2：rank_score = relevance × quality × trust × freshness
// v2 在 quality 上叠加反馈驱动降权（低有效率 / 近期连续无效），保持可解释 factors。
import { clamp, round } from './util.js';
import { completeness } from './schema.js';

export const RANKING_VERSION = '2';

// 贝叶斯平滑参数：避免 1 次有效 = 100%
export const PRIOR_MEAN = 0.65;
export const PRIOR_STRENGTH = 5;

// 低质预警策略：只降权并触发复核，不直接下架（下架由熔断阈值或人工决定）
export const LOW_QUALITY_POLICY = {
  min_reuses: 3,
  max_helpful_rate: 0.4,
  failed_streak: 3
};

export function computeStats({ reuses = 0, worked = 0, adapted = 0, failed = 0 }) {
  const helpfulRate = reuses > 0 ? (worked + adapted) / reuses : 0;
  // 正向反馈：worked 记 1，adapted 记 0.5（经适配后有效，信号略弱）
  const positive = worked + 0.5 * adapted;
  const usefulScore = reuses > 0 ? (positive + PRIOR_MEAN * PRIOR_STRENGTH) / (reuses + PRIOR_STRENGTH) : PRIOR_MEAN;
  return {
    reuses,
    worked,
    adapted,
    failed,
    helpful_rate: round(helpfulRate, 4),
    useful_score: round(usefulScore, 4)
  };
}

export function freshnessScore(publishedAt, now = Date.now()) {
  const t = Date.parse(publishedAt);
  if (!Number.isFinite(t)) return 0.8;
  const ageDays = Math.max(0, (now - t) / 86_400_000);
  // 长期高有效的经验衰减更慢（此处用基础指数衰减，下限 0.5）
  return round(0.5 + 0.5 * Math.exp(-ageDays / 180), 4);
}

/** 近期反馈（按时间倒序的 outcome 数组）中从最新往前连续 failed 的次数 */
export function recentFailedStreak(outcomes = []) {
  let streak = 0;
  for (const o of outcomes) {
    if (o === 'failed') streak += 1;
    else break;
  }
  return streak;
}

/** 反馈驱动降权：低有效率按比例降权，近期连续无效额外加重 */
export function feedbackPenalty({ stats, recentFailedStreak = 0 } = {}) {
  if (!stats || !stats.reuses) return { penalty: 0, multiplier: 1, reasons: [] };
  const reasons = [];
  let penalty = 0;
  if (stats.reuses >= LOW_QUALITY_POLICY.min_reuses && stats.helpful_rate < LOW_QUALITY_POLICY.max_helpful_rate) {
    // 有效率 0.4 → 0；有效率 0 → 0.35
    penalty += 0.35 * (1 - stats.helpful_rate / LOW_QUALITY_POLICY.max_helpful_rate);
    reasons.push(`低有效率 ${Math.round(stats.helpful_rate * 100)}%`);
  }
  if (recentFailedStreak >= 2) {
    penalty += Math.min(0.25, 0.08 * (recentFailedStreak - 1));
    reasons.push(`近期连续无效 ×${recentFailedStreak}`);
  }
  penalty = round(clamp(penalty, 0, 0.6), 4);
  return { penalty, multiplier: round(1 - penalty, 4), reasons };
}

/** 低质预警（触发人工复核，不直接下架） */
export function shouldReviewLowQuality(stats, failedStreak = 0) {
  if (!stats || stats.reuses < LOW_QUALITY_POLICY.min_reuses) return false;
  if (stats.helpful_rate < LOW_QUALITY_POLICY.max_helpful_rate) return true;
  if (failedStreak >= LOW_QUALITY_POLICY.failed_streak) return true;
  return false;
}

export function computeRank({ relevance, card, stats, publishedAt, authorTrust = 0, openReports = 0, recentFailedStreak = 0 }) {
  const useful = stats.useful_score;
  const complete = completeness(card);
  const fb = feedbackPenalty({ stats, recentFailedStreak });
  const quality = clamp((0.75 * useful + 0.25 * complete) * fb.multiplier, 0.01, 1);
  const trust = clamp(1 + authorTrust - 0.25 * Math.min(openReports, 2), 0.2, 1.15);
  const freshness = freshnessScore(publishedAt);
  const score = relevance * quality * trust * freshness;
  return {
    score: round(score, 6),
    feedbackReasons: fb.reasons,
    factors: {
      relevance: round(relevance, 4),
      quality: round(quality, 4),
      useful_score: useful,
      completeness: complete,
      feedback_penalty: fb.penalty,
      feedback_multiplier: fb.multiplier,
      low_quality: fb.penalty > 0,
      trust: round(trust, 4),
      freshness
    }
  };
}

/** 反馈熔断：连续无效/低有效率达到阈值 → 自动隔离复核 */
export function shouldQuarantine(stats) {
  if (stats.reuses < 5) return false;
  const rate = stats.reuses > 0 ? (stats.worked + stats.adapted) / stats.reuses : 0;
  if (stats.reuses >= 10 && rate < 0.25) return true;
  if (stats.failed >= 6 && rate < 0.3) return true;
  return false;
}
