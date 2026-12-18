# 会话状态事件与设备代答：设计裁决与当前口径

> 状态：**已实现并生效**；协议 dial v2（`proto = 2`）。版本沿革见 `../CHANGELOG.md`。
> 本文件记录设计裁决与当前口径；协议唯一权威是 `PROTOCOL.md`，宿主侧概览见 `HANDOVER.md` §5。
> 固件侧验收条款见 `REQUIREMENTS-session-events.md`。

---

## 1. 状态模型（当前口径）

会话状态是插件自己派生的六值集合（`SessionRow.status` 与 `SessionDetail.status`）：

```
running   → 运行中       （agent.status === 'running'，无未决交互）
question  → 待回答       （running 的细分：有未决 ask_user_question 类提问）
approval  → 待审批       （running 的细分：有未决 approval.request）
failed    → 上一轮以执行错误收尾（idle 的细分；口径 = 宿主 turn/end 的 reason.kind === 'error'）
idle      → 空闲         （有 agent、无未决交互；含"输入已进 inbox 但 driver 未被唤醒"）
cold      → 冷会话       （无 agent；= 宿主 agentAvailable === false）
```

判定表（全部 O(1)，零日志回放）：

| 状态 | 判定条件 | DSH 依据 |
|---|---|---|
| `running` | 有 agent ∧ `status === 'running'` ∧ 无未决交互 | `AgentStatus` |
| `question` | 有 agent ∧ `status === 'running'` ∧ 有未决工具提问 | 待答交互集 |
| `approval` | 有 agent ∧ `status === 'running'` ∧ 有未决审批 | 待答交互集 |
| `failed` | 有 agent ∧ 非 running ∧ 上一轮 `reason.kind === 'error'` | `turn/end` |
| `idle` | 有 agent ∧ `status === 'idle'` ∧ 上一轮非错误收尾 | `AgentStatus` + `Inbox` |
| `cold` | **无 agent**（不论 `record.live` 与否） | 宿主 `agentAvailable === false` |

关键事实：

- **`question` / `approval` 是 `running` 的细分，不是并列**：宿主在提问/审批期间 agent 状态
  仍是 `running`（提问发生在工具执行内部），`AgentStatus` 是封闭联合（只有 `idle` / `running`），
  无插件扩展点。
- 三种人类参与形态（普通提问 / 计划评审 / CUA 授权）都归入 `question`：`intent` 不进会话事件，
  日志侧无法区分。
- `failed` **只覆盖"这一轮崩了"**：`completed` / `aborted` / `blocked` / `max-tokens` /
  `interrupted` / `forked` 都不算失败；工具失败（agent 兜住继续跑）仍算 `idle`；
  下一轮 `turn/start` 清掉标记；插件重载后丢失（事件没有 backlog）。
- **固件侧必须注意**：未知 `status` 一律回退 `idle`（不要显示成离线）。
- "已完成，等你说话"没有独立状态值——它就是 `idle`。宿主日志没有"这一轮结束了"的可读状态位，
  按"接口尽可能少、状态尽可能准"的原则不单独建值。

## 2. 宿主侧事实（逐条复核，仍然有效）

### 2.1 冷会话读取不会把会话加载起来

`observeSession` 的冷读路径：`ctx.sessions.get(id)` 无 → `persistence.stat` →
`ctx.sessionData.open(id, { mode: 'read' })` 得只读副本；全程没有 `ctx.sessions.enter()`。
代价是一次磁盘读 + 首次 O(日志长度) 的投影折叠。

### 2.2 冷会话的 token 为空是设计如此

`tokenMeter.contextPressure(session)` 需要活的 `Session` 对象，且是 provider 实报——
只有真发过一次请求才有。给冷会话编一个数（哪怕用 `contextBreakdown` 估算）都是假数据。
`byKind` 走纯投影，冷会话能拿到。

### 2.3 语料排序与廉价活动读数

- `listSessions()` 按 `createdAt` 倒序，**不是按活跃时间**；宿主 `updatedAt` 的 `lastPromptAt`
  只统计人类提示 ⇒ DSH 没有"最后一条助手回复时间"的廉价读数。
- `blank`（`getListMetadata().blank`）是 O(1) 同步投影读：`blank === false` ⇔ 出现过 `turn/start`。
  插件列表的空白会话过滤在读它。

### 2.4 待答交互的宿主形态

工具审批（`ctx.approval.request()`）与工具提问/计划评审/CUA 授权（`ctx.userQuestions.ask()`）
都发生在工具执行内部 ⇒ 同一时刻至多一种阻塞态（并发的独立工具可同时挂起多个待答项，
此时设备一次只看到队首一个，答掉才露出下一个）。`tool/call.arguments` 是 JSON 字符串，需 `JSON.parse`。

## 3. 待答交互与设备代答（当前结算路径）

### 3.1 瀑布流语义与插件位置

待答交互是 Cordis **瀑布流**：监听器不调用 `next()` 就等于 veto 后续链条；`next()` 每个请求
**只能调用一次**。插件以 `{prepend: true, global: true}` 注册 `approval/request` 与
`user-questions/request`（根上下文，收到所有 agent 的作用域事件），排在 Web GUI 的远程转发器
之前，同时立即 `next()` 委托下游——**Web GUI 的卡片照常弹出**，请求同时开放给设备，
**谁先应答谁生效**。插件只接管**根会话**（`origin` 为 undefined）；subagent / side
conversation 原样委托。

### 3.2 链上"无人应答"的两条链表现不同

审批链解析 `'unavailable'`，提问链以 `NO_PROVIDER` **拒绝**——两者都只是"没人接"，不是决定，
插件都必须**继续等设备**。空答案批次不能冒充人类回答：提问链必须 reject，审批链解析
`'unavailable'`。工具调用被取消时收场方式不同：审批以 `'unavailable'` 解析，提问拒绝
（`ASK_ABORTED`）。**插件不设任何自己的超时**——没人应答就一直等，与没有插件时完全一致
（legacy `ask_user_question` 本身也没有宿主侧超时）。插件绝不掐断 dsh 本会继续等待的请求。

### 3.3 结算：owner gateway client（`$events` / `$events/result`）

dsh 0.3 的 `dsh-api-remotes` 把瀑布流转发给 gateway 的 owner 事件流（`$events`）。
插件的 `src/gateway-client.js` 以 owner Peer 打开该流：

- 首帧 `ready` 绑定 clientId；`waterfall` 帧携带待答事件；`cancel` 帧解绑 eventId。
- `src/pending.js` 的 `bindForwarded` 按 eventId 把帧绑定到本地 entry：审批按 `callId`
  （`toolName+reason` 兜底），提问按 `wait.callId`（规范化问题指纹兜底）；绑不上只 warn、**绝不猜**。
- 设备作答经 **`$events/result` 信封**（`gateway.reply(eventId, {kind:'result', value})`，
  同一 owner Peer）结算：gateway 结算后宿主瀑布流的 `next()` 自然返回设备答案，
  **浏览器投递收到 `cancel`**。
- **无回退**：entry 未绑定 eventId（流断开、事件早于插件注册、宿主未转发）或信封结算失败 →
  `'unavailable'`（HTTP 503 `{"error":"unavailable"}`）。**禁止重新引入直接 `entry.resolve`**
  （冒烟 6l 静态断言守着）。
- 答案**由宿主写进会话日志**（提问走 `ask_user_question` 的工具结果，审批走 `approval/decided`），
  Web GUI 的"已回答"卡片读的就是日志 ⇒ 设备答的和人答的 Web 端都能看到，无需 UI 改动。
  一处口径差异：宿主 **timed** 提问在超时后才被回答时 GUI 会额外写一条 `user/message`
  （`source.kind = 'user-question-reply'`）；设备作答不写这条，timed 提问的"晚到回答"
  在对话里的呈现与 GUI 略有不同（legacy 提问无此差别）。
- **连续待答（协议零变更）**：同一会话可挂多条待答；详情只投影**队首**。答完当前 `pending.key`
  后 gateway 结算使该条关闭，下一次详情 GET 的 head 自动变为下一条（key 变化）；固件据此在
  同一待答页自动前进，不跨会话跳转。一条 `questions[]` 内多问题的批量作答仍须 Web UI。

### 3.4 应答接口（当前）

设备作答只有一条路由：`POST /api/dial/v1/sessions/<id>`，体带 `kind`：

| `kind` | 请求体 | 说明 |
|---|---|---|
| `question` | `{kind:"question", key, answers:[{id, selected:[…], custom?}]}` | `answers` 必须为每道待答问题各命名恰好一次；`selected` 是选项标签原文 |
| `approval` | `{kind:"approval", key, outcome}` | `outcome` ∈ `allowed-once` / `rejected` / `cancelled`（**不含** `unavailable`——那是宿主内部 fail-closed 值） |

错误码：方法非 GET/POST/PATCH → `405` + `Allow`；`key`/`kind`/`answers`/`outcome` 非法 → `400`；
无对应待答项 → `404`；已被别处答过 → `409`；未经 gateway 转发或结算失败 → `503 {"error":"unavailable"}`。
已结算的交互保留其 `key`，设备重试得到 `409` 而非 `404`。

## 4. 安全面（有意扩大，必须知情）

| 项 | 当前状态 |
|---|---|
| 设备 Peer `interactions` | `'none'`：不参与事件转发，无 `/api` 通道与远端 RPC 权限 |
| 设备令牌能力 | 读列表（经推送）/详情 + **代答权**（可让 agent 执行原本被拒绝的工具） |
| `pending.key` | **不是密钥**：只在详情 GET 出现，任何已配对设备都读得到 ⇒ 设备令牌是**宿主级**授权，不是会话级；`key` 不得进日志、不得进 `list` 帧 |
| 审计 | `approval/asked`/`decided` 落盘；提问答案落 `user-question-reply` 消息或工具结果 |
| 令牌存储 | 主机只存 SHA-256 哈希，常数时间比较 |

## 5. 已知限制（当前）

- **事件配对没有 backlog**：插件只能知道自己运行期间发生的未决提问/审批；插件重载（HMR）时
  正悬着的提问丢失，状态退回 `running`。timed 提问可用宿主 `userQuestions` 投影部分恢复，
  legacy 模式（默认）恢复不了。
- **`question` / `approval` 短驻留**：被应答的瞬间消失（回到 `running`）；固件侧做边沿抑制
  （1.5 s 去抖）。`failed` 是持久态（到下一轮开始），不需要抖动抑制。
- **提问的 `intent` 不可见**：计划评审与 CUA 授权在日志侧与普通提问无法区分。
- **批量作答仍须 Web UI**：单条 `questions[]` 内多问题不拆批、不自动前进。
- **gateway 不可用期间设备不能作答**：`$events` 流断开重连窗口内作答一律 503，无回退。