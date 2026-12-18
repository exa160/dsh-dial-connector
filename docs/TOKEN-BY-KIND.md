# 实施计划：token 分类明细（tokens.byKind）+ 空白会话过滤

> 日期：2026-12-08
> 状态：**已实现并生效**（当前插件 v0.10.0；字段口径不变，载体为 dial 协议 v2）
> 来源整合：本项目两个分析会话 + 总决策建议
>
> - **分析 1** = 会话 `session-2101a070`（最新，2026-12-08 20:44 止，标题「检查：REQUIREMENTS-token-by-kind.md」）
> - **分析 2** = 会话 `session-45b2fa0a`（第二新，2026-12-08 20:09 止，同题）
> - **总决策**：主引分析 2；分析 1 仅作补充；若只能引用一份，引用分析 2。
>
> 两份分析方向一致：DSH 已有 `contextBreakdown` 三桶投影，插件侧成本低；`source`
> 实际只能是 `estimated` / `unknown`；`tools` 只含 schema，tool result 落进
> `conversation`；hello 加 caps；空白会话过滤放在 slice 前。本文档把这些共同结论
> 与裁决后的分歧项固化为施工口径。所有宿主侧事实均已在
> `dsh 0.2.3-alpha.4` 安装源码中逐条复核（见附录 A）。

---

## 1. 裁决记录（争议点 → 最终口径）

| 争议点 | 分析 1 | 分析 2 | **裁决（施工口径）** |
|---|---|---|---|
| `other` / `total` 口径 | `other = max(0, pressure − 三项)`，`total = pressure` | `other = 0`，`total = 三项和` | **采分析 2**。分析 1 在「三项和 > pressure」时四项和 ≠ total，数学不闭环；把「估算器低估残差」塞进 other 会误导固件图例。需求 2.1 约束 1（四项和 = total）以分析 2 为准成立 |
| 与 `pressureTokens` 的一致性 | 强行 `total == pressure` | 如实承认系统性偏离，`source: estimated` | **采分析 2**。需求 2.1 约束 2 本来就允许不一致：固件以 `byKind.total` 为准、不告警。投影源码注释原文："present these as approximations of composition, **never as a total**" |
| 空白会话过滤 | 主要用 `blank`，过滤放在 slice 前 | 三条件：blank + 无折叠标题 + 无 agent 活动；缓存未命中视为可见 | **采分析 2 的三条件**，并叠加分析 1 的「过滤前置于 `slice(0, sessionsShown)`」。只按 blank 会误伤「手工命名过的空会话」和「首条消息已排队但 turn 未启动」的会话（agent.ts 中 `turn/start` 先于首条 `user/message` 落日志，已复核） |
| 降级/冷会话形状 | 有提，不如分析 2 细 | 统一形状：四字段 `null`、`total: null`、`source: "unknown"` | **采分析 2**。固件解析端永远拿到同一形状 |
| SSE / caps | 提了 SSE hello 帧同步，发现 sse.js:5 注释 bug | 提了 REST + SSE hello caps | **两者都采**：caps 进 REST hello 与 SSE hello 帧；顺手修 sse.js:5 注释（声称有 `tokens` 帧，实际从未发出） |
| 接口最小化 | 0 新接口、2 新字段 | 同样，且明确不做列表行 byKind、byKindVersion | **一致**：0 新路由、0 新配置、0 新服务注入；不做 `byKindVersion`（YAGNI，将来语义调整时在 caps 里带版本即可）；列表行不加 byKind（列表只有 `tokenMeter.contextPressure()` 廉价读，无投影） |

**明确不采纳**：分析 1 的 `other = pressure 残差` / `total = pressure` 方案，除非固件侧
明确接受「other 表示估算器未归因残差」并处理三项和大于 pressure 时四项和 ≠ total 的
问题。该方案能保证环填满，但语义不纯、有边界漏洞。

---

## 2. 最终接口语义（回传固件侧的确认口径）

### 2.1 `SessionDetail.tokens.byKind`（新增，纯增量）

```json
"byKind": {
  "system": 1000,
  "tools": 5000,
  "conversation": 2000,
  "other": 0,
  "total": 8000,
  "source": "estimated"
}
```

| 字段 | 口径 |
|---|---|
| `system` | 宿主投影 `contextBreakdown.systemTokens`：存活的非空 system/message 节点的启发式 token 定价 |
| `tools` | `contextBreakdown.toolsTokens`：**仅最新 request/header 里的工具 schema**。tool_call 参数与 tool result 是表面节点，归 `conversation`（需求 2.2 期望归 tools，与 DSH 实际分桶不符，按需求 2.2「以插件定义为准」条款回传确认） |
| `conversation` | `contextBreakdown.messageTokens`：其余全部可见表面节点（user / assistant / tool result / developer）。reasoning、附件、图片也在此桶（需求 2.2 期望归 other，同样回传确认） |
| `other` | **恒为 0**：三桶在估计器里穷尽全部表面内容，没有残差桶。`0` 是诚实值，不是「拿不到」 |
| `total` | `system + tools + conversation`。**与 `pressureTokens` 系统性偏离（方向为低估）**：三桶是固定密度启发式（约 4 字符/token），对中文与 JSON schema 系统性低估；`pressureTokens` 是 provider 实报。**固件验收不要按「色带填满压力环」**；四段色带之和明显小于压力环已填充段属预期 |
| `source` | 只会出现 `estimated`（本投影为启发式）或 `unknown`（降级）。**永远不会有 `provider`**：DSH 的 token 投影没有 provider 级内容分类，固件不要为它等待 |

### 2.2 统一降级形状

投影缺失（理论上不存在的旧版本）或冷会话装配失败（`degraded: true`）时：

```json
"byKind": { "system": null, "tools": null, "conversation": null, "other": null, "total": null, "source": "unknown" }
```

固件对 `unknown` 退回当前单一进度环；解析端永远拿到同一形状。

### 2.3 `hello` 能力标记（仅 SSE `hello` 帧承载）

能力标记由 SSE `hello` 帧的 `caps` 承载（**没有** REST hello 端点）：

```json
{ "proto": 2, "caps": ["…", "tokens.byKind", "…"] }
```

`proto` 恒为 **2**。`caps` 缺失时固件视为不支持。

### 2.4 空白会话过滤（列表行的唯一出口）

`views.list()` 是列表行（SSE `hello` / `list` 帧的 `normal[]`/`unread[]` 两组）的唯一出口，
改一处两帧同时生效。隐藏一个会话当且仅当三条件同时成立：

1. `blank === true`（从未有 `turn/start`）——live 会话用同步的
   `sessionQuery.getListMetadata(session)`；冷会话用
   `sessionProjectionCache.cachedSnapshot(header, ['sessionListMetadata'])`（零 IO 表读）；
2. 无折叠标题（`readTitleSnapshots` 返回 `title === undefined`）——保护手工命名过的空会话；
3. 无 agent 活动（agent 不存在，或非 running 且 inbox 为空）——保护首条消息已排队、
   turn 未启动的会话。

其余规则：

- **过滤放在 `slice(0, sessionsShown)` 之前**（分析 1 补充点），否则 16 格会被空白会话
  占掉或留空洞；
- 缓存未命中 / 读取失败 → 视为可见（与宿主 Web GUI 列表 "unknown and visible" 策略一致，
  宁多显不误藏）；
- 标题批读只对 blank 候选做（通常 0–2 条），不扩大到全 corpus；
- `detail(<id>)` 仍正常应答被过滤会话（不 404），避免「列表帧与详情请求之间会话已启动」
  的竞态，也避免「列表选不中但 id 有效却 404」的语义分裂；
- `serviceSurface` 断言补 `sessionQuery.getListMetadata`；`sessionProjectionCache` 用
  `ctx.get()` 软取，不进 `inject`。

---

## 3. 当前实现位置

| 文件 | 职责 |
|---|---|
| `dsh-dial-connector/src/views.js` | `byKind` 组装（读 `values.contextBreakdown`）；统一 unknown 形状；降级详情带 unknown byKind；三条件空白过滤（前置 slice） |
| `dsh-dial-connector/src/util.js` | `DIAL_CAPS` 常量（含 `tokens.byKind`）；只有 SSE `hello` 帧一处用 |
| `dsh-dial-connector/src/sse.js` | `hello` 帧携带 `caps`（成功与降级两路） |
| `.smoke/harness.mjs` | 断言：byKind 映射与 total 一致性、降级/缺失 → unknown 全 null、`hello` 帧 caps、三条件过滤、缓存未命中可见、**过滤前置于 slice**（独立场景，sessionsShown=3 + 3 个隐藏会话占据最前） |

**不做**：新路由、新配置项、新服务注入、`byKindVersion`、列表行 byKind、SSE `tokens`
帧、任何 DSH 宿主侧改动（若将来要「tool result 归 tools」，唯一干净路径是给
`contextBreakdown` 加第四桶并升 stateVersion，属 dsh 侧改动，单独立项）。

---

## 4. 验证计划

冒烟脚本与运行方式见 `.smoke/README.md`（与本能力相关的是 `harness.mjs` 的
byKind / caps / 过滤场景）。

1. 需求验收标准 1–5 逐条对照（见 REQUIREMENTS §5），其中：
   - 第 1 条：活动会话 byKind 四分类为整数、total = 四项和；
   - 第 2 条：冷会话（tokens null）不要求 byKind —— 本实现仍给出统一 unknown 形状，超额满足；
   - 第 3 条：unknown 时四分类全 null；
   - 第 4 条：hello caps 含 `tokens.byKind`；
   - 第 5 条：usage / pressure 值与改动前一致（不动原字段）。
2. 真机联调：`dsh web --host <局域网IP>` 后固件走配对 → `hello` 帧读 caps → 详情读 byKind
   （M5Dial 详情页已消费 byKind 并渲染三段色环）。

---

## 附录 A：宿主源码复核记录（dsh 0.2.3-alpha.4）

| 事实 | 出处 |
|---|---|
| `ContextBreakdownProjection = { systemTokens, toolsTokens, messageTokens }`，均为非负整数；注释明示三桶为固定密度启发式、**绝不作为总量** | `@deepseek-ai/dsh-token-meter/src/projection.ts`、`src/breakdown-projection.ts` |
| `sessionListMetadata = { blank, lastPromptAt }`；`blank` 初值 true，遇首个 `turn/start` 转 false | `@deepseek-ai/dsh-session-query/src/list-metadata.ts` |
| `sessionQuery.getListMetadata(session)` 同步读 | `@deepseek-ai/dsh-session-query/src/index.ts:149` |
| 冷行缓存未命中 → `blank: metadata?.blank ?? false`，注释原文 "A large, metadata-less, or inaccessible cache miss remains unknown and visible" | `@deepseek-ai/dsh-api-session-controller/src/list.ts`（summarizeCold） |
| `sessionProjectionCache.cachedSnapshot(header, keys)` 为零 IO 表读，按 lifecycle identity 匹配 | `@deepseek-ai/dsh-session-projection-cache/src/index.ts:163` |
| `turn/start` 先于首条 `user/message` 落日志（排队中的首条消息会使会话 `blank` 仍为 true → 必须 agent 活动守卫） | `@deepseek-ai/dsh-agent-loop/src/agent.ts`（turn() 先 append turn/start，decision.messages 后 append） |
| `contextBreakdown` 为 summary-excluded（类型标记），但 `observeSession(id, {projectionMode:'all'})` 照常返回 | `@deepseek-ai/dsh-session-projection/src/types.ts` |
