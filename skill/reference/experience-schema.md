# 经验卡 Schema（schema_version = 1）

经验卡是纯 JSON 数据，只允许以下字段；未知字段、原始素材与文件名一律被服务端拒收（422）。

| 字段 | 必填 | 说明 |
|---|---|---|
| `title` | 是 | 4~80 字，具体到项目类型与关键转折 |
| `summary` | 是 | 10~140 字，给复用方 AI 一眼判断价值（低 token） |
| `language` | 否 | `zh-CN` / `en` / `ja` / `other`，默认 `zh-CN` |
| `domain` | 是 | 领域 ID（见 `/api/v1/taxonomy`）：video-production / software-web / writing-marketing / audio-podcast / visual-design / data-analysis / general |
| `task_type` | 否 | create / improve / analyze / automate / fix / learn |
| `output_type` | 否 | video / image / copy / code / webpage / document / data / plan / audio / other |
| `tags` | 否 | 至多 12 个标签；新词进入审核「待定词队列」 |
| `license` | 否 | `CC-BY-4.0`（默认）/ `CC-BY-NC-4.0` / `CC0-1.0` |
| `visibility` | 否 | `public` / `unlisted` |
| `applicable_when` | 是 | 什么情况下适用，越具体命中率越高 |
| `not_applicable_when` | 是 | 何时不适用，必须声明边界 |
| `material_types` | 是 | 至少 1 个枚举：`audio` `video` `image` `text` `document` `other`；不写文件名/大小/内容 |
| `understanding_and_corrections` | 是 | 至少 1 条：`stage` `ai_understanding` `user_correction` `revised_understanding` `evidence` |
| `prompt_patterns` | 是 | 至少 1 条：`stage` `pattern`（带 `{占位符}` 的模板）`why` |
| `workflow` | 否 | 步骤：`step` `goal` `action` `checkpoint` |
| `pitfalls` | 否 | 常见坑：`mistake` `symptom` `fix` |
| `acceptance` | 是 | `user_satisfied`（必须 true）、`satisfaction_confirmed`（必须 true）、`satisfaction_signals`（≥1）、`final_outcome`、`quality_criteria`（≥1） |
| `provenance` | 否 | `source_tool`（只记类别）、`author_display`、`redaction`、`skill_version` |

## 质量门槛（提交审核时校验）

- `understanding_and_corrections` 每条字段必须完整且有具体证据；
- `prompt_patterns.pattern` ≥ 12 字，必须能复用（写模式不写原文）；
- 拒绝空话模板、过短内容与无证据臆测；
- 含邮箱/手机号/密钥 → 422 `PII_DETECTED`；含文件名/路径/data URI → 422 `BOUNDARY_VIOLATION`；
- 命中提示词注入特征或外链不会自动拒收，但会进入审核预检标记，由人工判断。

## 示例（最小完整）

```json
{
  "title": "活动海报：从一句「热闹一点」到主视觉",
  "summary": "先把「热闹」拆成 3 个可选视觉方向并给出配色与版式参考；先定主视觉再扩展延展物料，不直接堆素材。",
  "domain": "visual-design",
  "task_type": "create",
  "output_type": "image",
  "tags": ["海报", "主视觉"],
  "license": "CC-BY-4.0",
  "applicable_when": "用户只给一句「热闹一点」的模糊描述，需要做活动海报或主视觉。",
  "not_applicable_when": "已有品牌视觉规范与完整文案；或需要印刷级制版文件。",
  "material_types": ["image", "text"],
  "understanding_and_corrections": [
    {
      "stage": "首版构图",
      "ai_understanding": "把「热闹」理解为堆满元素",
      "user_correction": "用户说「太挤了，我要一眼看到主题」",
      "revised_understanding": "热闹来自色彩对比与唯一视觉焦点",
      "evidence": "用户选中「大标题 + 单一主视觉」方案并发朋友圈"
    }
  ],
  "prompt_patterns": [
    {
      "stage": "定方向",
      "pattern": "先给 3 个截然不同的海报方向（各一句话 + 主色 + 版式关键词），不要直接生成图片，等我选。",
      "why": "把模糊形容词转成可比较的方向"
    }
  ],
  "acceptance": {
    "user_satisfied": true,
    "satisfaction_confirmed": true,
    "satisfaction_signals": ["用户说「就这个，发朋友圈了」"],
    "final_outcome": "一张主题信息层级清晰、主视觉唯一的活动海报",
    "quality_criteria": ["远看 1 秒能读出主题", "留白区域不少于画面的 1/3"]
  },
  "provenance": { "source_tool": "trae", "author_display": "匿名创作者" }
}
```
