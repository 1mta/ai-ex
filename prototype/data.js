/* Ai-ex M0 原型模拟数据（不连接后端） */

const MATERIAL_TYPES = {
  audio: { label: '音频', tone: 'amber' },
  video: { label: '视频', tone: 'violet' },
  image: { label: '图片', tone: 'teal' },
  text: { label: '文字', tone: 'blue' },
  document: { label: '文档', tone: 'slate' },
  other: { label: '其他', tone: 'gray' }
};

const EXPERIENCES = [
  {
    id: 'exp_video_15s',
    version: 3,
    title: '品牌短视频：从零散素材到 15 秒成片',
    domain: '视觉创作 / 短视频',
    tags: ['短视频', '品牌', '分镜', '剪辑'],
    summary: '先复述素材线索再给 3 个方向选项；把 15 秒竖版、前 3 秒钩子写进提示词；避免一开始就写完整脚本。',
    why: '素材类型一致 · 有效复用 83%',
    materialTypes: ['video', 'image', 'text'],
    applicableWhen: '用户上传一批产品 / 活动原始素材，想产出 30~60 秒品牌短视频，但说不清风格与叙事结构。',
    notApplicableWhen: '用户已有完整分镜或剪辑脚本；或目标为 3 分钟以上长视频叙事。',
    stats: { reuses: 18, worked: 10, adapted: 5, failed: 3 },
    author: '匿名创作者',
    tool: 'claude-code',
    updated: '2026-12-12',
    hash: 'sha256:9f3a…c21e',
    license: 'CC-BY-4.0',
    understanding: [
      {
        stage: '首轮',
        ai: '把「高级一点」理解为多加转场与特效',
        correction: '用户否掉了花哨转场：「别加特效，我要干净的」',
        revised: '要克制、留白、低饱和的质感，而不是更多特效',
        evidence: '用户接受极简字幕版，不再修改'
      },
      {
        stage: '方向选择',
        ai: '准备写 60 秒横版完整脚本',
        correction: '用户说「随便剪一下，发抖音的」',
        revised: '其实想要 15 秒竖版社媒预告，前 3 秒必须抓注意力',
        evidence: '最终满意版为 15 秒竖版，仅保留 5 个镜头'
      }
    ],
    prompts: [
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
      signals: ['用户说「就是这个感觉」', '不再修改分镜', '直接进入生成 / 剪辑'],
      outcome: '15 秒竖版品牌短片分镜 + 成片，核心产品镜头在前 3 秒出现',
      criteria: ['前 3 秒有视觉钩子', '每镜字幕不超过 2 行', '整体色调统一']
    }
  },
  {
    id: 'exp_website_hero',
    version: 2,
    title: '企业官网：把「大气一点」变成可验收的首屏',
    domain: '软件 / 前端开发',
    tags: ['官网', '首屏', '设计还原', '验收'],
    summary: '先追问 3 个隐藏约束（品牌色 / 目标客户 / 必须栏目）再动手；先出首屏与信息结构，确认后再写页面。',
    why: '素材类型一致 · 有效复用 91%',
    materialTypes: ['text', 'image', 'document'],
    applicableWhen: '用户提供公司介绍、产品资料与少量品牌图，想快速做出一个能对外展示的官网或落地页，但只给了「大气、高级」这类模糊形容。',
    notApplicableWhen: '已有完整设计稿或 UI 规范需要 1:1 还原；或需要复杂后台与登录体系。',
    stats: { reuses: 22, worked: 17, adapted: 3, failed: 2 },
    author: '匿名创作者',
    tool: 'trae',
    updated: '2026-12-14',
    hash: 'sha256:4b81…7d0a',
    license: 'CC-BY-4.0',
    understanding: [
      {
        stage: '需求澄清',
        ai: '准备直接开始写首页代码',
        correction: '用户补充「给制造业客户看的，要稳，不要花哨动画」',
        revised: '目标客户是 B 端制造业；可信、克制优先，动效只做轻微反馈',
        evidence: '用户选择了深蓝 + 暖灰的克制方案并一次通过首屏'
      },
      {
        stage: '首屏方案',
        ai: '首屏堆叠轮播大图与 6 个卖点卡片',
        correction: '用户说「太满了，我只要一张主图和一句能记住的话」',
        revised: '首屏只保留大标题 + 一句价值主张 + 一个主 CTA + 一张主图',
        evidence: '最终满意版首屏无轮播，线索转化按钮点击率更高'
      }
    ],
    prompts: [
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
      signals: ['用户说「可以，就按这个做」', '首屏不再重排', '直接进入部署'],
      outcome: '一个信息层级清晰、移动端可用的官网首页，首屏在 3 秒内传达清楚「你是谁、为谁服务、下一步做什么」',
      criteria: ['首屏只有一个主 CTA', '栏目不超过 5 个', '无自动轮播与多余动效']
    }
  },
  {
    id: 'exp_xhs_copy',
    version: 1,
    title: '小红书种草文案：先对齐卖点再写，不堆形容词',
    domain: '写作 / 营销文案',
    tags: ['小红书', '种草', '卖点', '标题'],
    summary: '先让 AI 从产品资料里提炼 3 个可感知卖点并让用户删掉不想要的；再按「场景痛点 → 体验 → 理由」写 3 版标题。',
    why: '素材类型一致 · 有效复用 78%',
    materialTypes: ['text', 'image'],
    applicableWhen: '用户提供产品资料或几张产品图，只说「写个小红书文案」，没有给卖点、人群和语气。',
    notApplicableWhen: '用户已有明确投放人群与脚本要求，只需要润色；或医疗、金融等强监管品类。',
    stats: { reuses: 9, worked: 5, adapted: 2, failed: 2 },
    author: '匿名创作者',
    tool: 'claude-code',
    updated: '2026-12-10',
    hash: 'sha256:1c99…e4f2',
    license: 'CC-BY-4.0',
    understanding: [
      {
        stage: '首版文案',
        ai: '写成产品说明书口吻，堆了 8 个卖点',
        correction: '用户删掉一半，说「像人说话，别像广告」',
        revised: '口语化、第一人称体验、只讲 2~3 个能被感知的细节',
        evidence: '用户选用了第二版「通勤包」场景开头'
      }
    ],
    prompts: [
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
      signals: ['用户直接复制发布', '只改了个别措辞'],
      outcome: '一版口语化、可信、可直接发布的小红书文案与 3 个备选标题',
      criteria: ['标题 ≤20 字且无感叹号', '正文只讲 2~3 个卖点', '至少 1 个具体生活场景']
    }
  },
  {
    id: 'exp_podcast_edit',
    version: 1,
    title: '播客精剪：从 3 小时录音到 20 分钟成片',
    domain: '音频 / 播客制作',
    tags: ['播客', '音频', '粗剪', 'shownotes'],
    summary: '先按话题分段并标出可删段落，让用户确认取舍；再生成时间线、shownotes 与章节标题，不直接动手硬剪。',
    why: '素材类型一致 · 有效复用 80%',
    materialTypes: ['audio', 'text'],
    applicableWhen: '用户上传一段或多段长录音（访谈、播客、直播回放），想剪成 15~30 分钟的精剪版本并配 shownotes。',
    notApplicableWhen: '已经有逐字稿和剪辑决策表；或需要多轨混音、降噪等专业后期处理。',
    stats: { reuses: 10, worked: 8, adapted: 0, failed: 2 },
    author: '匿名创作者',
    tool: 'cursor',
    updated: '2026-12-08',
    hash: 'sha256:7e20…b9c4',
    license: 'CC-BY-4.0',
    understanding: [
      {
        stage: '粗剪',
        ai: '按时间顺序从头精剪，保留所有背景解释',
        correction: '用户说「开场 3 分钟太拖，先把最好的一段放前面」',
        revised: '先找高光片段做冷开场，再按话题推进，背景解释压缩到 30 秒内',
        evidence: '用户认可「高光冷开场 + 三段话题」的结构'
      }
    ],
    prompts: [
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
      signals: ['用户说「节奏对了」', '直接用 shownotes 发布'],
      outcome: '20 分钟左右的精剪成片时间线，附 3 个章节标题与 shownotes',
      criteria: ['前 30 秒出现高光片段', '删除区间均标注理由', 'shownotes 含 3 个时间戳']
    }
  }
];

const INTERACTION_TIMELINE = [
  { time: '开工前', title: '自动检索', desc: '用户描述需求后、AI 给出第一版方案前，Skill 检索相似经验；回复末尾只附一行轻提示。' },
  { time: '卡壳时', title: '二次检索', desc: '连续被纠正 2 次以上，带卡点描述再检索，提示「换一种思路」。' },
  { time: '满意后', title: '生成草稿', desc: '只有用户明确表示满意，才生成经验卡草稿（素材类型 + AI 理解 + 用户修正 + 提示词经验）。' },
  { time: '确认后', title: '上传并致谢', desc: '用户确认上传 → 提交审核 → 展示标语动画「感谢您对人类文明的贡献」。' },
  { time: '未满意', title: '绝不上传', desc: '中止、放弃或仅阶段性尝试：不上传任何内容，本地记录可一键清除。' }
];

const CHANGELOG = [
  { version: 'Skill v0.1.0', date: '2026-12-17', items: ['对话触发 / 命令行 / ai-ex ui 本地窗口三种入口', '满意门槛校验与致谢标语动画', '本地记录查看与一键清除'] },
  { version: 'API v1', date: '2026-12-17', items: ['GET /search 返回摘要卡与匹配理由', 'POST /experiences 校验 material_types 与 user_satisfied'] },
  { version: 'Schema v1', date: '2026-12-17', items: ['经验卡字段：material_types + understanding_and_corrections + acceptance.user_satisfied'] }
];

const INITIAL_PENDING = [
  {
    id: 'EXP-8K2M4Q',
    title: '活动海报：从一句「热闹一点」到主视觉',
    domain: '视觉创作 / 平面设计',
    author: '新贡献者 #1042',
    submittedAt: '今天 10:24',
    status: 'pending',
    materialTypes: ['image', 'text'],
    redactionNote: '已移除品牌名「星河咖啡」、门店地址、人名与原始图片文件名',
    diff: [
      { label: '原文中的品牌信息', before: '星河咖啡春季新品海报，门店地址…', after: '（已移除）' },
      { label: '素材类型', before: '图片 3 张、文字 1 段', after: '图片、文字（仅类型）' },
      { label: '满意确认', before: '用户：「就这版，可以发了」', after: 'user_satisfied: true' }
    ]
  }
];

const TAXONOMY = [
  { label: '视觉创作 / 短视频', count: 126 },
  { label: '软件 / 前端开发', count: 98 },
  { label: '写作 / 营销文案', count: 74 },
  { label: '音频 / 播客制作', count: 41 },
  { label: '数据分析 / 报表', count: 33 }
];

const PENDING_TERMS = ['品牌短片', '种草文案'];

const INITIAL_LOCAL_EVENTS = [
  { id: 'evt_1', type: '提示词变化', text: '定方向：先复述素材线索，再给 3 个方向选项', time: '14:02' },
  { id: 'evt_2', type: '素材类型', text: '识别到素材类型：video、image、text（不记录文件名）', time: '14:02' },
  { id: 'evt_3', type: 'AI 理解', text: '把「高级一点」理解为多加特效', time: '14:05' },
  { id: 'evt_4', type: '用户修正', text: '用户否掉花哨转场：「别加特效，我要干净的」', time: '14:07' },
  { id: 'evt_5', type: '满意信号', text: '用户：「我很满意，就这样」', time: '14:36' }
];

const MY_CONTRIBUTIONS = [
  { id: 'exp_video_15s', title: '品牌短视频：从零散素材到 15 秒成片', version: 'v3', status: 'published', effective: '83%', reuses: 18 },
  { id: 'exp_xhs_copy', title: '小红书种草文案：先对齐卖点再写，不堆形容词', version: 'v1', status: 'published', effective: '78%', reuses: 9 },
  { id: 'draft_xhs_v2', title: '品牌发布会预热文案（草稿）', version: '草稿', status: 'draft', effective: '—', reuses: 0 }
];

const DEVICES = [
  { id: 'dev_1', name: 'ai-ex-skill · Windows 桌面', lastUsed: '刚刚', current: true },
  { id: 'dev_2', name: 'ai-ex-skill · 笔记本', lastUsed: '3 天前', current: false }
];
