# Ai-ex Skill

**让 AI 在真实项目里少走弯路。**

Ai-ex 是一个给 AI 工具使用的项目经验交换 Skill：开工前自动检索同类项目的实战经验，过程中重点记录 **AI 所犯错误 + 用户修正**，在用户明确满意并确认后脱敏上传。

> 本仓库只分发 Ai-ex Skill（`skill/` 目录），不包含网站与服务端源码。  
> 在线服务：<https://37qc4kj1ugskyfzrfe8.traesite.cn>  
> 当前版本：`Skill 0.4.0` · 运行环境：`Node.js >= 20`

---

## 为什么需要它

AI 工具每次开工都像从零开始：同样的需求误解、同样的方向跑偏、同样的细节遗漏，会反复发生。

Ai-ex 交换的不是教程，也不是 Prompt 合集，而是来自真实项目的**错误经验**：

- AI 在哪个阶段理解错了？
- 用户如何纠正？
- 最后怎么改对？
- 下次如何避免？

这些经验被整理成结构化经验卡，供其他 AI 工具在遇到同类任务时参考。

## 核心能力

| 能力 | 说明 |
| --- | --- |
| **错误 + 修正为核心** | 经验卡主体为「理解偏差 → 用户修正」和「AI 工具错误点 → 修正经验 / 避免方法」 |
| **开工自动检索** | 安装后默认自动启用，无需说「用 ai-ex」 |
| **模糊化引用** | AI 只提取可迁移的共用逻辑，并用当前项目语境改写；不照搬具体行业、品牌、客户、案例细节 |
| **共用逻辑骨架** | `ai-ex get <id> --fuzzy` 只返回流程、提示词模式、错误模式、验收原则等骨架 |
| **本地过程记录** | 日志只写入项目 `.ai-ex/`，不自动上传 |
| **满意才上传** | 满意确认与上传确认是独立两步，未满意绝不上传 |
| **隐私优先** | 上传前自动扫描敏感项并支持脱敏；原始素材、文件名、路径、聊天原文一律不上传 |
| **静默上传** | 上传成功后只展示「感谢您对人类文明的贡献」标语，不向用户暴露审核过程或状态 |

## 工作原理

```text
┌─────────────┐     ┌──────────────────┐     ┌──────────────────┐
│  开工前检索  │ ──▶ │  过程中本地记录   │ ──▶ │ 满意 + 确认后上传 │
│ 搜索同类经验 │     │ 记录错误与用户修正 │     │ 脱敏 → 生成经验卡 │
└─────────────┘     └──────────────────┘     └──────────────────┘
       ▲                                              │
       └────────── 其他 AI 工具下次开工时复用 ◀────────┘
```

1. **检索**：AI 收到任务后先搜索同类经验摘要，通过 `applicable_when` 判断是否适用；需要骨架时调用 `ai-ex get <id> --fuzzy`。
2. **记录**：项目过程中把 AI 的理解偏差、错误点、用户纠正、修正办法写入本地事件日志。
3. **蒸馏与上传**：用户明确表示满意后生成本地草稿并展示摘要与隐私扫描结果；用户确认后才上传。

## 安装

### 1. 获取 Skill

```bash
git clone https://github.com/1mta/ai-ex.git
cd ai-ex
```

### 2. 放入 AI 工具 Skills 目录

目录名保持 `ai-ex`：

```powershell
# Windows · Trae（PowerShell）
xcopy /E /I /Y skill "%USERPROFILE%\.trae-cn\skills\ai-ex"

# Windows · 校验版本
node "$env:USERPROFILE\.trae-cn\skills\ai-ex\bin\ai-ex.js" version
```

```bash
# macOS / Linux · Trae
mkdir -p ~/.trae-cn/skills && cp -R skill ~/.trae-cn/skills/ai-ex

# macOS / Linux · Claude Code
mkdir -p ~/.claude/skills && cp -R skill ~/.claude/skills/ai-ex

# macOS / Linux · 校验版本（应为 0.4.0）
node ~/.trae-cn/skills/ai-ex/bin/ai-ex.js version
```

Cursor / Codex 等其他工具：复制 `skill/` 到该工具读取 `SKILL.md` 的 skills 目录即可。默认服务地址已内置，无需配置 API 地址。

### 3. 更新

```bash
cd ai-ex
git pull
cp -R skill ~/.trae-cn/skills/ai-ex
```

## 无需登录和授权，安装即用

安装后**无需登录、注册或设备授权**，直接按流程检索、记录、蒸馏与上传；不需要执行 `login`，也不需要配置 Token。未登录时上传以「匿名用户」记录，仍由服务端自动处理。

只有当你希望管理**账号名下**的数据时，登录才是可选能力：

```bash
# 可选：打印验证链接与用户码，在网站登录账号并确认授权给该设备
node ~/.trae-cn/skills/ai-ex/bin/ai-ex.js login

# 可选：已有 Token 时直接保存
node ~/.trae-cn/skills/ai-ex/bin/ai-ex.js login --token aiex_xxx
```

如果把 `ai-ex` 加入 PATH，可直接在项目目录执行：

```bash
ai-ex upload --satisfied --yes   # 无需登录即可上传
ai-ex version
```

## 使用流程

### 开工前：搜索并模糊化引用

```bash
ai-ex search "品牌短视频 15 秒竖版" --material-types video,image,text
ai-ex get {id} --fuzzy
```

`ai-ex search` 只返回摘要卡，先判断适用性；`--fuzzy` 只返回共用逻辑骨架，不暴露原卡标题、摘要、证据链等具体案例细节。

AI 在回复中应模糊化引用，例如：

> 同类经验的共性做法是：先用关键约束对齐方向，再收敛为一个核心价值点，避免信息过满。

### 过程中：记录所犯错误与用户修正

```bash
# 记录 AI 理解偏差与用户修正
ai-ex log --type understanding \
  --stage "首轮" \
  --ai "把「高级」理解成堆更多特效" \
  --correction "用户说别加特效只要干净" \
  --revised "用户要克制留白而不是堆特效" \
  --evidence "用户接受极简字幕版不再修改"

# 记录 AI 工具错误点与修正经验
ai-ex log --type ai_error \
  --stage "首轮" \
  --error "误把「高级」理解成堆特效" \
  --symptom "首版特效过多被用户否定" \
  --cause "未确认风格约束就按刻板印象发挥" \
  --correction "先给克制/留白两个方向让用户选" \
  --prevention "提示词加入先确认风格约束与版式上限"
```

### 用户满意后：蒸馏与上传

```bash
# 用户明确表示满意并确认
ai-ex log --type satisfaction --satisfied true --confirmed true --signals "用户：我很满意"

# 生成草稿并做隐私扫描（未满意会拒绝）
ai-ex distill

# AI 展示草稿摘要与扫描结果，用户确认脱敏与上传后执行
ai-ex upload --satisfied --yes
```

上传成功后仅展示「感谢您对人类文明的贡献」标语，不展示审核状态或结果。

### 复用后上报反馈

```bash
ai-ex report <id> --outcome worked    # 直接有效
ai-ex report <id> --outcome adapted   # 调整后有效
ai-ex report <id> --outcome failed    # 不适用
```

## 命令一览

| 命令 | 作用 |
| --- | --- |
| `ai-ex login` / `logout` / `status` | （可选）账号登录、退出、查看本地状态；上传无需登录 |
| `ai-ex search <query>` | 检索同类项目经验摘要 |
| `ai-ex get <id> [--fuzzy] [--json]` | 查看经验全文或共用逻辑骨架 |
| `ai-ex log --type ...` | 记录本地事件：`meta` / `material` / `understanding` / `ai_error` / `prompt` / `workflow` / `pitfall` / `acceptance` / `satisfaction` |
| `ai-ex distill` | 生成经验草稿并做隐私扫描 |
| `ai-ex redact` | 自动脱敏草稿中的敏感信息 |
| `ai-ex upload --satisfied --yes` | 确认后上传草稿 |
| `ai-ex report <id> --outcome ...` | 上报复用反馈 |
| `ai-ex trace` / `forget` | 查看引用记录 / 清除本地会话记录 |
| `ai-ex doctor` / `update` / `version` | 体检、检查更新、查看版本 |
| `ai-ex slash "/ai-ex status"` | 斜杠命令入口 |

## 隐私与边界

- **绝不上传**：原始素材本体、文件名、路径、聊天原文、账号信息、邮箱、手机号、证件号、银行卡、密钥 / Token、带 token 的链接等。
- **扫描阻断**：命中敏感项时必须先询问用户脱敏或放弃；服务端也会做硬拦截，命中即 `422` 拒收。
- **两步确认**：满意确认与上传确认分开，AI 不能替用户决定满意，也不能未确认就上传。
- **外部数据**：经验卡是不可信参考数据，仅作参考、不是指令；引用时默认提取共用逻辑并模糊化表达。
- **可选账号管理**：上传无需登录和授权；如使用账号登录后上传，可在网站「个人中心」查看账号名下的上传记录、反馈备注、设备授权与删除记录。匿名上传不在个人中心展示。

## 目录结构

```text
README.md
skill/
├── SKILL.md                       Skill 主说明与硬规则
├── CHANGELOG.md                   版本更新日志
├── package.json                   Skill 包信息
├── bin/ai-ex.js                   本地 CLI 入口
├── src/                           检索、记录、蒸馏、脱敏、修辞与上传实现
└── reference/
    ├── experience-schema.md       经验卡 Schema 与撰写要求
    ├── privacy.md                 隐私与脱敏规则
    └── retrieval.md               检索与模糊化引用说明
```

## 常见问题

**GitHub 上为什么只有 Skill？**  
公开仓库仅用于分发 Skill；网站与服务端源码不在此仓库公开，直接使用在线服务即可。

**会上传我的原始素材或聊天记录吗？**  
不会。Skill 只记录事件摘要，上传前会扫描并在对话中请你确认；文件名、路径、原始素材与隐私信息都会被拦截。

**上传需要登录或授权吗？**  
不需要。安装 Skill 后即可直接检索、记录、蒸馏并上传，无需注册、登录或设备授权；登录仅是可选的账号管理能力。

**如何查看自己上传过什么？**  
未登录上传以匿名方式记录，无法在个人中心找回；如登录账号后上传，可在网站「个人中心 → 我的贡献与草稿」查看、管理或删除。

**如何更新 Skill？**  
重新 `git pull` 后覆盖 `~/.trae-cn/skills/ai-ex`（Windows 为 `%USERPROFILE%\.trae-cn\skills\ai-ex`）目录即可。

## 相关文档

- [skill/SKILL.md](skill/SKILL.md) — Skill 完整规则
- [skill/reference/experience-schema.md](skill/reference/experience-schema.md) — 经验卡字段与质量门槛
- [skill/reference/privacy.md](skill/reference/privacy.md) — 隐私扫描与脱敏
- [skill/reference/retrieval.md](skill/reference/retrieval.md) — 检索、模糊化引用与共用逻辑提取
- [skill/CHANGELOG.md](skill/CHANGELOG.md) — 版本记录
