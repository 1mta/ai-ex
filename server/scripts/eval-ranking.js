// 排序评测（M1 退出标准）：用种子经验 + 人工标注相关性集合计算 NDCG@5，检查「有用经验优先」。
// 用法：node server/scripts/eval-ranking.js
import { openDb } from '../src/db.js';
import { seedDatabase } from '../src/seed.js';
import { searchExperiences } from '../src/search.js';

const db = await openDb(':memory:');
const seed = seedDatabase(db);

// 种子发布顺序对应：0 品牌短视频、1 企业官网、2 小红书文案、3 播客精剪
const [idVideo, idWeb, idCopy, idPodcast] = seed.experience_ids;

// 人工标注：query -> { 经验 ID: 相关性等级 0~3 }（3=高度相关，2=相关，1=弱相关，0=不相关）
const LABELED = [
  {
    name: '官网首屏模糊需求',
    params: { q: '官网 大气 首屏', material_types: 'text,image' },
    grades: { [idWeb]: 3, [idVideo]: 1, [idCopy]: 0, [idPodcast]: 0 }
  },
  {
    name: '品牌短视频 15 秒',
    params: { q: '品牌短视频 15 秒竖版 分镜', material_types: 'video,image,text' },
    grades: { [idVideo]: 3, [idWeb]: 1, [idCopy]: 1, [idPodcast]: 0 }
  },
  {
    name: '小红书种草文案',
    params: { q: '小红书 种草 文案 卖点', material_types: 'text,image' },
    grades: { [idCopy]: 3, [idWeb]: 1, [idVideo]: 0, [idPodcast]: 0 }
  },
  {
    name: '播客录音精剪',
    params: { q: '播客 录音 精剪 shownotes', material_types: 'audio,text' },
    grades: { [idPodcast]: 3, [idVideo]: 0, [idWeb]: 0, [idCopy]: 0 }
  },
  {
    name: '无查询词：按有用经验优先（空查询）',
    params: {},
    grades: { [idWeb]: 3, [idVideo]: 3, [idPodcast]: 2, [idCopy]: 2 }
  }
];

function dcg(gains) {
  return gains.reduce((sum, rel, i) => sum + (2 ** rel - 1) / Math.log2(i + 2), 0);
}

function ndcgAt(gradesInRankOrder, idealGrades, k = 5) {
  const actual = dcg(gradesInRankOrder.slice(0, k));
  const ideal = dcg([...idealGrades].sort((a, b) => b - a).slice(0, k));
  return ideal > 0 ? actual / ideal : 1;
}

const rows = [];
let sum = 0;
for (const item of LABELED) {
  const res = searchExperiences(db, { ...item.params, limit: 5 });
  const returnedGrades = res.items.map((it) => item.grades[it.id] ?? 0);
  const ideal = Object.values(item.grades);
  const score = ndcgAt(returnedGrades, ideal, 5);
  sum += score;
  rows.push({
    query: item.name,
    ndcg5: Number(score.toFixed(4)),
    top5: res.items.map((it, i) => ({ rank: i + 1, id: it.id, rel: returnedGrades[i], title: it.title }))
  });
}

const avg = sum / LABELED.length;
const summary = {
  queries: LABELED.length,
  ndcg5_avg: Number(avg.toFixed(4)),
  threshold: 0.85,
  pass: avg >= 0.85,
  details: rows
};
console.log(JSON.stringify(summary, null, 2));
db.close();
if (!summary.pass) process.exitCode = 1;
