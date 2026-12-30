# Host Gateway 结算路径与连续待答设备端处理（当前实现说明）

> 状态：**已实现并生效**（插件 v0.10.2；dial 协议 v2 **零变更**）。版本沿革见 `../CHANGELOG.md`。
> 本文件原为实施计划，现已全部施工完毕，改写为当前实现说明。

**Goal（当前形态）：** `dsh-dial-connector` 的 Host 半是进程内 owner gateway client：
审批与提问都由插件的 `$events` 流接收、由 `$events/result` 结算；**没有**直接的
`entry.resolve()` 代答路径，也**没有回退**。M5Dial 在同一会话连续待答时自动前进到下一条，
不误显示 `SENT`、不自动跨会话跳转。

**Architecture:** 插件 Host 半用 `connection.createPeer({principal:{kind:'owner'}, interactions:'answer'})` 创建 owner Peer，用 `typertGateway.wireStream.open('$events', …)` 打开转发事件流，按 eventId 把 waterfall 帧映射到本地 pending entry，用 `connection.createSharedFetchHandler('/api')` 以同一 Peer 发 `$events/result`。gateway 结算该事件后，Host waterfall 的 `next()` 自然返回设备答案，浏览器投递收到 `cancel`；插件不自己 resolve 设备答案。设备端只发 `POST /sessions/<id>`，并从 detail 的 head pending 自动前进。

**Tech Stack:** Node ≥22.6 ESM Cordis 插件；DSH `0.3.0-rc.3` / `0.3.0-rc.4` / `0.4.0-alpha.1` / `0.4.1-alpha.1`（`engines.dsh: ^0.3.0-rc.3 || ^0.4.0-alpha.1 || ^0.4.1-alpha.1`）；`@deepseek-ai/dsh-api-gateway`（`typertGateway` 服务）；M5Dial ESP-IDF/LVGL 9.6；`.smoke` 假宿主。

**Spec:** 协议唯一权威是仓库根 `PROTOCOL.md`，插件契约见仓库根 `HANDOVER.md` §5。协议 v2 不新增字段、不改 caps；本路径只改 Host 结算路径与设备 UI 前进逻辑。

## 全局约束（当前硬约束）

- **协议零变更**：`pending` 仍只投影队首；不新增 `pending.queue`/`index`/`total`，不改 `hello.caps`；连续提问不显示 `1/3` 计数。
- **无回退**：设备审批/提问**不得**调用 `entry.resolve()`；Host 只通过 `$events/result` 结算。**禁止重新引入直接 resolve**。没有 gateway（entry 未绑定 eventId 或信封结算失败）时设备作答返回 `503 {"error":"unavailable"}`，不做直接 resolve 回退。
- **同一 Peer**：`$events` 流和 `$events/result` 必须使用同一个 owner Peer；`clientId` 只来自该流的 `ready` 帧。
- **版本**：插件 `0.10.2`（兼容 DSH 0.4.1-alpha.1，保留 0.4.0-alpha.1 与 0.3 rc；v0.10.0 起破坏旧的直接结算语义，协议不变）；`engines.dsh` 为 `^0.3.0-rc.3 || ^0.4.0-alpha.1 || ^0.4.1-alpha.1`（覆盖 rc.3/rc.4/0.4.0-alpha.1/0.4.1-alpha.1；0.2 代没有 `typertGateway` 服务）；`PLUGIN_VERSION` 与 `DSH_TARGET_VERSION` 同步。
- **timer 纪律**：插件注入 `std:timer`（DSH 0.4.0-alpha.2 起服务键）；插件源码不得出现裸 `setTimeout`/`setInterval`/`clearTimeout`/`clearInterval`；重连退避只用 `ctx.timeout`，并随插件卸载取消。
- **插件 smoke 必须绿**（6 个脚本，权威清单见 `.smoke/README.md`）：`node .smoke/harness.mjs`、`node .smoke/paired-state.test.mjs`、`node .smoke/timer.test.mjs`、`node .smoke/rename.test.mjs`、`node .smoke/gateway-client.test.mjs`、`node .smoke/debug-discovery.mjs`。
- **固件约束**：M5Dial 无 PSRAM，不得新增大型静态 detail/JSON 缓冲；不重排待答页布局；不改 `dsh_proto` 公开结构；不把 `pending.key` 上屏/打印。
- **连续提问边界**：只自动前进**同一会话**的队列；不跨会话自动跳转；一条 `questions[]` 内多问题的批量作答仍保持 `MULTI-Q: USE WEB UI`。若以后要做，另立协议/UI 计划。
- 文档/代码注释中文，文件 UTF-8、LF；插件仓库改动走它自己的 git，提交信息遵循现有风格。

## 实现要点（评审关注点）

1. **owner Peer 生命周期**：流重连后若换了 Peer 或 clientId，`$events/result` 会被 gateway 拒绝；实现复用同一 Peer，并在重连后更新 clientId。
2. **事件到 entry 的身份映射**：审批用 `callId` 优先、`tool+reason` 兜底；提问用 `wait.callId` 优先、问题批次指纹兜底；同身份多条按打开顺序绑定，不能把设备答案落到错误 entry。
3. **gateway 已无此 event**：浏览器先答或请求已取消时，`$events/result` 可能成功但 no-op；设备端必须刷新 detail，不能假设自己这次一定被记录。
4. **流断开/取消**：`cancel` 帧必须解绑 eventId；dispose/流错误必须让本插件不再尝试旧 clientId。
5. **设备端竞态**：POST 返回 200 后 detail 可能仍显示旧 key（时序差）；必须有限次刷新，不能永久停旧页，也不能把临时网络失败显示成 `SENT`。
6. **批量问题**：`questions[] > 1` 时设备端不能被误当成连续待答自动前进；仍显示 Web 提示。
7. **UI 安全**：`pending.key` 不显示、不进日志；自动前进不改变焦点/滚动语义；BACK 仍是退出队列而非跳过。
8. **smoke 真实性**：假 gateway 必须真的经过 `$events` 帧和 `$events/result` 信封，而不是在测试里直接 `entry.resolve()`。

## 当前文件职责

- `dsh-dial-connector/src/gateway-client.js` — owner Peer + `$events` 流 + `$events/result` 信封；只负责 transport/mapping 回调。对外 `{ ready, reply(eventId, outcome), setOnFrame(fn), dispose() }`；断流用 `ctx.timeout` 指数退避（1s→2s→…→30s）重开。
- `dsh-dial-connector/src/pending.js` — entry 携带 `eventId` / `deviceAnswered` / `fingerprint`；`setGateway` / `bindForwarded` / `unbindForwarded` 维护帧到 entry 的绑定；`answerQuestion` / `answerApproval` / `reply` 为 async，作答只经 `gateway.reply(eventId, {kind:'result', value})` 结算；未绑定或结算失败 → `'unavailable'`。
- `dsh-dial-connector/src/routes.js` — POST 处理器 `await pending.reply(...)`；`unavailable` → `503 {"error":"unavailable"}`。
- `dsh-dial-connector/index.js` — `inject` 含 `typertGateway`；`assertServiceSurface` 校验 `typertGateway.wireStream.open` 与 `connection.createSharedFetchHandler`；teardown 先 `gateway.dispose()` 再 `pending.dispose()`；`gateway.ready` 只记日志、不阻塞加载。
- `dsh-dial-connector/package.json` — `0.10.2` + `engines.dsh: ^0.3.0-rc.3 || ^0.4.0-alpha.1 || ^0.4.1-alpha.1`。
- `.smoke/fake-gateway.mjs` — 假 gateway：复刻真实 `$events`/`$events/result` 面（固定 owner Peer、`ready` 帧绑定 clientId、结算后兑现瀑布流 `next()` 并推 `cancel`）；由 `harness.mjs` 与 `paired-state.test.mjs` 共同 import。
- `.smoke/gateway-client.test.mjs` — transport 层独立测试（owner Peer、`$events` 流帧、`$events/result` 信封、退避、dispose）。
- `.smoke/harness.mjs` — 设备作答场景经 `emitViaGateway`：审批/提问结算（6a/6c/6e/6h）、连续两条提问 head 前进（6j）、无 callId 指纹匹配（6j2）、链上先答设备 404 且无第二个 `$events/result`（6k）、未转发请求 503 无回退（C4.1）、静态「无直接 resolve」断言（6l）。
- 固件 `m5dial-idf/main/dsh/dsh_client.h` / `.c` — 作答结果枚举（`DSH_ANSWER_NONE/OK/CLOSED/FAILED`）；404/409 后刷新 detail。
- 固件 `m5dial-idf/main/ui/ui_pending.h` / `.c` — 当前 key、`SENT`/`RETRY`/`CLOSED` 徽标按提交结果显示、提交结果复位。
- 固件 `m5dial-idf/main/ui/ui.c` — 同会话自动前进、有限刷新、事件分支。

## 行为契约（真机/冒烟期望）

| 场景 | 期望 |
|---|---|
| 设备先答审批 | detail 有 pending；POST 后 gateway result；Host 返回 allowed/rejected/cancelled；detail pending 消失；浏览器投递 cancel |
| 设备先答提问 | 同上，返回 `{answers}` |
| 同一会话连续两条提问 | 第一条 POST 后 detail key 变第二条；设备自动前进；第二条 POST 后 detail null |
| 浏览器先答 | 设备 POST 404/409；detail 无 pending；不出现第二个 result |
| gateway 流暂断 | 重连退避；不崩 Host；旧 clientId 丢弃；重连后 reconnect |
| 未绑定事件的待答请求 | 设备作答 503 `{"error":"unavailable"}`；无回退 |
| POST 网络失败 | 设备显示 RETRY，不显示 SENT；可重试 |
| `questions[] > 1` | 设备仍显示 MULTI-Q Web 提示；不自动前进 |
| 版本/文档 | 0.10.2；engines `^0.3.0-rc.3 || ^0.4.0-alpha.1 || ^0.4.1-alpha.1`；HANDOVER/PLAN/REQUIREMENTS 同步 |
