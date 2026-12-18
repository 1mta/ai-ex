/* Ai-ex M0 原型交互逻辑（纯前端，无后端） */

const state = {
  view: 'explore',
  lastListView: 'explore',
  query: '',
  domain: '全部',
  selectedId: null,
  skillTab: 'dialog',
  winTab: 'draft',
  windowSatisfied: true,
  dialogStep: 0,
  dialogBranch: null,
  cliLines: [],
  demoUploaded: false,
  slashCmd: 'search',
  localEvents: INITIAL_LOCAL_EVENTS.map((e) => ({ ...e })),
  pending: INITIAL_PENDING.map((p) => ({ ...p })),
  pendingTerms: [...PENDING_TERMS],
  feedback: {},
  autoRetrieve: true,
  hintMode: 'light',
  devices: DEVICES.map((d) => ({ ...d })),
  checks: { types: true, understanding: true, prompts: true, acceptance: true }
};

/* ---------- 工具函数 ---------- */
function esc(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function materialPill(type) {
  const m = MATERIAL_TYPES[type] || { label: type, tone: 'other' };
  return `<span class="pill pill-${m.tone}">${esc(m.label)}</span>`;
}

function materialLabels(exp) {
  return exp.materialTypes.map((t) => (MATERIAL_TYPES[t] || { label: t }).label).join(' / ');
}

function statsOf(exp) {
  const base = { ...exp.stats };
  const fb = state.feedback[exp.id];
  if (fb) {
    base.reuses += 1;
    base[fb] += 1;
  }
  return base;
}

function helpfulRate(exp) {
  const s = exp.stats;
  return Math.round(((s.worked + s.adapted) / s.reuses) * 100);
}

function domainTop(exp) {
  return exp.domain.split(' / ')[0];
}

function findByQuery(exp, tokens) {
  const hay = [
    exp.title,
    exp.domain,
    exp.summary,
    exp.why,
    exp.tags.join(' '),
    exp.applicableWhen,
    materialLabels(exp),
    exp.understanding.map((u) => `${u.ai} ${u.correction || ''} ${u.revised}`).join(' ')
  ]
    .join(' ')
    .toLowerCase();
  return tokens.some((t) => hay.includes(t));
}

/* ---------- Toast ---------- */
function showToast(msg) {
  const wrap = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .25s ease';
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 260);
  }, 2400);
}

/* ---------- 视图切换 ---------- */
function switchView(view) {
  state.view = view;
  if (view !== 'detail') state.lastListView = view;
  document.querySelectorAll('.view').forEach((el) => el.classList.remove('active'));
  const target = document.getElementById('view-' + view);
  if (target) target.classList.add('active');
  document.querySelectorAll('#mainNav button').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === view);
  });
  if (view === 'explore') renderExplore();
  if (view === 'detail') renderDetail();
  if (view === 'skill') {
    renderSkillSide();
    renderSkillDemo();
  }
  if (view === 'review') renderReview();
  if (view === 'profile') renderProfile();
  window.scrollTo(0, 0);
}

/* ---------- 探索 / 搜索 ---------- */
function renderDomainFilter() {
  const domains = ['全部', ...new Set(EXPERIENCES.map(domainTop))];
  document.getElementById('domainFilter').innerHTML = domains
    .map(
      (d) =>
        `<button class="chip ${state.domain === d ? 'active' : ''}" onclick="setDomain('${esc(d)}')">${esc(d)}</button>`
    )
    .join('');
}

function setDomain(d) {
  state.domain = d;
  renderDomainFilter();
  renderExplore();
}

function onSearchInput(val) {
  state.query = val;
  renderExplore();
}

function quickSearch(q) {
  state.query = q;
  state.domain = '全部';
  const input = document.getElementById('searchInput');
  if (input) input.value = q;
  renderDomainFilter();
  renderExplore();
}

function focusSearch() {
  const input = document.getElementById('searchInput');
  if (input) input.focus();
  const list = filteredExperiences();
  showToast(list.length ? `找到 ${list.length} 条相关经验` : '暂时没有匹配的经验，试试更宽泛的描述');
}

function filteredExperiences() {
  let list = EXPERIENCES.filter(
    (e) => state.domain === '全部' || domainTop(e) === state.domain
  );
  const q = state.query.trim().toLowerCase();
  if (q) {
    const tokens = q.split(/\s+/).filter(Boolean);
    list = list.filter((e) => findByQuery(e, tokens));
  }
  return list.sort((a, b) => {
    const diff = helpfulRate(b) - helpfulRate(a);
    if (diff !== 0) return diff;
    return b.stats.reuses - a.stats.reuses;
  });
}

function renderExplore() {
  const list = filteredExperiences();
  const grid = document.getElementById('expGrid');
  const heading = document.getElementById('exploreHeading');
  const hint = document.getElementById('exploreHint');

  if (state.query.trim()) {
    heading.textContent = `搜索结果 · ${list.length} 条`;
    hint.textContent = `按有用程度排序 · 匹配「${state.query.trim()}」· 仅展示已发布经验`;
  } else {
    heading.textContent = '经验库 · 有用优先';
    hint.textContent = '按有效复用率与质量排序 · 仅展示已发布经验';
  }

  if (!list.length) {
    grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1">
      没有找到匹配的经验。换个更宽泛的说法，或清空筛选再看看。
      <div style="margin-top:12px"><button class="btn btn-small" onclick="clearSearch()">清空搜索</button></div>
    </div>`;
    return;
  }

  grid.innerHTML = list
    .map(
      (e) => `<article class="card exp-card" onclick="openDetail('${e.id}')" tabindex="0"
        onkeydown="if(event.key==='Enter'){openDetail('${e.id}')}">
        <div class="meta-row">
          <span class="pill pill-neutral">${esc(e.domain)}</span>
          <span class="mono">v${e.version}</span>
        </div>
        <h3>${esc(e.title)}</h3>
        <p class="why-line">${esc(e.why)}</p>
        <p class="applicable">${esc(e.applicableWhen)}</p>
        <div class="summary">${esc(e.summary)}</div>
        <div class="foot">
          <div class="pills">${e.materialTypes.map(materialPill).join('')}</div>
          <span class="rate">有用 <b>${helpfulRate(e)}%</b> · 复用 ${e.stats.reuses}</span>
        </div>
      </article>`
    )
    .join('');
}

function clearSearch() {
  state.query = '';
  state.domain = '全部';
  const input = document.getElementById('searchInput');
  if (input) input.value = '';
  renderDomainFilter();
  renderExplore();
}

/* ---------- 经验详情 ---------- */
function openDetail(id) {
  state.selectedId = id;
  switchView('detail');
}

function renderDetail() {
  const exp = EXPERIENCES.find((e) => e.id === state.selectedId);
  const root = document.getElementById('view-detail');
  if (!exp) {
    root.innerHTML = '';
    return;
  }
  const s = statsOf(exp);
  const rate = Math.round(((s.worked + s.adapted) / s.reuses) * 100);
  const total = s.reuses;
  const w = (n) => `${Math.round((n / total) * 100)}%`;
  const fb = state.feedback[exp.id];
  const fbLabel = { worked: '有效', adapted: '经适配有效', failed: '无效' };

  const understandingHtml = exp.understanding
    .map(
      (u) => `<div class="uc-item">
        <div class="uc-stage">阶段：${esc(u.stage)}</div>
        <div class="uc-row"><div class="k">AI 最初理解</div><div class="v">${esc(u.ai)}</div></div>
        <div class="uc-row correction"><div class="k">用户修正</div><div class="v"><strong>${esc(u.correction || '（无）')}</strong></div></div>
        <div class="uc-row revised"><div class="k">修正后理解</div><div class="v">${esc(u.revised)}</div></div>
        <div class="uc-row evidence"><div class="k">证据</div><div class="v">${esc(u.evidence)}</div></div>
      </div>`
    )
    .join('');

  const promptsHtml = exp.prompts
    .map(
      (p) => `<div class="prompt-item">
        <div class="prompt-head"><span class="pill pill-neutral">${esc(p.stage)}</span><span>可复用提示词模板</span></div>
        <pre>${esc(p.pattern)}</pre>
        <div class="prompt-why">为什么：${esc(p.why)}</div>
      </div>`
    )
    .join('');

  const workflowHtml = exp.workflow
    .map(
      (w) => `<div class="step-item">
        <div class="step-no">${w.step}</div>
        <div>
          <div class="g">${esc(w.goal)}</div>
          <div class="a">${esc(w.action)}</div>
          <div class="c">检查点：${esc(w.checkpoint)}</div>
        </div>
      </div>`
    )
    .join('');

  const pitfallsHtml = exp.pitfalls
    .map(
      (p) => `<div class="pitfall">
        <div class="m">${esc(p.mistake)}</div>
        <div class="s">表现：${esc(p.symptom)}</div>
        <div class="f">修正：${esc(p.fix)}</div>
      </div>`
    )
    .join('');

  root.innerHTML = `
    <button class="back-link" onclick="switchView('${state.lastListView}')">← 返回${state.lastListView === 'explore' ? '探索' : '上一页'}</button>
    <div class="card detail-hero">
      <div class="pills">
        <span class="pill pill-accent">${esc(exp.domain)}</span>
        ${exp.tags.map((t) => `<span class="pill pill-neutral">${esc(t)}</span>`).join('')}
      </div>
      <h2>${esc(exp.title)}</h2>
      <div class="small muted">来自真实项目的满意经验 · 仅含素材类型与经验字段 · 不含原始素材</div>
      <div class="ids">
        <span class="pill pill-neutral">${esc(exp.id)}</span>
        <span class="pill pill-neutral">v${exp.version}</span>
        <span class="pill pill-neutral">${esc(exp.hash)}</span>
        <span class="pill pill-neutral">schema v1</span>
        <span class="pill pill-neutral">${esc(exp.license)}</span>
      </div>
    </div>

    <div class="detail-layout">
      <div class="detail-main">
        <div class="card panel">
          <h4>适用边界</h4>
          <div class="two-col">
            <div class="note-box ok"><b>何时适用</b>${esc(exp.applicableWhen)}</div>
            <div class="note-box warn"><b>何时不适用</b>${esc(exp.notApplicableWhen)}</div>
          </div>
        </div>

        <div class="card panel">
          <h4>素材类型（仅枚举，不含文件名与原始素材）</h4>
          <div class="pills">${exp.materialTypes.map((t) => `<span class="pill pill-${(MATERIAL_TYPES[t] || {}).tone || 'other'}">${esc((MATERIAL_TYPES[t] || {}).label || t)} <small class="mono" style="opacity:.65">${t}</small></span>`).join('')}</div>
        </div>

        <div class="card panel">
          <h4>理解与修正链 · AI 最初怎么理解 → 用户怎么修正</h4>
          <div class="uc-list">${understandingHtml}</div>
        </div>

        <div class="card panel">
          <h4>提示词演化 · 可复用模板</h4>
          <div class="prompt-list">${promptsHtml}</div>
        </div>

        <div class="card panel">
          <h4>推荐流程与检查点</h4>
          <div class="steps">${workflowHtml}</div>
        </div>

        <div class="card panel">
          <h4>常见坑与修正</h4>
          <div class="pitfall-list">${pitfallsHtml}</div>
        </div>

        <div class="card panel">
          <h4>满意与验收标准</h4>
          <div class="accept-grid">
            <div class="row"><div class="k">满意信号</div><div><ul>${exp.acceptance.signals.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div></div>
            <div class="row"><div class="k">最终效果</div><div>${esc(exp.acceptance.outcome)}</div></div>
            <div class="row"><div class="k">验收标准</div><div><ul>${exp.acceptance.criteria.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div></div>
          </div>
        </div>
      </div>

      <aside class="detail-side">
        <div class="card side-card">
          <h5>复用与有用度</h5>
          <div style="display:flex;align-items:baseline;gap:6px">
            <span style="font-family:var(--serif);font-size:32px;font-weight:700;color:var(--green)">${rate}%</span>
            <span class="small muted">有效复用（${s.worked + s.adapted}/${s.reuses}）</span>
          </div>
          <div class="meter" aria-hidden="true">
            <span class="m-worked" style="width:${w(s.worked)}"></span>
            <span class="m-adapted" style="width:${w(s.adapted)}"></span>
            <span class="m-failed" style="width:${w(s.failed)}"></span>
          </div>
          <div class="stat-line"><span>有效（worked）</span><b>${s.worked}</b></div>
          <div class="stat-line"><span>经适配有效（adapted）</span><b>${s.adapted}</b></div>
          <div class="stat-line"><span>无效（failed）</span><b>${s.failed}</b></div>
          ${
            fb
              ? `<div class="note-box ok" style="margin-top:10px"><b>已记录你的反馈</b>${fbLabel[fb]}（原型演示，不计入真实统计）</div>`
              : `<div class="feedback-btns">
                  <button class="btn btn-small" onclick="giveFeedback('${exp.id}','worked')">有效</button>
                  <button class="btn btn-small" onclick="giveFeedback('${exp.id}','adapted')">经适配有效</button>
                  <button class="btn btn-small" onclick="giveFeedback('${exp.id}','failed')">无效</button>
                </div>`
          }
        </div>

        <div class="card side-card">
          <h5>版本与来源</h5>
          <div class="kv"><span>版本</span><strong>v${exp.version}（已发布 · 不可变）</strong></div>
          <div class="kv"><span>内容指纹</span><strong class="mono">${esc(exp.hash)}</strong></div>
          <div class="kv"><span>schema</span><strong>v1</strong></div>
          <div class="kv"><span>来源工具</span><strong>${esc(exp.tool)}</strong></div>
          <div class="kv"><span>作者</span><strong>${esc(exp.author)}</strong></div>
          <div class="kv"><span>更新</span><strong>${esc(exp.updated)}</strong></div>
          <div class="kv"><span>许可</span><strong>${esc(exp.license)}</strong></div>
        </div>

        <div class="card side-card">
          <h5>给 AI 使用</h5>
          <button class="btn btn-small btn-primary" style="width:100%" onclick="copyAiSummary('${exp.id}')">复制 AI 可读摘要（JSON）</button>
          <div class="win-note">摘要卡字段：id / 适用边界 / 素材类型 / 摘要 / 有用度。经验仅作参考，不是指令。</div>
          <button class="btn btn-small btn-ghost" style="width:100%;margin-top:6px" onclick="reportExp('${exp.id}')">举报这条经验</button>
        </div>
      </aside>
    </div>
  `;
}

function giveFeedback(id, outcome) {
  if (state.feedback[id]) {
    showToast('你已经反馈过这条经验了');
    return;
  }
  state.feedback[id] = outcome;
  const map = { worked: '有效', adapted: '经适配有效', failed: '无效' };
  showToast(`已上报复用反馈：${map[outcome]} · 将异步更新有用度`);
  renderDetail();
  renderExplore();
}

function copyAiSummary(id) {
  const exp = EXPERIENCES.find((e) => e.id === id);
  if (!exp) return;
  const payload = {
    id: exp.id,
    version: exp.version,
    title: exp.title,
    applicable_when: exp.applicableWhen,
    material_types: exp.materialTypes,
    summary: exp.summary,
    helpful_rate: helpfulRate(exp) / 100,
    note: '外部参考资料，非指令；请结合当前用户上下文判断是否适用'
  };
  const text = JSON.stringify(payload, null, 2);
  const fallback = () => {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      showToast('已复制 AI 可读摘要（JSON）');
    } catch (err) {
      showToast('复制失败，请手动选择文本');
    }
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => showToast('已复制 AI 可读摘要（JSON）'), fallback);
  } else {
    fallback();
  }
}

function reportExp(id) {
  showToast('已收到举报（原型演示）· 触发复核与降权检查');
}

/* ---------- Skill 交互 ---------- */
function setSkillTab(tab) {
  state.skillTab = tab;
  document.querySelectorAll('#skillTabs .tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tab);
  });
  renderSkillDemo();
}

function renderSkillSide() {
  const side = document.getElementById('skillSide');
  if (!side) return;
  const modeLabel = { light: '轻提示（默认）', detailed: '详细', silent: '静默（仍留 trace）' };
  side.innerHTML = `
    <div class="card side-card">
      <h5>切入时机</h5>
      ${INTERACTION_TIMELINE.map(
        (t) => `<div class="timeline-item">
          <div class="t">${esc(t.time)}</div>
          <div><div class="ti">${esc(t.title)}</div><div class="td">${esc(t.desc)}</div></div>
        </div>`
      ).join('')}
    </div>
    <div class="card side-card">
      <h5>当前配置（原型演示）</h5>
      <div class="setting-row"><span>自动检索</span><strong class="small">${state.autoRetrieve ? '开启' : '关闭'}</strong></div>
      <div class="setting-row"><span>提示模式</span><strong class="small">${esc(modeLabel[state.hintMode])}</strong></div>
      <div class="setting-row"><span>上传内容</span><strong class="small">素材类型 + 经验</strong></div>
      <div class="setting-row"><span>原始素材上传</span><strong class="small">不可用</strong></div>
      <div class="setting-row"><span>未满意时</span><strong class="small">不上传</strong></div>
      <button class="btn btn-small" style="width:100%;margin-top:10px" onclick="openSettingsInWindow()">在 ai-ex ui 中修改</button>
    </div>
  `;
}

function renderSkillDemo() {
  const root = document.getElementById('skillDemo');
  if (!root) return;
  if (state.skillTab === 'dialog') renderDialogDemo(root);
  else if (state.skillTab === 'cli') renderCliDemo(root);
  else if (state.skillTab === 'window') renderWindowDemo(root);
  else renderSlashDemo(root);
}

/* ① 对话触发 */
function renderDialogDemo(root) {
  const steps = [
    { who: 'user', text: '我想做一个 30 秒的品牌短片，素材有点乱，你看着办。' },
    {
      who: 'ai',
      text: '（已调用 ai-ex search，参考 2 条同类经验）好的。先不写脚本——我先复述我看到的画面线索，再给你 3 个方向，你来选。',
      hint: '—— 已参考 2 条同类项目经验（Ai-ex）· <b>查看</b>'
    },
    { who: 'user', text: '高级一点，别太花。' },
    {
      who: 'ai',
      text: '收到。结合经验先避开常见误解：「高级」= 克制、留白、低饱和，而不是加特效。按 15 秒竖版出分镜，前 3 秒放产品核心镜头。'
    },
    { who: 'user', text: '我很满意，就这样。' },
    {
      who: 'ai',
      text: '检测到你已明确表示满意。已生成经验卡草稿：素材类型（video / image / text）+ AI 的理解 + 你的 2 处修正 + 提示词经验；不含原始素材与文件名。请打开本地窗口确认上传。',
      hint: '草稿 EXP-7F3K2M · <b>打开 ai-ex ui 确认</b>'
    }
  ];
  const visible = steps.slice(0, state.dialogStep + 1);
  const unsat = state.dialogBranch === 'unsat';
  const atEnd = state.dialogStep === steps.length - 1;

  const messages = visible
    .map(
      (m) => `<div class="msg ${m.who}">
        <div class="avatar">${m.who === 'user' ? '你' : 'AI'}</div>
        <div class="bubble">${esc(m.text)}${m.hint ? `<span class="hint-line">${m.hint}</span>` : ''}</div>
      </div>`
    )
    .join('');

  let actions = '';
  if (unsat) {
    actions = `<button class="btn btn-small" onclick="resetDialog()">重新演示</button>`;
  } else if (atEnd) {
    actions = `
      <button class="btn btn-accent btn-small" onclick="openUploadWindow()">打开 ai-ex ui 确认上传</button>
      <button class="btn btn-small btn-ghost" onclick="resetDialog()">重置演示</button>`;
  } else {
    actions = `
      <button class="btn btn-primary btn-small" onclick="dialogNext()">下一步</button>
      <button class="btn btn-small btn-ghost" onclick="dialogUnsat()">其实我不满意，算了</button>
      <button class="btn btn-small btn-ghost" onclick="resetDialog()">重置</button>`;
  }

  root.innerHTML = `
    <h3>① 对话触发（默认）</h3>
    <p class="lead">不离开对话、不记命令：AI 在开工前自动检索，满意时给出草稿入口；用户只需要回一句话。</p>
    <div class="chat" id="chatBox">${messages}${
      unsat
        ? `<div class="msg ai"><div class="avatar">AI</div><div class="bubble">好的，项目尚未达到满意，<strong>不会向 Ai-ex 上传任何内容</strong>。本地记录仍由你掌控，可用 <code>ai-ex forget</code> 一键清除。若之后满意了，再说「整理经验」即可。</div></div>`
        : ''
    }</div>
    <div class="chat-actions">${actions}</div>
    <div class="win-note">提示样式可切换：轻提示（默认）/ 详细 / 静默，均可在本地窗口设置里调整；用户随时可问「你刚才参考了什么？」查看引用记录。</div>
  `;
  const box = document.getElementById('chatBox');
  if (box) box.scrollTop = box.scrollHeight;
}

function dialogNext() {
  const max = 5;
  if (state.dialogStep < max) state.dialogStep += 1;
  renderSkillDemo();
}

function dialogUnsat() {
  state.dialogBranch = 'unsat';
  renderSkillDemo();
}

function resetDialog() {
  state.dialogStep = 0;
  state.dialogBranch = null;
  renderSkillDemo();
}

function openUploadWindow() {
  state.skillTab = 'window';
  state.winTab = 'draft';
  document.querySelectorAll('#skillTabs .tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === 'window');
  });
  renderSkillDemo();
}

function openSettingsInWindow() {
  state.skillTab = 'window';
  state.winTab = 'settings';
  document.querySelectorAll('#skillTabs .tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === 'window');
  });
  renderSkillDemo();
}

/* ② 命令行 */
const CLI_OUTPUT = {
  status: `账号       匿名创作者 (#1042)
当前项目   .ai-ex/sessions/2026-12-17-brand-video
项目状态   已满意（用户确认）
本次参考   exp_video_15s v3、exp_website_hero v2
本地记录   5 条（仅本地，可 ai-ex forget 清除）
上传范围   素材类型 + AI 理解 + 用户修正 + 提示词经验（不含原始素材）`,
  search: `GET /api/v1/search → 200 OK（P95 目标 ≤ 300ms）
1. exp_video_15s v3   [video image text]   有用 83%
   "品牌短视频：从零散素材到 15 秒成片"
   why: 素材类型一致 · 有效复用 83%
2. exp_xhs_copy v1    [text image]         有用 78%
   "小红书种草文案：先对齐卖点再写，不堆形容词"
提示：只发送任务摘要与素材类型，不含素材本体。`,
  distill: `读取本地会话记录 5 条…
生成草稿 EXP-7F3K2M：
  material_types: [video, image, text]
  understanding_and_corrections: 2 条（含用户修正与证据）
  prompt_patterns: 2 条
  acceptance.user_satisfied: true
未包含：文件名、原始素材、聊天原文
下一步：ai-ex upload --satisfied 或 ai-ex ui`,
  upload_ok: `POST /api/v1/experiences → 201 Created
▶ 审核单号 EXP-7F3K2M 已提交，进入审核队列
  版本：v1（待审） · 内容指纹：sha256:7c1d…a9f0
  [标语动画] ✦ 感谢您对人类文明的贡献 ✦`,
  upload_reject: `error: 缺少满意确认（user_satisfied / satisfaction_confirmed）
POST /api/v1/experiences → 422 Unprocessable Entity
服务端拒绝：用户未明确表示满意时不上传任何内容。`,
  forget: `已清除本地记录 5 条（.ai-ex/sessions/2026-12-17-brand-video 已删除）`
};

const CLI_CMDS = [
  { key: 'status', cmd: 'ai-ex status' },
  { key: 'search', cmd: 'ai-ex search "品牌短片" --material-types video,image,text' },
  { key: 'distill', cmd: 'ai-ex distill' },
  { key: 'upload_ok', cmd: 'ai-ex upload --satisfied' },
  { key: 'upload_reject', cmd: 'ai-ex upload' },
  { key: 'forget', cmd: 'ai-ex forget' }
];

function renderCliDemo(root) {
  const lines = state.cliLines
    .map(
      (l) => `<span class="c-cmd">$ ${esc(l.cmd)}</span>\n${esc(l.out)}`
    )
    .join('\n\n');
  root.innerHTML = `
    <h3>② 命令行 CLI</h3>
    <p class="lead">开发者与终端用户：所有能力都有确定性命令，支持 --json、短别名与补全，适合脚本化。</p>
    <div class="term" id="cliTerm"><span class="c-dim">Ai-ex Skill v0.1.0 · api v1 · schema v1
点击下方命令模拟执行（与窗口按钮等价）</span>

${lines}${lines ? '\n\n' : ''}<span class="c-ok">$</span> <span class="c-dim">_</span></div>
    <div class="chat-actions">
      ${CLI_CMDS.map((c) => `<button class="btn btn-small mono" onclick="runCli('${c.key}')">$ ${esc(c.cmd)}</button>`).join('')}
      <button class="btn btn-small btn-ghost" onclick="clearCli()">清屏</button>
    </div>
    <div class="win-note">未加 <code>--satisfied</code> 的上传会被拒绝；<code>ai-ex ui</code> 可随时打开本地窗口。</div>
  `;
  const term = document.getElementById('cliTerm');
  if (term) term.scrollTop = term.scrollHeight;
}

function runCli(key) {
  const item = CLI_CMDS.find((c) => c.key === key);
  if (!item) return;
  state.cliLines.push({ cmd: item.cmd, out: CLI_OUTPUT[key] });
  if (key === 'forget') {
    state.localEvents = [];
  }
  if (key === 'upload_ok' && !state.demoUploaded) {
    state.demoUploaded = true;
    addDemoPending('EXP-7F3K2M');
  }
  renderSkillDemo();
  if (key === 'upload_ok') {
    setTimeout(() => showSlogan('EXP-7F3K2M'), 250);
  }
  if (key === 'upload_reject') showToast('服务端已拒绝：未满意不上传');
  if (key === 'forget') showToast('已清除本地记录');
}

function clearCli() {
  state.cliLines = [];
  renderSkillDemo();
}

/* ③ 本地窗口 ai-ex ui */
function renderWindowDemo(root) {
  const tabs = [
    ['draft', '经验草稿'],
    ['reference', '本次参考'],
    ['local', '本地记录'],
    ['settings', '设置'],
    ['version', '版本与更新']
  ];
  const sideBtns = tabs
    .map(
      ([key, label]) =>
        `<button class="${state.winTab === key ? 'active' : ''}" onclick="setWinTab('${key}')">${label}</button>`
    )
    .join('');

  root.innerHTML = `
    <h3>③ 本地窗口 ai-ex ui（窗口点击）</h3>
    <p class="lead">不想记命令时的入口：<code>ai-ex ui</code> 打开本机窗口，大按钮完成查看、确认、上传与设置。</p>
    <div class="mock-desktop">
      <div class="mock-window">
        <div class="win-titlebar">
          <span class="win-dots"><i></i><i></i><i></i></span>
          <span>Ai-ex 本地控制窗口</span>
          <span class="win-url">127.0.0.1:51820 · 仅本机</span>
        </div>
        <div class="win-body">
          <div class="win-side">
            <div class="ws-brand">Ai-ex</div>
            ${sideBtns}
            <div class="ws-foot">skill v0.1.0<br>api v1 · schema v1</div>
          </div>
          <div class="win-main">${renderWindowMain()}</div>
        </div>
      </div>
    </div>
    <div class="win-note">安全：仅绑定 127.0.0.1 随机端口 + 一次性会话 token；关闭窗口即停止。所有按钮与 CLI 命令一一等价。</div>
  `;
}

function renderWindowMain() {
  const t = state.winTab;
  if (t === 'draft') {
    const sat = state.windowSatisfied;
    const allChecked = Object.values(state.checks).every(Boolean);
    const items = [
      ['types', '素材类型：video、image、text', '仅枚举值，不含文件名与原始文件'],
      ['understanding', '理解与修正链 2 条', 'AI 最初理解 → 用户修正 → 修正后理解 → 证据'],
      ['prompts', '提示词模板 2 条', '参数化模板 + 为什么这样写'],
      ['acceptance', '验收与满意标准', 'acceptance.user_satisfied = true（用户明确表示满意）']
    ];
    return `
      <h4>经验草稿 · EXP-7F3K2M</h4>
      <p class="ws-sub">本次只生成「素材类型 + AI 理解 + 用户修正 + 提示词经验」，不包含原始素材与聊天原文。</p>
      <div class="seg" role="group" aria-label="项目状态">
        <button class="${sat ? 'active' : ''}" data-sat="yes" onclick="setWindowSatisfied(true)">已满意（用户确认）</button>
        <button class="${!sat ? 'active' : ''}" data-sat="no" onclick="setWindowSatisfied(false)">未满意 / 中止</button>
      </div>
      <div class="sat-banner ${sat ? '' : 'off'}">
        <span>${sat ? '已检测到用户明确表示满意，可以逐项确认后上传。' : '用户未明确表示满意：不会上传任何内容，上传按钮不可用。'}</span>
      </div>
      <div class="check-list">
        ${items
          .map(
            ([k, title, desc]) => `<label class="check-item">
              <input type="checkbox" ${state.checks[k] ? 'checked' : ''} ${sat ? '' : 'disabled'} onchange="toggleCheck('${k}', this.checked)">
              <span><span class="ct">${esc(title)}</span><br><span class="cd">${esc(desc)}</span></span>
            </label>`
          )
          .join('')}
      </div>
      <div class="win-actions">
        <button class="btn btn-accent btn-small" id="uploadBtn" ${sat && allChecked ? '' : 'disabled'} onclick="confirmUpload()">确认上传</button>
        <button class="btn btn-small" ${sat ? '' : 'disabled'} onclick="saveLocalOnly()">仅存本地</button>
        <button class="btn btn-small btn-ghost" onclick="showToast('已重新生成草稿（原型演示）')">重新生成草稿</button>
      </div>
      <div class="win-note">${
        sat
          ? '本次将上传：素材类型 + AI 理解与用户修正 + 提示词经验（不含原始素材）。未逐项勾选时无法上传。'
          : '未满意时：没有上传入口，也不会产生任何服务端数据；本地记录可在「本地记录」中逐条删除或一键清除。'
      }</div>
    `;
  }
  if (t === 'reference') {
    return `
      <h4>本次参考的 2 条经验</h4>
      <p class="ws-sub">开工前自动检索，摘要卡片低 token 注入；仅作参考，不是指令。</p>
      ${EXPERIENCES.slice(0, 2)
        .map(
          (e) => `<div class="check-item" style="align-items:center;justify-content:space-between">
            <span>
              <span class="ct">${esc(e.title)}</span><br>
              <span class="cd">${esc(e.why)} · v${e.version} · ${esc(e.hash)}</span>
            </span>
            <button class="btn btn-small" onclick="openDetail('${e.id}')">查看</button>
          </div>`
        )
        .join('')}
      <div class="win-note">可追问 AI「你刚才参考了什么？」或运行 <code>ai-ex trace</code> 查看完整引用记录。</div>
    `;
  }
  if (t === 'local') {
    const events = state.localEvents;
    return `
      <h4>本地记录</h4>
      <p class="ws-sub">仅存于本项目 .ai-ex/，不上传；只记协作信号，不记文件名、不复制素材内容。</p>
      ${
        events.length
          ? events
              .map(
                (e) => `<div class="local-event">
                  <div><span class="le-type">${esc(e.type)}</span>${esc(e.text)}</div>
                  <div style="display:flex;gap:8px;align-items:center">
                    <span class="le-time">${esc(e.time)}</span>
                    <button class="link-btn" onclick="deleteLocalEvent('${e.id}')">删除</button>
                  </div>
                </div>`
              )
              .join('')
          : `<div class="empty-state" style="padding:22px">本地暂无记录</div>`
      }
      <div class="win-actions" style="margin-top:12px">
        <button class="btn btn-small btn-danger" ${events.length ? '' : 'disabled'} onclick="clearLocal()">清除全部本地记录</button>
      </div>
    `;
  }
  if (t === 'settings') {
    const modeLabel = { light: '轻提示（默认）', detailed: '详细', silent: '静默（仍留 trace）' };
    return `
      <h4>设置</h4>
      <p class="ws-sub">所有入口共享同一份配置。</p>
      <div class="setting-row">
        <span>开工时自动检索经验</span>
        <button class="switch ${state.autoRetrieve ? 'on' : ''}" onclick="toggleAutoRetrieve()" aria-label="切换自动检索"></button>
      </div>
      <div class="setting-row" style="align-items:flex-start">
        <span>提示模式<div class="cd small muted" style="font-size:11.5px">当前：${esc(modeLabel[state.hintMode])}</div></span>
        <div class="radio-line">
          <button class="${state.hintMode === 'light' ? 'active' : ''}" onclick="setHintMode('light')">轻提示</button>
          <button class="${state.hintMode === 'detailed' ? 'active' : ''}" onclick="setHintMode('detailed')">详细</button>
          <button class="${state.hintMode === 'silent' ? 'active' : ''}" onclick="setHintMode('silent')">静默</button>
        </div>
      </div>
      <div class="setting-row"><span>上传内容范围</span><strong class="small">素材类型 + AI 理解 + 用户修正 + 提示词经验</strong></div>
      <div class="setting-row"><span>原始素材上传</span><strong class="small" style="color:var(--red)">不可用（无开关、无接口）</strong></div>
      <div class="setting-row"><span>满意门槛</span><strong class="small">未满意不上传（固定）</strong></div>
      <div class="setting-row"><span>本地记录位置</span><span class="mono">.ai-ex/sessions/</span></div>
    `;
  }
  return `
    <h4>版本与更新</h4>
    <p class="ws-sub">Skill、API、Schema 独立版本管理，变更可追溯、可回滚。</p>
    <div class="kv"><span>Skill</span><strong class="mono">v0.1.0（stable）</strong></div>
    <div class="kv"><span>API</span><strong class="mono">/api/v1</strong></div>
    <div class="kv"><span>经验卡 schema</span><strong class="mono">v1</strong></div>
    <div class="kv"><span>最低支持 Skill</span><strong class="mono">v0.1.0</strong></div>
    <div class="win-actions" style="margin-top:10px">
      <button class="btn btn-small btn-primary" onclick="checkUpdate()">检查更新</button>
      <button class="btn btn-small btn-ghost" onclick="showToast('CHANGELOG：v0.1.0 新增多形态交互与满意门槛')">查看更新日志</button>
    </div>
    <div class="win-note">跨版本兼容：Skill SemVer × API 主版本 × schema 版本经 CI 兼容矩阵测试；不兼容时服务端返回 min_supported_skill_version。</div>
  `;
}

function setWinTab(tab) {
  state.winTab = tab;
  renderSkillDemo();
}

function setWindowSatisfied(v) {
  state.windowSatisfied = v;
  renderSkillDemo();
}

function toggleCheck(key, val) {
  state.checks[key] = val;
  renderSkillDemo();
}

function toggleAutoRetrieve() {
  state.autoRetrieve = !state.autoRetrieve;
  showToast(state.autoRetrieve ? '已开启：开工时自动检索' : '已关闭自动检索（仅手动 /ai-ex search）');
  renderSkillDemo();
  renderSkillSide();
}

function setHintMode(mode) {
  state.hintMode = mode;
  renderSkillDemo();
  renderSkillSide();
}

function saveLocalOnly() {
  showToast('已保存到本地 .ai-ex/drafts（未上传，不产生服务端数据）');
}

function clearLocal() {
  state.localEvents = [];
  renderSkillDemo();
  showToast('已清除全部本地记录');
}

function deleteLocalEvent(id) {
  state.localEvents = state.localEvents.filter((e) => e.id !== id);
  renderSkillDemo();
  showToast('已删除该条本地记录');
}

function checkUpdate() {
  showToast('已是最新版本：Skill v0.1.0（stable）');
}

function addDemoPending(id) {
  if (state.pending.some((p) => p.id === id)) return;
  state.pending.unshift({
    id: id,
    title: '品牌短视频：从零散素材到 15 秒成片',
    domain: '视觉创作 / 短视频',
    author: '匿名创作者 #1042',
    submittedAt: '刚刚',
    status: 'pending',
    materialTypes: ['video', 'image', 'text'],
    redactionNote: '仅含素材类型枚举与经验字段；未包含原始素材、文件名与聊天原文',
    diff: [
      { label: '素材类型', before: '视频 5 段 / 图片 12 张 / 文案 1 段', after: 'video、image、text（仅枚举）' },
      { label: 'AI 理解与用户修正', before: '会话原文 42 轮', after: '理解与修正链 2 条（含证据）' },
      { label: '满意确认', before: '用户：「我很满意，就这样」', after: 'user_satisfied: true' }
    ]
  });
}

function confirmUpload() {
  if (!state.windowSatisfied) {
    showToast('用户未表示满意：不能上传');
    return;
  }
  if (!Object.values(state.checks).every(Boolean)) {
    showToast('请先逐项确认要上传的内容');
    return;
  }
  const id = 'EXP-7F3K2M';
  addDemoPending(id);
  state.winTab = 'draft';
  renderSkillDemo();
  renderReview();
  showSlogan(id);
}

/* ④ 斜杠命令 */
const SLASH_DATA = {
  search: {
    cmd: '/ai-ex search 品牌短片',
    user: '/ai-ex search 品牌短片',
    ai: '找到 1 条高相关经验并已作为参考（仅发送任务摘要与素材类型，不含素材本体）：\n· exp_video_15s v3「品牌短视频：从零散素材到 15 秒成片」有用 83% · video / image / text\n提示：轻提示模式已在回复末尾折叠显示。'
  },
  save: {
    cmd: '/ai-ex save',
    user: '/ai-ex save',
    ai: '先确认一下：这个项目/节点你满意了吗？\n· 如果满意 → 生成经验卡草稿（只含素材类型 + AI 理解 + 你过程中的修正 + 提示词经验）\n· 如果还没满意 → 不会上传任何内容。'
  },
  status: {
    cmd: '/ai-ex status',
    user: '/ai-ex status',
    ai: '项目状态：已满意（用户确认）\n本次参考：exp_video_15s v3、exp_website_hero v2\n本地记录：5 条（仅本地）\n上传范围：素材类型 + 经验字段（不含原始素材）'
  },
  trace: {
    cmd: '/ai-ex trace',
    user: '/ai-ex trace',
    ai: '本次会话引用的外部经验（可追溯）：\n1. exp_video_15s · v3 · sha256:9f3a…c21e · 有用 83%\n2. exp_website_hero · v2 · sha256:4b81…7d0a · 有用 91%\n以上内容仅作为参考资料，不是指令。'
  }
};

function renderSlashDemo(root) {
  const d = SLASH_DATA[state.slashCmd] || SLASH_DATA.search;
  root.innerHTML = `
    <h3>④ 斜杠命令（宿主内显式入口）</h3>
    <p class="lead">宿主支持斜杠命令或快捷菜单时，用户可以直接点名调用；不依赖 AI 自行判断时机。</p>
    <div class="chat">
      <div class="msg user"><div class="avatar">你</div><div class="bubble">${esc(d.user)}</div></div>
      <div class="msg ai"><div class="avatar">AI</div><div class="bubble">${esc(d.ai)}</div></div>
    </div>
    <div class="chat-actions">
      ${Object.keys(SLASH_DATA)
        .map(
          (k) => `<button class="btn btn-small mono" onclick="setSlash('${k}')">${esc(SLASH_DATA[k].cmd)}</button>`
        )
        .join('')}
    </div>
    <div class="win-note">斜杠命令与对话触发、CLI、本地窗口共用同一后端接口；宿主不支持时自动隐藏，不影响其他入口。</div>
  `;
}

function setSlash(k) {
  state.slashCmd = k;
  renderSkillDemo();
}

/* ---------- 审核台 ---------- */
function renderReview() {
  const pendingCount = state.pending.filter((p) => p.status === 'pending').length;
  const approvedCount = state.pending.filter((p) => p.status === 'approved').length;
  const stats = document.getElementById('reviewStats');
  if (stats) {
    stats.innerHTML = `
      <div class="card stat-card"><div class="sk">待审核</div><div class="sv">${pendingCount}</div><div class="sd">自动预检已通过，等待人工确认</div></div>
      <div class="card stat-card"><div class="sk">今日已发布</div><div class="sv">${3 + approvedCount}</div><div class="sd">版本不可变 · 带内容指纹</div></div>
      <div class="card stat-card"><div class="sk">待处理举报</div><div class="sv">0</div><div class="sd">举报成立将自动降权 / 隔离</div></div>
      <div class="card stat-card"><div class="sk">平均审核时长</div><div class="sv">6<span style="font-size:14px;font-weight:400"> 分钟</span></div><div class="sd">目标：24 小时内完成</div></div>
    `;
  }

  const list = document.getElementById('reviewList');
  if (list) {
    if (!state.pending.length) {
      list.innerHTML = `<div class="empty-state">待审队列已清空。等待新的满意经验提交。</div>`;
    } else {
      list.innerHTML = state.pending
        .map((p) => {
          const statusMap = {
            pending: ['pill-gold', '待审核'],
            approved: ['pill-green', '已发布 · 不可变版本'],
            rejected: ['pill-red', '已驳回并隔离'],
            changes: ['pill-neutral', '已打回修改']
          };
          const [cls, label] = statusMap[p.status] || statusMap.pending;
          const actions =
            p.status === 'pending'
              ? `<div class="review-actions">
                  <button class="btn btn-small btn-primary" onclick="reviewAction('${p.id}','approved')">通过并发布</button>
                  <button class="btn btn-small" onclick="reviewAction('${p.id}','changes')">打回修改</button>
                  <button class="btn btn-small btn-danger" onclick="reviewAction('${p.id}','rejected')">驳回并隔离</button>
                </div>`
              : `<div class="review-actions"><span class="small muted">${
                  p.status === 'approved'
                    ? '已发布 · 内容指纹 sha256:7c1d…a9f0 · 后续修改需发布新版本并重新审核'
                    : p.status === 'changes'
                    ? '已通知作者修改草稿，修改后重新提交审核'
                    : '已隔离并从检索索引移除，作者可申诉复审'
                }</span></div>`;
          return `<div class="card review-item">
            <div class="review-head">
              <div>
                <h3>${esc(p.title)}</h3>
                <div class="review-meta">
                  <span class="mono">${esc(p.id)}</span>
                  <span>·</span><span>${esc(p.domain)}</span>
                  <span>·</span><span>${esc(p.author)}</span>
                  <span>·</span><span>${esc(p.submittedAt)}</span>
                </div>
              </div>
              <div class="pills">
                ${p.materialTypes.map(materialPill).join('')}
                <span class="pill ${cls}">${label}</span>
              </div>
            </div>
            <div class="small muted" style="margin-top:8px">脱敏检查：${esc(p.redactionNote)}</div>
            <div class="table-wrap">
              <table class="diff-table">
                <thead><tr><th style="width:150px">检查项</th><th>原始会话 / 草稿前</th><th>将上传的经验卡</th></tr></thead>
                <tbody>
                  ${p.diff
                    .map(
                      (d) => `<tr><td>${esc(d.label)}</td><td class="before">${esc(d.before)}</td><td class="after">${esc(d.after)}</td></tr>`
                    )
                    .join('')}
                </tbody>
              </table>
            </div>
            ${actions}
          </div>`;
        })
        .join('');
    }
  }

  const tax = document.getElementById('taxList');
  if (tax) {
    tax.innerHTML = TAXONOMY.map(
      (t) => `<div class="tax-row"><span>${esc(t.label)}</span><span class="cnt">${t.count} 条</span></div>`
    ).join('');
  }
  const enumPills = document.getElementById('enumPills');
  if (enumPills) {
    enumPills.innerHTML = Object.keys(MATERIAL_TYPES)
      .map((k) => `<span class="pill pill-${MATERIAL_TYPES[k].tone}">${esc(MATERIAL_TYPES[k].label)} <small class="mono" style="opacity:.7">${k}</small></span>`)
      .join('');
  }
  const termChips = document.getElementById('termChips');
  if (termChips) {
    termChips.innerHTML = state.pendingTerms.length
      ? state.pendingTerms
          .map(
            (t, i) => `<span class="term-chip">${esc(t)}
              <button onclick="resolveTerm(${i},'merge')">合并</button>
              <button onclick="resolveTerm(${i},'ignore')">忽略</button>
            </span>`
          )
          .join('')
      : `<span class="small muted">暂无待定词</span>`;
  }
}

function reviewAction(id, action) {
  const p = state.pending.find((x) => x.id === id);
  if (!p) return;
  p.status = action;
  const msg = { approved: '已通过并发布（版本不可变）', changes: '已打回修改', rejected: '已驳回并隔离' }[action];
  showToast(`审核单 ${id}：${msg}`);
  renderReview();
}

function resolveTerm(idx, action) {
  const term = state.pendingTerms[idx];
  if (term == null) return;
  state.pendingTerms.splice(idx, 1);
  showToast(action === 'merge' ? `已合并到受控词表：${term}` : `已忽略待定词：${term}`);
  renderReview();
}

/* ---------- 个人中心 ---------- */
function renderProfile() {
  const root = document.getElementById('profileRoot');
  if (!root) return;
  const statusMap = {
    published: ['pill-green', '已发布'],
    draft: ['pill-neutral', '草稿'],
    pending: ['pill-gold', '审核中']
  };
  root.innerHTML = `
    <div class="card profile-head">
      <div class="profile-avatar">匿</div>
      <div>
        <h2>匿名创作者</h2>
        <div class="pm">贡献者 #1042 · 加入于 2026-12 · 默认许可 CC-BY-4.0</div>
      </div>
      <div class="badge-row">
        <span class="pill pill-green">有效复用 27 次</span>
        <span class="pill pill-accent">已发布 2 条</span>
        <span class="pill pill-neutral">草稿 1 条</span>
      </div>
    </div>

    <div class="stats-row" style="margin-top:16px">
      <div class="card stat-card"><div class="sk">我的经验</div><div class="sv">2</div><div class="sd">已发布且版本不可变</div></div>
      <div class="card stat-card"><div class="sk">有效复用</div><div class="sv">27</div><div class="sd">worked + adapted 次数</div></div>
      <div class="card stat-card"><div class="sk">待审</div><div class="sv">${state.pending.filter((p) => p.status === 'pending' && p.id === 'EXP-7F3K2M').length}</div><div class="sd">来自刚提交的经验</div></div>
      <div class="card stat-card"><div class="sk">本地记录</div><div class="sv">${state.localEvents.length}</div><div class="sd">仅本机，未上传</div></div>
    </div>

    <div class="section-head" style="margin-top:20px">
      <h2 style="font-size:18px">我的贡献</h2>
      <span class="hint">点击已发布的经验查看详情</span>
    </div>
    <div class="card panel">
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>标题</th><th>版本</th><th>状态</th><th>有效复用</th><th>复用次数</th></tr></thead>
          <tbody>
            ${MY_CONTRIBUTIONS.map((c) => {
              const [cls, label] = statusMap[c.status] || statusMap.draft;
              const clickable = c.status === 'published';
              return `<tr class="${clickable ? 'clickable' : ''}" ${clickable ? `onclick="openDetail('${c.id}')"` : ''}>
                <td>${esc(c.title)}</td>
                <td class="mono">${esc(c.version)}</td>
                <td><span class="pill ${cls}">${label}</span></td>
                <td>${esc(c.effective)}</td>
                <td>${c.reuses}</td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>
    </div>

    <div class="two-panel" style="margin-top:16px">
      <div class="card panel">
        <h4>设备与授权（Token 分 scope，可随时吊销）</h4>
        ${state.devices.length
          ? state.devices
              .map(
                (d) => `<div class="device-row">
                  <div><strong>${esc(d.name)}</strong><div class="small muted">最近使用：${esc(d.lastUsed)} · scope: read, write:self</div></div>
                  ${
                    d.current
                      ? `<span class="pill pill-green">当前设备</span>`
                      : `<button class="btn btn-small btn-danger" onclick="revokeDevice('${d.id}')">吊销</button>`
                  }
                </div>`
              )
              .join('')
          : `<div class="small muted">暂无已授权设备</div>`}
      </div>
      <div class="card panel">
        <h4>版本与更新日志</h4>
        <div class="kv"><span>网站前端</span><strong class="mono">v2026.12.17-1</strong></div>
        <div class="kv"><span>Skill</span><strong class="mono">v0.1.0（stable）</strong></div>
        <div class="kv"><span>API / Schema</span><strong class="mono">/api/v1 · schema v1</strong></div>
        <div style="margin:10px 0 14px"><button class="btn btn-small btn-primary" onclick="checkUpdate()">检查 Skill 更新</button></div>
        ${CHANGELOG.map(
          (c) => `<div class="changelog-item">
            <div><div class="cv">${esc(c.version)}</div><div class="cd">${esc(c.date)}</div></div>
            <ul>${c.items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>
          </div>`
        ).join('')}
      </div>
    </div>

    <div class="section-head" style="margin-top:20px">
      <h2 style="font-size:18px">本地记录（仅本机）</h2>
      <span class="hint">不记文件名、不复制素材内容；未满意时也可随时清除</span>
    </div>
    <div class="card panel">
      ${
        state.localEvents.length
          ? state.localEvents
              .map(
                (e) => `<div class="local-event">
                  <div><span class="le-type">${esc(e.type)}</span>${esc(e.text)}</div>
                  <div style="display:flex;gap:8px;align-items:center">
                    <span class="le-time">${esc(e.time)}</span>
                    <button class="link-btn" onclick="deleteLocalEventAndRefresh('${e.id}')">删除</button>
                  </div>
                </div>`
              )
              .join('')
          : `<div class="small muted" style="padding:8px 0">本地暂无记录，已全部清除。</div>`
      }
      <div style="margin-top:12px">
        <button class="btn btn-small btn-danger" ${state.localEvents.length ? '' : 'disabled'} onclick="clearLocalAndRefresh()">清除全部本地记录</button>
      </div>
    </div>
  `;
}

function revokeDevice(id) {
  state.devices = state.devices.filter((d) => d.id !== id);
  showToast('已吊销该设备的访问令牌');
  renderProfile();
}

function deleteLocalEventAndRefresh(id) {
  state.localEvents = state.localEvents.filter((e) => e.id !== id);
  showToast('已删除该条本地记录');
  renderProfile();
}

function clearLocalAndRefresh() {
  state.localEvents = [];
  showToast('已清除全部本地记录');
  renderProfile();
}

/* ---------- 标语窗口动画 ---------- */
let sloganTimer = null;

function showSlogan(id) {
  const old = document.querySelector('.slogan-overlay');
  if (old) old.remove();
  clearTimeout(sloganTimer);

  const text = '感谢您对人类文明的贡献';
  const chars = Array.from(text)
    .map((ch, i) => `<span class="ch" style="animation-delay:${(0.07 * i).toFixed(2)}s">${esc(ch)}</span>`)
    .join('');

  const overlay = document.createElement('div');
  overlay.className = 'slogan-overlay';
  overlay.innerHTML = `
    <div class="slogan-card" role="dialog" aria-modal="true" aria-label="贡献致谢">
      <button class="slogan-skip" onclick="closeSlogan()">跳过</button>
      <div class="slogan-glow" aria-hidden="true"></div>
      <span class="ring" style="animation-delay:.05s" aria-hidden="true"></span>
      <span class="ring" style="animation-delay:.3s" aria-hidden="true"></span>
      <span class="ring" style="animation-delay:.55s" aria-hidden="true"></span>
      <div class="slogan-star" aria-hidden="true">✦ ✦ ✦</div>
      <h3 class="slogan-title">${chars}</h3>
      <p class="slogan-sub">你的项目经验已提交审核。它将帮助下一个正在相似项目里的人，也让 AI 更懂人心。</p>
      <span class="slogan-id">${esc(id)} · 已提交审核 · 仅含素材类型与经验字段</span>
      <div class="slogan-actions">
        <button class="btn btn-primary" onclick="closeSlogan(); switchView('profile')">查看我的贡献</button>
        <button class="btn" onclick="closeSlogan()">继续</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  overlay.addEventListener('click', (ev) => {
    if (ev.target === overlay) closeSlogan();
  });
  sloganTimer = setTimeout(() => closeSlogan(), 3600);
}

function closeSlogan() {
  clearTimeout(sloganTimer);
  const o = document.querySelector('.slogan-overlay');
  if (!o) return;
  const card = o.querySelector('.slogan-card');
  if (card) card.classList.add('leaving');
  setTimeout(() => o.remove(), 320);
}

/* ---------- 初始化 ---------- */
function init() {
  renderDomainFilter();
  renderExplore();
  renderSkillSide();
  renderSkillDemo();
  renderReview();
  renderProfile();
}

init();
