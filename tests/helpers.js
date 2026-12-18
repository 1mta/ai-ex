export function makeCard(overrides = {}) {
  const base = {
    title: '测试经验：把模糊需求变成可验收方案',
    summary: '先复述需求再给方向选项；把验收标准写进第一轮提示词；避免一上来就生成完整方案，减少返工。',
    language: 'zh-CN',
    domain: 'software-web',
    task_type: 'create',
    output_type: 'plan',
    tags: ['测试', '需求澄清'],
    license: 'CC-BY-4.0',
    visibility: 'public',
    applicable_when: '用户只给一句模糊需求，需要先对齐方向再产出方案。',
    not_applicable_when: '需求与验收标准已经非常明确，只需直接执行。',
    material_types: ['text'],
    understanding_and_corrections: [
      {
        stage: '首轮',
        ai_understanding: '把「高级一点」理解成堆更多功能',
        user_correction: '用户说「别加东西，我只要清楚」',
        revised_understanding: '用户要的是信息层级清楚而不是更多功能',
        evidence: '用户认可删减后的两栏方案'
      }
    ],
    prompt_patterns: [
      {
        stage: '对齐方向',
        pattern: '在产出前先复述你对需求的理解，并给出 3 个方向选项（各一句话），等我选择后再继续。',
        why: '先对齐意图再投入，减少返工'
      }
    ],
    workflow: [{ step: 1, goal: '对齐需求', action: '复述理解并给选项', checkpoint: '用户选定方向' }],
    pitfalls: [{ mistake: '直接堆功能', symptom: '用户嫌乱要求重做', fix: '先复述需求并给方向选项' }],
    acceptance: {
      user_satisfied: true,
      satisfaction_confirmed: true,
      satisfaction_signals: ['用户说「就是这个」'],
      final_outcome: '一份信息层级清楚的可验收方案',
      quality_criteria: ['首屏只有一个主行动', '方案不超过 5 个模块']
    },
    provenance: { source_tool: 'generic', author_display: '测试贡献者', redaction: '已脱敏，未包含原始素材与聊天原文' }
  };
  return {
    ...base,
    ...overrides,
    acceptance: { ...base.acceptance, ...(overrides.acceptance || {}) },
    provenance: { ...base.provenance, ...(overrides.provenance || {}) }
  };
}

export async function jsonFetch(url, { method = 'GET', body, token, headers = {} } = {}) {
  const h = { Accept: 'application/json', ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  return { status: res.status, headers: res.headers, data };
}
