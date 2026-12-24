# 需求与验收：会话状态事件与设备代答（固件侧）

> 提出方：M5Dial 固件侧；接收方：dsh 侧插件（`dsh-m5dial-connecter/dsh-dial-connector`）。
> 状态：**已实现并生效**。插件当前 v0.10.1，协议 dial v2（`proto = 2`）。
> 协议唯一权威是 `PROTOCOL.md`，宿主侧概览见 `HANDOVER.md` §5；本文件是固件侧验收口径。
> 版本沿革见 `../CHANGELOG.md`。

---

## 1. 会话状态（当前口径）

`SessionRow.status` 与 `SessionDetail.status` 的取值集合（六值）：

```
"running" | "question" | "approval" | "failed" | "idle" | "cold"
```

| 值 | 含义 | 对应 DSH 侧事实 |
|---|---|---|
| `running` | 正在生成 | `agent.status === 'running'` |
| `question` | **等待用户回答**（`ask_user_question` 类提问未决） | 运行中的 agent 有一个未决的工具提问 |
| `approval` | **等待用户审批**（工具请求提权/许可未决） | 运行中的 agent 有一个未决的审批请求 |
| `failed` | **上一轮以执行错误收尾**（有 agent、不在跑、最后一轮崩了） | `turn/end` 的 `reason.kind === 'error'` |
| `idle` | 空闲（有 agent、无未决交互） | `agent.status === 'idle'` |
| `cold` | **冷会话**（没有活动 agent） | 宿主 `agentAvailable === false` |

固件侧必须知道的口径：

1. **`question` / `approval` 是 `running` 的细分，不是并列**。宿主在提问/审批期间 agent
   状态仍是 `running`（提问发生在工具执行内部）。优先级：
   **`running` > `question` > `approval` > `failed` > `idle` > `cold`**。
   通常同一时刻只有一种阻塞态；并发的独立工具可同时挂起多个待答项——此时设备端
   **一次只看到一个**（队首），答掉第一个才会露出第二个（`pending.key` 用来区分）。
2. **未知 `status` 一律回退 `idle`**（不要显示成离线）。
3. `question` / `approval` **在被应答的瞬间消失**（回到 `running`）——固件对短驻留状态
   做边沿抑制（1.5 s 去抖）；`failed` 是**持久态**（到下一轮开始），不需要抖动抑制。
4. `failed` 的三点边界：只覆盖"这一轮崩了"（`completed`/`aborted`/`blocked`/`max-tokens`/
   `interrupted`/`forked` 都不算）；**工具失败看不见**（agent 兜住继续跑，这一轮以
   `completed` 结束 → `idle`）；下一轮 `turn/start` 清掉标记，插件重载后也丢失。
   详情带 `failure` 字段：`{"message": "模型不可用", "code": "LLM_UNAVAILABLE"}`，
   无失败时为 `null`。
5. "已完成，等你说话"没有单独状态值——它就是 `idle`。

## 2. `pending` 字段与设备代答（当前结算路径）

### 2.1 `pending` 只在详情

`pending` 正文（含 `key`）**只出现在 `GET /sessions/<id>` 详情**；列表行只有 `pendingKind`
标记（`question` / `approval` / 空）。无待答交互时为 `null`：

```json
"pending": {
  "key": "8f3c…",              ← 插件生成，作答时回传
  "kind": "question",           ← "question" | "approval"
  "callId": "call-2",           ← 可选
  "questions": [ { "id": "q1", "question": "要继续吗？", "header": "确认",
                   "options": [ { "label": "继续", "description": "…" } ],
                   "multiSelect": false } ]
}
```

审批时 `kind` 为 `"approval"`，并带 `tool`（工具名）与 `reason`（人类可读理由）。
已结算的交互保留其 `key`（设备重试得 `409` 而非 `404`）。

### 2.2 应答端点（一条路由，体带 `kind`）

```
POST /api/dial/v1/sessions/<id>
```

| `kind` | 请求体 | 约束 |
|---|---|---|
| `question` | `{"kind":"question","key":"…","answers":[{"id":"q1","selected":["继续"],"custom":"可选"}]}` | `answers` 必须为每道待答问题各命名恰好一次；`selected` 是选项**标签原文** |
| `approval` | `{"kind":"approval","key":"…","outcome":"allowed-once"}` | `outcome` ∈ `allowed-once` / `rejected` / `cancelled`（**不含** `unavailable`） |

| 情形 | 响应 |
|---|---|
| 成功 | `200 {"ok":true}` |
| 方法非 GET/POST/PATCH | `405 {"error":"method-not-allowed"}` + `Allow: GET, POST, PATCH` |
| `key` 缺失 / `kind` 未知 / `answers`、`outcome` 非法 | `400 {"error":"invalid"}` |
| 找不到对应待答项 | `404 {"error":"not-found"}` |
| 已被别处答过 | `409 {"error":"already-answered"}` |
| 待答项未经 gateway 转发（未绑定事件）或结算失败 | `503 {"error":"unavailable"}`（**无回退**） |

### 2.3 结算与并行语义

- 设备作答由宿主侧 owner gateway client 经 `$events/result` 信封结算，宿主瀑布流以设备
  答案收场，浏览器投递收到 `cancel`。固件侧接口不变（仍是上表的 POST）。
- **503 的含义**：流断开窗口或事件未经转发时 entry 未绑定 eventId——固件据此显示
  RETRY、允许重提交；流恢复后作答即恢复。
- **并行，先答先生效**：Web 控制台与设备都弹卡片，谁先应答谁生效，另一边的卡片被撤回。
  设备作答经 gateway 结算后由宿主写进会话日志，Web GUI 的"已回答"卡片读的就是日志
  （timed 提问的"晚到回答"在对话里的呈现与 GUI 略有差异，legacy 提问无此差别）。
- **插件不设任何自己的超时**：没人应答的请求一直等，与没有插件时完全一致；
  链上"无人应答"（审批 `'unavailable'` / 提问 `NO_PROVIDER`）不是决定，设备仍能作答。
- **连续待答队首前进**：同一会话连续多条待答时，详情只投影**队首** `pending`；
  答完当前 `key` 后再次 GET 详情，head 变为下一条（`key` 变化）即自动前进；
  答完全部后 `pending === null`。**不跨会话跳转**；`BACK` 仍是退出队列而非跳过。
- **批量限制（已知）**：一条 `questions[]` 内多问题的批量作答**仍须 Web UI**
  （设备只逐条答队首），宿主不拆批。

## 3. 宿主全局未读与标记已读（当前口径）

### 3.1 字段

列表行（`list` 帧）与详情各带两个只读字段：

```json
"unread": true | false | null,
"unreadFailed": true | false | null
```

| 取值 | 含义 |
|---|---|
| `true` | 未读：存在读记录且（`manualUnread` 或 `completedTurn > readTurn`） |
| `false` | 已读：无记录（宿主侧视为已读），或读位已追上且无手动标记 |
| `null` | 读位不可用：宿主没有挂载读记录服务（headless profile），或记录形状异常降级 |

`unreadFailed` = 未读**且**最后一个完成的 turn 以执行错误结束。

### 3.2 未读口径是宿主的全局读位

与 Web GUI 共用**同一个**读位：电脑上读过，Dial 上就不再显示未读；反之 Dial 标记已读，
GUI 的未读角标也消失。**这是全局写**。固件侧不需要（也无法）维护自己的已读状态。
只有服务运行期间结束的 turn 产生未读；记录只存内存，dsh 重启即失。

### 3.3 两组列表与未读占格

列表由 SSE `list` 帧整表推送，**两组互斥**：`normal[]`（状态档排序）+ `unread[]`（时间倒序），
**并集恰好 `sessionsShown`（默认 16）**、**未读优先占格**（不设未读组单独上限）。
设备按布局拼装：ROW = `unread` 置顶 + `normal`；WHEEL = `normal` + `reverse(unread)` 沉底。

### 3.4 标记已读端点

```
PATCH /api/dial/v1/sessions/<id>
```

体**必须**是 `{"state":"read"}`，幂等；**只在进入会话页时发**（固件责任——仅在列表看到/
滚动过不算已读）。成功 `200 {"ok":true}`。

| 错误情形 | 响应 |
|---|---|
| 方法非 GET/POST/PATCH | `405 {"error":"method-not-allowed"}` + `Allow` |
| 体不是 `{"state":"read"}`（其它 state / 缺体） | `400 {"error":"invalid"}` |
| 会话不存在 | `404 {"error":"not-found"}` |
| 读位不可用（headless 无该服务 / 写入失败） | `503 {"error":"unavailable"}` |

### 3.5 读位变化与已知限制

- 设备自己 `PATCH` 已读后，宿主主动触发一次 `list` 重刷，未读点立即清；
  Web GUI 侧的读位变化没有事件，设备在**下一次 `list` 帧**或重连 `hello` 时拾取。
- **读记录只存内存**：dsh 重启后全部会话回到已读；停机期间结束的 turn 不构成未读。
- **只在 Web profile 挂载**：headless / sdk profile 字段恒 `null`，**不要当成"已读"**。
- **"变未读时刻"无 backlog**：只统计插件运行期间观察到的 turn/end。
- **全局读位**：多台设备之间没有各自的未读。

## 4. caps 与 SSE 帧（当前）

`hello` 帧的 `caps`（**唯一的能力载体**；无 REST hello 端点）：

```json
["push.list","list.split","detail.view","session.state","tokens.byKind",
 "status.pending","status.failed","status.unread","answer.question",
 "answer.approval","stats.session"]
```

| caps | 含义 |
|---|---|
| `push.list` | 列表由 SSE `list` 帧推送 |
| `list.split` | 列表分 `normal[]` / `unread[]` 两组 |
| `detail.view` | 详情支持 `?view=status\|tail` |
| `session.state` | 会话状态可标记已读（`PATCH {"state":"read"}`） |
| `tokens.byKind` | 详情带 token 分类明细（估算口径，见 `REQUIREMENTS-token-by-kind.md`） |
| `status.pending` | 状态可能取 `question` / `approval`，详情带 `pending` |
| `status.failed` | 状态可能取 `failed`，详情带 `failure` |
| `status.unread` | 行与详情带 `unread` / `unreadFailed`；支持标记已读 |
| `answer.question` | 支持提问作答（`POST` 体 `kind:"question"`） |
| `answer.approval` | 支持审批作答（`POST` 体 `kind:"approval"`） |
| `stats.session` | 详情带 `stats` 八字段（见 §5） |

SSE **只有三帧**：`hello`（能力协商 + 首帧完整列表，重连对齐靠它）、`list`
（`{normal, unread, generatedAt}`，全量替换，1 s 合并窗口）、`tail`（`{id, text}`，
300 ms 节流）。心跳 15 s `: ping`；`/stream` 并发上限 8，第 9 条 `507 {"error":"capacity"}`。
**没有** `status` / `pending` / `message` / `agent-error` 帧；无 SSE `id:` / Last-Event-ID，
重连靠 `hello` 整表对齐，无游标补差。

## 5. 会话统计（`stats.session`）

宿主 0.3 带 `sessionStats` 投影（全日志口径的 turn/step 计数与墙钟时间）。
插件把它映射进 `SessionDetail.stats`，供 M5Dial 详情卡片显示
「N 轮 / M 步 / 模型耗时 / 工具耗时 / 首 token / 解码」。

### 5.1 字段口径

`SessionDetail.stats`（**仅详情**；**列表帧行永远不带**，列表成本敏感）：

| 字段 | 含义 | 口径 |
|---|---|---|
| `turns` | 已闭合步数覆盖的不同 turn 数 | 宿主按 `step/end` 计 |
| `steps` | 已闭合步数 | 宿主按 `step/end` 计（完成/失败/取消/max-tokens 都算） |
| `llmMs` | 模型墙钟时间总和（ms） | `step/start` → `assistant/message` |
| `toolMs` | 工具调用墙钟时间总和（ms） | `tool/call` → `tool/result` 按 callId 配对 |
| `ttftMs` | 首 token 延迟总和（ms） | 仅统计 `ttftSteps` 个步 |
| `ttftSteps` | 记录到首 token 的步数 | — |
| `decodeMs` | 解码墙钟时间总和（ms） | 首 token → 组装完成，且该步上报了输出 token |
| `decodeTokens` | 同批步的 provider 输出 token 总和 | — |

取消步的部分流时间在所有时间字段里都不计（与 Web 窗口折叠一致）。

### 5.2 验收标准

1. `hello` 帧的 `caps` 含 `stats.session`；固件收到该 cap 才期待 `stats` 字段。
2. `GET /api/dial/v1/sessions/<id>` 返回的 `stats` 为上述八字段；宿主投影缺失
   （headless 未挂 `dsh-session-stats`）或任一字段不是非负数时，`stats` 为 `null`——
   固件按「无统计卡片」处理，**不得**显示 0 或猜测值。
3. 降级详情（`degraded: true`）的 `stats` 恒为 `null`。
4. `list` 帧的行**不含** `stats` 键（冒烟场景 A 断言；列表成本敏感，插件 AGENTS §1.5）。
5. `stats` 只在详情 GET 时带回（`observeSession` 的 `projectionMode: 'all'` 顺带，
   零额外 IO）；固件不需要为它发额外请求。

## 6. 固件侧验收清单（当前协议）

1. 状态六值染色/文案正确；未知值回退 `idle`；`failed` 红且详情显示 `failure.message · code`。
2. 提示音边沿：→ `running` 上行；`running` → `question` / `approval` / `failed` 各有音型；
   短驻留（question/approval）做去抖；只对当前选中会话提示。
3. 详情 `?view=status` 给全契约；`?view=tail` 给 `{id, text}` 首屏 + SSE `tail` 帧续流。
4. `POST /sessions/<id>` 作答：`200` 成功；`400`/`404`/`409`/`405`/`503` 按 §2.2 处理；
   `503` 显示 RETRY 可重提交；连续待答靠 head key 变化自动前进，不跨会话。
5. 进入会话页发 `PATCH {"state":"read"}`（幂等）；未读角标按 `unread` / `unreadFailed`；
   `null` 不当成已读、不发 PATCH。
6. 两组列表按布局拼装（ROW 未读置顶 / WHEEL 末位倒序）；`hello` 帧整表对齐；
   重连无游标补差。
7. 401×3 自动解绑、指数退避；TCP 失败只退避重试原宿主、**不**重新发现/不换宿主（2026-12-19 裁决，见 `PROTOCOL.md` §7-9）。
8. `stats` 八字段卡片；`null` 时整卡隐藏。
