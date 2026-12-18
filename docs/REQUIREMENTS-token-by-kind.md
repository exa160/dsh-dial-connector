# 需求：token 分类明细（工具 / 系统 / 对话）

> 提出方：M5Dial 固件侧（aily Blockly 工程 `dial-dsh`）
> 接收方：dsh 侧插件（`dsh-m5dial-connecter/dsh-dial-connector`）
> 状态：**已实现并生效**（当前插件 v0.10.0；字段口径不变，载体为 dial 协议 v2）
> 插件侧正式回复见第 7 节；实现评估与裁决过程见仓库 `TOKEN-BY-KIND.md`。
> 本文档只描述需求与接口约定，不含插件实现方案。

> **载体（当前）**：`tokens.byKind` 在详情 `GET /api/dial/v1/sessions/<id>` 的 `tokens.byKind`
> （估算口径、`source` 只有 `estimated`/`unknown`、`total` 系统性低估）；能力标记
> `tokens.byKind` 只由 **SSE `hello` 帧**的 `caps` 给出（无 REST hello 端点），`proto` 恒 **2**；
> 列表**行**只有 `tokens.pressure`/`tokens.contextWindow`（未知为 `null`），不带分类明细。
> 唯一权威是 `PROTOCOL.md`。

---

## 1. 背景

M5Dial 详情页当前用一个环形进度条显示上下文占用。固件从
`GET /api/dial/v1/sessions/<id>` 的 `tokens` 字段读取数据，按 `HANDOVER.md` 5.2 节
“精确口径”渲染：

| 现有字段 | 固件用途 |
|---|---|
| `tokens.pressure.pressureTokens` | 进度环已填充部分（cyan） |
| `tokens.pressure.projectedTokens` | 进度环预估增长部分（amber） |
| `tokens.pressure.contextWindow` | 进度环满量程 |
| `tokens.usage.uncachedInputTokens` | 详情页 `in` 数字 |
| `tokens.usage.outputTokens` | 详情页 `out` 数字 |
| `tokens.usage.cacheReadTokens` / `cacheWriteTokens` | 计入 `in` 合计 |

**问题**：以上是“按缓存命中与否”切的桶，不是“按内容来源”切的桶。用户需要知道
上下文被**哪一类内容**占掉：工具定义/工具结果、系统提示、对话历史。现有字段无法
推导出这个划分，固件侧也无法自行计算（固件只拿到聚合后的数字，看不到消息内容）。

因此需要插件侧新增一组分类字段。**在字段就绪前，固件不实现该功能，也不做任何
基于现有字段的猜测性拆分。**

---

## 2. 需要的字段

在 `SessionDetail.tokens` 下新增一个对象 `byKind`。**只增字段，不改动现有字段的
含义与类型**，旧固件继续工作。

```json
{
  "tokens": {
    "usage":   { "...": "保持不变" },
    "pressure":{ "...": "保持不变" },
    "byKind": {
      "system":      1200,
      "tools":       8400,
      "conversation":2745,
      "other":          0,
      "total":      12345,
      "source": "estimated"
    }
  }
}
```

### 2.1 字段定义

| 字段 | 类型 | 必填 | 含义 |
|---|---|---|---|
| `byKind.system` | `number \| null` | 是 | 系统提示（system prompt / 指令前缀）占用的 token 数 |
| `byKind.tools` | `number \| null` | 是 | 工具相关占用：工具定义（schema）+ 工具调用结果回填到上下文的部分 |
| `byKind.conversation` | `number \| null` | 是 | 用户消息 + 助手消息正文占用的 token 数 |
| `byKind.other` | `number \| null` | 是 | 无法归入以上三类的部分（附件、图片、未知消息类型等） |
| `byKind.total` | `number \| null` | 是 | 以上四项之和，用于固件做一致性校验 |
| `byKind.source` | `"provider" \| "estimated" \| "unknown"` | 是 | 该拆分的可信度来源，见 2.3 |

约束：

1. 四项之和必须等于 `total`（允许四舍五入误差 ≤ 1 token/项）。
2. `total` 应等于 `tokens.pressure.pressureTokens`（同一锚点、同一时刻）；
   若两者不一致，固件以 `byKind.total` 为准并在屏上不做告警，插件侧请在
   `source` 中如实标注。
3. 任一字段无法给出时用 `null`，**不要用 0 冒充“没有”**。固件对 `null` 的
   处理是“该类不显示”，对 `0` 的处理是“该类确实为 0”。
4. 数值单位是 token（整数），不是字符数。

### 2.2 语义边界（需要插件确认）

以下几处归类需要在插件侧明确，固件按插件的定义渲染：

| 情形 | 期望归类 |
|---|---|
| 系统提示里的工具 schema 声明 | `tools`（若插件认为应归 `system`，请在实现时说明，固件按 `source` 展示但不区分） |
| 工具调用请求（assistant 发出的 tool_call 参数） | `tools` |
| 工具返回结果（tool result 正文） | `tools` |
| 用户消息里粘贴的大段代码 | `conversation` |
| reasoning / thinking 内容 | `other`（若计入 output 而非上下文，可置 `null`） |

### 2.3 `source` 的取值含义

| 值 | 含义 | 固件行为 |
|---|---|---|
| `provider` | Provider 直接返回了分类用量 | 正常渲染分类色带 |
| `estimated` | 插件按消息内容长度估算 | 正常渲染，但详情页标注「估算」 |
| `unknown` | 无法给出拆分 | 各字段为 `null`，固件退回当前单一进度环 |

**不要求**插件一定要做到 `provider`。如果 dsh 的 `tokenUsage` 投影本身没有分类
能力，请如实返回 `estimated` 或 `unknown`，不要为了凑数做无依据的均分。

---

## 3. 固件侧渲染状态

当前 M5Dial IDF 固件的渲染消费现状见 §6：详情页按 `byKind` 渲染三段色环
（system/tools/conversation），unknown 时退回单一压力环。

---

## 4. 兼容性

- **纯新增字段**，不改动 `usage` / `pressure` 的结构与语义，旧固件无感知。
- 能力标记由 **SSE `hello` 帧**的 `caps` 承载，便于固件判断是否期待分类数据：

  ```json
  { "proto": 2, "caps": ["…", "tokens.byKind", "…"] }
  ```

  `caps` 为可选数组，缺失时固件视为不支持，退回单一压力环。

- 若后续 `byKind` 语义需要调整，建议新增 `byKindVersion` 字段而不是改现有含义。

---

## 5. 验收标准

1. `GET /api/dial/v1/sessions/<id>` 对活动会话返回 `tokens.byKind`，四个分类
   字段为整数或 `null`，`total` 与四项之和一致。
2. 对冷会话（`tokens` 为 `null`）不要求提供 `byKind`。
3. `source` 字段如实反映可信度；`unknown` 时四个分类字段必须全为 `null`。
4. SSE `hello` 帧的 `caps` 含 `tokens.byKind`；`proto` 恒 **2**。
5. 现有字段行为不变：同一响应里 `usage` / `pressure` 的值与改动前一致。

---

## 6. 固件侧消费现状

当前 M5Dial IDF 固件（`m5dial-idf/main/ui/ui_session_detail.c` 详情页）已消费 `byKind`：
`by_kind` known 时压力环按 system/tools/conversation 三段着色（按 `by_kind.total` 占比），
unknown 时退回单一压力环。旧 Arduino 积木接口（`dsh_detail_tokens_*()`）随该固件退役，
不再作为验收对象。

---

## 7. 插件侧回复（2026-12-08，dsh 侧）

> 本节即需求 2.2「语义边界需要插件确认」的正式回复，也是验收口径的最终依据。
> 实现已交付（当前插件 v0.10.0）。

### 7.1 已交付

1. `GET /api/dial/v1/sessions/<id>` 的 `tokens.byKind` 已上线（§2 形状，纯新增字段）；
2. SSE `hello` 帧的 `caps` 含 `tokens.byKind`（无 REST hello 端点）；
3. `proto` 恒为 **2**；`usage` / `pressure` 字段与取值不变（§4 兼容性）；
4. `byKindVersion` 暂不做（需求原文为"若后续……建议新增"，YAGNI；将来语义调整时在
   `caps` 中带出版本即可）；
5. 列表隐藏"未启动的未命名会话"：当且仅当三条件同时成立——`blank`（从未有
   `turn/start`）+ 无折叠标题 + 无 agent 活动；过滤发生在 `slice(0, sessionsShown)`
   之前；投影缓存未命中的会话视为可见（与 Web GUI 一致）。被过滤会话按 id 请求详情
   仍返回 200（不 404）。

### 7.2 语义边界确认（对应 §2.2，按"以插件定义为准"条款回传）

| 情形 | 需求期望 | **插件最终定义** |
|---|---|---|
| 系统提示里的工具 schema 声明 | `tools` | DSH 中工具 schema 本就不在系统提示里，而在请求信封 → 归 `tools`（与期望一致） |
| 工具调用请求（tool_call 参数） | `tools` | **归 `conversation`**：DSH `contextBreakdown` 把表面事件统一计入 `messageTokens` |
| 工具返回结果（tool result 正文） | `tools` | **归 `conversation`**（同上）。若固件坚持拆出"工具结果"，唯一干净路径是给宿主 `contextBreakdown` 加第四桶并升 stateVersion，属 dsh 宿主侧改动，需单独立项 |
| 用户消息里粘贴的大段代码 | `conversation` | 归 `conversation`（一致） |
| reasoning / thinking 内容 | `other` | **归 `conversation`**（计入 assistant 消息正文；且已含在 `usage.outputTokens` 内） |
| 附件 / 图片 | `other` | **归 `conversation`**（按结构启发式定价） |

因此 `other` **恒为 0**：三桶在估计器里穷尽全部表面内容，没有残差桶；`0` 是诚实值，
不是"拿不到"（需求 2.1 约束 3 的 `null` 语义保留给"拿不到"的场景）。

### 7.3 `source` 与 `total` 的如实声明（对应 §2.1 约束 2、§2.3）

- `source` 只会是 `estimated` 或 `unknown`，**永远不会有 `provider`**：DSH 的 token
  投影没有 provider 级内容分类。§2.3 "不要求做到 provider、不要凑数" 已被遵守。
- `total` 为三个启发式桶之和（固定密度估算，约 4 字符/token），**与 `pressureTokens`
  系统性偏离，方向为低估**（对中文与 JSON schema 尤其明显）。宿主投影源码注释原文：
  "present these as approximations of composition, never as a total"。
- **固件验收请勿按"四段色带填满压力环"**：色带之和明显小于压力环已填充段属预期行为，
  与 §2.1 约束 2 预留的不一致处理一致（固件以 `byKind.total` 为准、屏上不告警、
  `source` 如实标注）。
- 投影缺失或冷会话降级（`degraded: true`）时返回统一形状
  `{system:null, tools:null, conversation:null, other:null, total:null, source:"unknown"}`，
  固件退回单一进度环；解析端永远拿到同一形状。

### 7.4 验收标准对照（§5）

| # | 标准 | 状态 |
|---|---|---|
| 1 | 活动会话返回 byKind，四分类为整数或 null，total 与四项和一致 | ✅ `other=0`，`total=三项和`，冒烟断言覆盖 |
| 2 | 冷会话（tokens 为 null）不要求 byKind | ✅ 超额满足：仍返回统一 unknown 形状 |
| 3 | source 如实；unknown 时四分类全 null | ✅ 只有 estimated / unknown |
| 4 | hello 的 caps 含 tokens.byKind | ✅ SSE `hello` 帧的 `caps` 承载 |
| 5 | usage / pressure 值与改动前一致 | ✅ 原字段未动 |
