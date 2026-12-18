// 种子数据：演示账号 + 4 条已发布经验（来自 M0 原型）+ 1 条待审经验 + 1 条示例举报
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, defaultDbPath } from './db.js';
import { createUser, issueToken, scopesForRole, audit } from './auth.js';
import { createDraft, submitExperience, createRevision } from './experiences.js';
import { contentHash, normalizeCard } from './schema.js';
import { computeStats } from './ranking.js';
import { cardEmbeddingText, embed, EMBEDDING_MODEL_VERSION } from './embedding.js';
import { newId, nowIso } from './util.js';

const DEMO_PASSWORD = process.env.AIEX_DEMO_PASSWORD || 'aiex-demo-123';
const ADMIN_PASSWORD = process.env.AIEX_ADMIN_PASSWORD || 'aiex-admin-123';
const TRUSTED_PASSWORD = process.env.AIEX_TRUSTED_PASSWORD || 'aiex-trusted-123';

function daysAgo(days) {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

const SEED_CARDS = [
  {
    title: '品牌短视频：从零散素材到 15 秒成片',
    summary: '先复述素材线索再给 3 个方向选项；把 15 秒竖版、前 3 秒钩子写进提示词；避免一开始就写完整脚本。',
    language: 'zh-CN',
    domain: 'video-production',
    task_type: 'create',
    output_type: 'video',
    tags: ['短视频', '品牌', '分镜', '剪辑'],
    license: 'CC-BY-4.0',
    visibility: 'public',
    applicable_when: '用户上传一批产品 / 活动原始素材，想产出 30~60 秒品牌短视频，但说不清风格与叙事结构。',
    not_applicable_when: '用户已有完整分镜或剪辑脚本；或目标为 3 分钟以上长视频叙事。',
    material_types: ['video', 'image', 'text'],
    understanding_and_corrections: [
      {
        stage: '首轮',
        ai_understanding: '把「高级一点」理解为多加转场与特效',
        user_correction: '用户否掉了花哨转场：「别加特效，我要干净的」',
        revised_understanding: '要克制、留白、低饱和的质感，而不是更多特效',
        evidence: '用户接受极简字幕版，不再修改'
      },
      {
        stage: '方向选择',
        ai_understanding: '准备写 60 秒横版完整脚本',
        user_correction: '用户说「随便剪一下，发抖音的」',
        revised_understanding: '其实想要 15 秒竖版社媒预告，前 3 秒必须抓注意力',
        evidence: '最终满意版为 15 秒竖版，仅保留 5 个镜头'
      }
    ],
    prompt_patterns: [
      {
        stage: '定方向',
        pattern: '基于这些素材，先不要写脚本。先用 5 句话告诉我你看到的画面线索，再给 3 个截然不同的叙事方向（各一句话），标注哪个最接近「{风格词}」，等我选。',
        why: '先对齐理解再产出，避免直接生成导致返工'
      },
      {
        stage: '定结构',
        pattern: '按方向 {方向}，输出 15 秒竖版分镜表（镜号 / 时长 / 画面 / 字幕 / 音乐情绪），总时长不超过 15 秒，前 3 秒必须出现产品核心镜头。',
        why: '把画幅、时长、平台写死，减少一轮修改'
      }
    ],
    workflow: [
      { step: 1, goal: '对齐素材与方向', action: '先复述线索，再给方向选项', checkpoint: '用户选定一个方向' },
      { step: 2, goal: '产出可执行分镜', action: '按固定表格输出分镜', checkpoint: '时长 / 画幅 / 字幕约束齐全' },
      { step: 3, goal: '出片与微调', action: '按分镜生成并核对前 3 秒钩子', checkpoint: '用户明确表示满意' }
    ],
    pitfalls: [
      { mistake: '一开始就让 AI 直接写完整脚本', symptom: '风格偏离，反复重写 4~6 轮', fix: '先让 AI 复述素材线索并给出方向选项' },
      { mistake: '没有限定竖版 15 秒', symptom: '产出横版长脚本，无法直接投放', fix: '在提示词里写死画幅、时长、平台' }
    ],
    acceptance: {
      user_satisfied: true,
      satisfaction_confirmed: true,
      satisfaction_signals: ['用户说「就是这个感觉」', '不再修改分镜', '直接进入生成 / 剪辑'],
      final_outcome: '15 秒竖版品牌短片分镜 + 成片，核心产品镜头在前 3 秒出现',
      quality_criteria: ['前 3 秒有视觉钩子', '每镜字幕不超过 2 行', '整体色调统一']
    },
    provenance: { source_tool: 'claude-code', author_display: '匿名创作者', redaction: '已移除品牌名、人名、文件名；未包含原始素材与聊天原文' }
  },
  {
    title: '企业官网：把「大气一点」变成可验收的首屏',
    summary: '先追问 3 个隐藏约束（品牌色 / 目标客户 / 必须栏目）再动手；先出首屏与信息结构，确认后再写页面。',
    language: 'zh-CN',
    domain: 'software-web',
    task_type: 'create',
    output_type: 'webpage',
    tags: ['官网', '首屏', '设计还原', '验收'],
    license: 'CC-BY-4.0',
    visibility: 'public',
    applicable_when: '用户提供公司介绍、产品资料与少量品牌图，想快速做出一个能对外展示的官网或落地页，但只给了「大气、高级」这类模糊形容。',
    not_applicable_when: '已有完整设计稿或 UI 规范需要 1:1 还原；或需要复杂后台与登录体系。',
    material_types: ['text', 'image', 'document'],
    understanding_and_corrections: [
      {
        stage: '需求澄清',
        ai_understanding: '准备直接开始写首页代码',
        user_correction: '用户补充「给制造业客户看的，要稳，不要花哨动画」',
        revised_understanding: '目标客户是 B 端制造业；可信、克制优先，动效只做轻微反馈',
        evidence: '用户选择了深蓝 + 暖灰的克制方案并一次通过首屏'
      },
      {
        stage: '首屏方案',
        ai_understanding: '首屏堆叠轮播大图与 6 个卖点卡片',
        user_correction: '用户说「太满了，我只要一张主图和一句能记住的话」',
        revised_understanding: '首屏只保留大标题 + 一句价值主张 + 一个主 CTA + 一张主图',
        evidence: '最终满意版首屏无轮播，线索转化按钮点击率更高'
      }
    ],
    prompt_patterns: [
      {
        stage: '澄清约束',
        pattern: '在写代码前，先列出 3 个你还不确定的约束（品牌色、目标客户、必须出现的栏目），每个给出 2~3 个选项让用户选；不要直接开始生成页面。',
        why: '把隐含偏好显性化，避免「大气」被误解为堆特效'
      },
      {
        stage: '首屏先行',
        pattern: '按已确认的约束，先只输出 {栏目数} 个栏目的一句话信息结构和首屏文案（主标题 ≤12 字，副标题 ≤30 字），并说明排版理由；等我确认后再写代码。',
        why: '先验证方向再投入实现，返工更少'
      }
    ],
    workflow: [
      { step: 1, goal: '问清约束', action: '列出品牌色 / 客户 / 栏目三个选项让用户选', checkpoint: '用户完成选择' },
      { step: 2, goal: '首屏与结构确认', action: '给出信息结构与首屏文案', checkpoint: '用户认可首屏方向' },
      { step: 3, goal: '实现与验收', action: '按约束实现页面并自检清单', checkpoint: '移动端不溢出、CTA 可见、无多余动效' }
    ],
    pitfalls: [
      { mistake: '把「大气」理解成加动画和渐变', symptom: '用户觉得廉价、花哨，整体重做', fix: '先确认目标客户与风格边界，克制优先' },
      { mistake: '一次生成整站所有页面', symptom: '方向错了全部返工', fix: '先首屏 + 信息结构确认，再展开内页' }
    ],
    acceptance: {
      user_satisfied: true,
      satisfaction_confirmed: true,
      satisfaction_signals: ['用户说「可以，就按这个做」', '首屏不再重排', '直接进入部署'],
      final_outcome: '一个信息层级清晰、移动端可用的官网首页，首屏在 3 秒内传达清楚「你是谁、为谁服务、下一步做什么」',
      quality_criteria: ['首屏只有一个主 CTA', '栏目不超过 5 个', '无自动轮播与多余动效']
    },
    provenance: { source_tool: 'trae', author_display: '匿名创作者', redaction: '已移除公司名与联系人；未包含原始素材与聊天原文' }
  },
  {
    title: '小红书种草文案：先对齐卖点再写，不堆形容词',
    summary: '先让 AI 从产品资料里提炼 3 个可感知卖点并让用户删掉不想要的；再按「场景痛点 → 体验 → 理由」写 3 版标题。',
    language: 'zh-CN',
    domain: 'writing-marketing',
    task_type: 'create',
    output_type: 'copy',
    tags: ['小红书', '种草', '卖点', '标题'],
    license: 'CC-BY-4.0',
    visibility: 'public',
    applicable_when: '用户提供产品资料或几张产品图，只说「写个小红书文案」，没有给卖点、人群和语气。',
    not_applicable_when: '用户已有明确投放人群与脚本要求，只需要润色；或医疗、金融等强监管品类。',
    material_types: ['text', 'image'],
    understanding_and_corrections: [
      {
        stage: '首版文案',
        ai_understanding: '写成产品说明书口吻，堆了 8 个卖点',
        user_correction: '用户删掉一半，说「像人说话，别像广告」',
        revised_understanding: '口语化、第一人称体验、只讲 2~3 个能被感知的细节',
        evidence: '用户选用了第二版「通勤包」场景开头'
      }
    ],
    prompt_patterns: [
      {
        stage: '定卖点',
        pattern: '读取产品资料后，列出这款产品最容易被 {目标人群} 感知的 3 个卖点（每个配一个生活场景），不要用空泛形容词；等我勾选后再写正文。',
        why: '先收敛卖点，避免堆砌形容词'
      },
      {
        stage: '写标题与正文',
        pattern: '按勾选的卖点写 3 版标题（≤20 字，不用感叹号）+ 1 版正文：场景痛点开头 → 真实体验 → 2 个具体理由 → 自然收尾，不要「家人们谁懂啊」这类套话。',
        why: '用结构替代套话，提升可信度'
      }
    ],
    workflow: [
      { step: 1, goal: '收敛卖点', action: '列 3 个可感知卖点 + 场景', checkpoint: '用户勾选 2~3 个' },
      { step: 2, goal: '写标题与正文', action: '3 版标题 + 1 版正文', checkpoint: '用户选中一版并小改' }
    ],
    pitfalls: [
      { mistake: '一上来写完整长文', symptom: '空泛、像广告，用户全文重写', fix: '先收敛卖点与场景再写' },
      { mistake: '使用网络热梗和夸张感叹', symptom: '品牌调性不符被否', fix: '提示词中明确禁用套话并限制字数' }
    ],
    acceptance: {
      user_satisfied: true,
      satisfaction_confirmed: true,
      satisfaction_signals: ['用户直接复制发布', '只改了个别措辞'],
      final_outcome: '一版口语化、可信、可直接发布的小红书文案与 3 个备选标题',
      quality_criteria: ['标题 ≤20 字且无感叹号', '正文只讲 2~3 个卖点', '至少 1 个具体生活场景']
    },
    provenance: { source_tool: 'claude-code', author_display: '匿名创作者', redaction: '已移除品牌名与人名；未包含原始素材与聊天原文' }
  },
  {
    title: '播客精剪：从 3 小时录音到 20 分钟成片',
    summary: '先按话题分段并标出可删段落，让用户确认取舍；再生成时间线、shownotes 与章节标题，不直接动手硬剪。',
    language: 'zh-CN',
    domain: 'audio-podcast',
    task_type: 'create',
    output_type: 'audio',
    tags: ['播客', '音频', '粗剪', 'shownotes'],
    license: 'CC-BY-4.0',
    visibility: 'public',
    applicable_when: '用户上传一段或多段长录音（访谈、播客、直播回放），想剪成 15~30 分钟的精剪版本并配 shownotes。',
    not_applicable_when: '已经有逐字稿和剪辑决策表；或需要多轨混音、降噪等专业后期处理。',
    material_types: ['audio', 'text'],
    understanding_and_corrections: [
      {
        stage: '粗剪',
        ai_understanding: '按时间顺序从头精剪，保留所有背景解释',
        user_correction: '用户说「开场 3 分钟太拖，先把最好的一段放前面」',
        revised_understanding: '先找高光片段做冷开场，再按话题推进，背景解释压缩到 30 秒内',
        evidence: '用户认可「高光冷开场 + 三段话题」的结构'
      }
    ],
    prompt_patterns: [
      {
        stage: '分段与取舍',
        pattern: '阅读逐字稿，按话题分成不超过 5 段，每段给出起止时间、核心观点、以及建议删除的冗余部分（标注理由）；先不要输出剪辑清单，等我确认取舍。',
        why: '把剪辑决策交还给用户，避免剪掉想保留的内容'
      },
      {
        stage: '成片结构',
        pattern: '按确认后的取舍输出剪辑时间线（保留区间 + 删除区间）、3 个章节标题与 shownotes（200 字内，含 3 个时间戳）。',
        why: '一次产出可执行的剪辑表与发布文案'
      }
    ],
    workflow: [
      { step: 1, goal: '话题分段', action: '按话题分段并标可删区间', checkpoint: '用户确认取舍' },
      { step: 2, goal: '时间线与 shownotes', action: '输出剪辑表与发布文案', checkpoint: '时间戳准确、总时长符合目标' }
    ],
    pitfalls: [
      { mistake: '直接开始逐秒精剪', symptom: '剪掉了用户想保留的段落，重来', fix: '先做话题分段与取舍确认' },
      { mistake: '开场保留寒暄', symptom: '前 3 分钟流失听众', fix: '把高光片段提为冷开场' }
    ],
    acceptance: {
      user_satisfied: true,
      satisfaction_confirmed: true,
      satisfaction_signals: ['用户说「节奏对了」', '直接用 shownotes 发布'],
      final_outcome: '20 分钟左右的精剪成片时间线，附 3 个章节标题与 shownotes',
      quality_criteria: ['前 30 秒出现高光片段', '删除区间均标注理由', 'shownotes 含 3 个时间戳']
    },
    provenance: { source_tool: 'cursor', author_display: '匿名创作者', redaction: '已移除嘉宾姓名与节目名；未包含原始素材与聊天原文' }
  }
];

const PENDING_CARD = {
  title: '活动海报：从一句「热闹一点」到主视觉',
  summary: '先把「热闹」拆成 3 个可选视觉方向并给出配色与版式参考；先定主视觉再扩展延展物料，不直接堆素材。',
  language: 'zh-CN',
  domain: 'visual-design',
  task_type: 'create',
  output_type: 'image',
  tags: ['海报', '主视觉', '版式'],
  license: 'CC-BY-4.0',
  visibility: 'public',
  applicable_when: '用户只给一句「热闹一点」「有氛围」的模糊描述，需要做活动海报或主视觉，但没确定配色、版式与信息层级。',
  not_applicable_when: '已有品牌视觉规范与完整文案；或需要印刷级制版文件。',
  material_types: ['image', 'text'],
  understanding_and_corrections: [
    {
      stage: '首版构图',
      ai_understanding: '把「热闹」理解成把标题、优惠信息、装饰元素全部堆满画面',
      user_correction: '用户说「太挤了，我要一眼看到主题，其他都是配角」',
      revised_understanding: '热闹来自色彩对比与一个视觉焦点，而不是元素数量；主题信息的层级必须唯一',
      evidence: '用户选中了「大标题 + 单一主视觉 + 小面积高饱和色块」的方案并发朋友圈'
    }
  ],
  prompt_patterns: [
    {
      stage: '定方向',
      pattern: '先给 3 个截然不同的海报方向（每个一句话 + 主色 + 版式关键词），不要直接生成图片；标注哪个最贴近「{氛围词}」，等我选。',
      why: '把模糊形容词转成可比较的方向，避免一次做错重来'
    },
    {
      stage: '定主视觉',
      pattern: '按选定的方向输出：主标题（≤8 字）、副信息（≤2 条）、视觉焦点描述、留白区域；先确认信息层级再生成延展物料。',
      why: '先定唯一视觉焦点，防止信息堆叠'
    }
  ],
  workflow: [
    { step: 1, goal: '方向选择', action: '给 3 个方向 + 主色 + 版式', checkpoint: '用户选定一个方向' },
    { step: 2, goal: '主视觉定稿', action: '输出标题 / 副信息 / 焦点 / 留白', checkpoint: '用户确认信息层级' },
    { step: 3, goal: '延展物料', action: '按主视觉扩展其他尺寸', checkpoint: '各尺寸主题一致、无额外元素' }
  ],
  pitfalls: [
    { mistake: '把「热闹」等同于堆元素', symptom: '画面拥挤、主题不突出，用户要求重做', fix: '用色彩对比和单一焦点表达氛围，信息层级保持唯一' }
  ],
  acceptance: {
    user_satisfied: true,
    satisfaction_confirmed: true,
    satisfaction_signals: ['用户说「就这个，发朋友圈了」', '不再调整版式'],
    final_outcome: '一张主题信息层级清晰、主视觉唯一的活动海报，可直接用于社媒发布',
    quality_criteria: ['远看 1 秒能读出主题', '副信息不超过 2 条', '留白区域不少于画面的 1/3']
  },
  provenance: { source_tool: 'trae', author_display: '新贡献者', redaction: '已移除品牌名、门店地址、人名与原始图片文件名' }
};

export function seedDatabase(db) {
  const existing = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
  if (existing > 0) return { skipped: true };

  const { user: admin } = createUser(db, { email: 'admin@ai-ex.local', password: ADMIN_PASSWORD, display_name: '审核员', role: 'admin' });
  const { user: demo } = createUser(db, { email: 'demo@ai-ex.local', password: DEMO_PASSWORD, display_name: '匿名创作者', role: 'user' });
  // 可信贡献者：账号年龄回溯 60 天 + 4 条已发布经验与 59 次反馈样本，默认满足自动发布策略
  const { user: trusted } = createUser(db, { email: 'trusted@ai-ex.local', password: TRUSTED_PASSWORD, display_name: '资深贡献者', role: 'user' });
  db.prepare('UPDATE users SET created_at = ? WHERE id = ?').run(daysAgo(60), trusted.id);
  trusted.created_at = daysAgo(60);

  // 为 4 条种子经验发布不可变版本（v1..v3 示例），写入统计与向量
  const seedAuthor = { user: demo, scopes: scopesForRole(demo.role) };
  const statsSpec = [
    { reuses: 18, worked: 10, adapted: 5, failed: 3, publishedAt: daysAgo(5), versions: 3 },
    { reuses: 22, worked: 17, adapted: 3, failed: 2, publishedAt: daysAgo(3), versions: 2 },
    { reuses: 9, worked: 5, adapted: 2, failed: 2, publishedAt: daysAgo(7), versions: 1 },
    { reuses: 10, worked: 8, adapted: 0, failed: 2, publishedAt: daysAgo(9), versions: 1 }
  ];

  const ids = [];
  SEED_CARDS.forEach((raw, idx) => {
    const { card } = normalizeCard(raw);
    const hash = contentHash(card);
    const stats = statsSpec[idx];
    const expId = newId('exp');
    ids.push(expId);
    const now = nowIso();
    db.prepare('INSERT INTO experiences (id, author_id, slug, status, current_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(expId, trusted.id, `${expId}`, 'published', stats.versions, stats.publishedAt, stats.publishedAt);
    for (let v = 1; v <= stats.versions; v++) {
      const verId = newId('ver');
      const verHash = v === stats.versions ? hash : contentHash({ ...card, title: `${card.title}（历史草稿 v${v}）` });
      const publishedAt = v === stats.versions ? stats.publishedAt : daysAgo(30 + (stats.versions - v) * 10);
      db.prepare(`INSERT INTO experience_versions (id, experience_id, version_no, card, content_hash, schema_version, license, moderation_status, created_at, published_at)
        VALUES (?, ?, ?, ?, ?, 1, ?, 'published', ?, ?)`)
        .run(verId, expId, v, JSON.stringify(card), verHash, card.license, publishedAt, publishedAt);
      if (v === stats.versions) {
        const vec = embed(cardEmbeddingText(card));
        db.prepare(`INSERT INTO embeddings (version_id, experience_id, version_no, kind, model_version, vector, created_at) VALUES (?, ?, ?, 'card', ?, ?, ?)`)
          .run(verId, expId, v, EMBEDDING_MODEL_VERSION, JSON.stringify(vec), publishedAt);
      }
    }
    const s = computeStats(stats);
    db.prepare(`INSERT INTO experience_stats (experience_id, reuses, worked, adapted, failed, helpful_rate, useful_score, rank_score, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(expId, s.reuses, s.worked, s.adapted, s.failed, s.helpful_rate, s.useful_score, s.useful_score, stats.publishedAt);
    audit(db, trusted.id, 'seed.publish', 'experience', expId, { version: stats.versions });
  });

  // 待审示例：新用户（demo）走真实 createDraft + submit 流程 → 进入人工审核队列
  const draft = createDraft(db, seedAuthor, PENDING_CARD);
  submitExperience(db, seedAuthor, draft.id);

  // 示例举报（待审核台处理）：针对待审示例提交，避免影响可信作者状态
  db.prepare('INSERT INTO reports (id, experience_id, version_no, reporter_id, category, detail, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(newId('rep'), draft.id, 1, admin.id, 'low_quality', '示例举报：请审核内容是否仍然适用于当前工具版本', 'open', nowIso());

  return {
    skipped: false,
    admin_email: admin.email,
    admin_password: ADMIN_PASSWORD,
    demo_email: demo.email,
    demo_password: DEMO_PASSWORD,
    trusted_email: trusted.email,
    trusted_password: TRUSTED_PASSWORD,
    experience_ids: ids,
    pending_experience_id: draft.id
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dbPath = defaultDbPath();
  const db = await openDb(dbPath);
  const result = seedDatabase(db);
  console.log(JSON.stringify({ db: dbPath, ...result }, null, 2));
  db.close();
}
