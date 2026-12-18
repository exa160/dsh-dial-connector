# 实施计划：列表推送与设备侧拼装（list.push / view / state）

> 日期：2026-12-15
> 状态：**已施工并生效**——本文是当前 dial 协议 v2（`proto = 2`）的完整规格与唯一权威。
> 来源：**主人直接裁决**（2026-12-15 会话）。
>
> 会话列表与未读档口径以本文 §3 为准（"两个有序数组 + 设备侧拼装"）。版本沿革见 `../CHANGELOG.md`。

---

## 1. 背景：为什么要重构

M5Dial 列表页"更新不及时"，实测通路与代价：

| # | 延迟源 | 量级 | 证据 |
|---|---|---|---|
| 1 | 列表主体等 3 s 全量 `GET /sessions` | ~3 s + 请求耗时 | 固件 `LIST_INTERVAL_MS 3000` |
| 2 | 1 s 的 `GET /status` 只带 `id/status/queued`，不带标题/未读/排序 | 列表与状态不同步 ≤3 s | `apply_status_body()` 只解析 3 字段 |
| 3 | `GET /sessions/<id>` 详情超时 6 s，与 status/list 同任务串行 | 最坏 +6 s | `DETAIL_TIMEOUT_MS 6000` + 单任务 if/else-if 链 |
| 4 | 每次请求 `esp_http_client_init`/`close`，无 keep-alive | 每轮 2~3 次 TCP 握手 + 慢启动 | `http_xchg_to()` |
| 5 | 宿主 `titleCache` TTL 30 s，且 `session/title` 事件**从不**使其失效 | 改名后 ≤30 s 才显示 | `views.js` `titleCache` / `offSessionEvent` |
| 6 | 宿主 `sessions` 帧 1 s 合并窗口 | 列表刷新下限 ~1 s | `listFrameIntervalMs` |

结论：传输方式（轮询 → 推送）是主因，5 是宿主侧独立缺陷。两者都要修。

---

## 2. 裁决记录（主人原话与选择）

| # | 议题 | 裁决 |
|---|---|---|
| 1 | 推送的列表结构 | **推两个列表**：一个"当前会话列表"（`normal`），一个"未读列表"（`unread`）；**时间只是大分类**，`normal` **保留原有排序**（状态档优先再按时间）；**加起来一共 16 个**；**未读数量优先占格**；**未读组不设单独上限** |
| 2 | 未读置顶 / 沉底由谁决定 | **设备侧按布局自行拼装**（ROW 未读置顶；表盘 WHEEL 未读倒序沉底） |
| 3 | 已读写接口 | 放到 REST 的"设置状态"里，**SET 即已读**；**必须进入"详情-会话"页才算已读** |
| 4 | 会话页 | **增加一个会话页**，通过参数获取"会话状态"还是"tail 最后一个会话的回复" |
| 5 | 正文归属 | **只在详情 GET 给正文** |
| 6 | 列表行字段 | **保留 `tokens.pressure`**，其他可去掉 |
| 7 | 老固件兼容接口 | **不保留**，本次**完全重构** |
| 8 | 动词选型 | 同路径多动词；`SET` 不是 HTTP 方法 → 会话用 **`GET`/`POST`/`PATCH`**；**`OPTIONS` 否决**（safe 方法用作写操作 + CORS 预检/代理探测会误触发） |

### 2.1 关于裁决 1 的解释（构成最终口径）

- 宿主产出**两个互斥的有序数组**：`unread[]`（未读会话）与 `normal[]`（其余会话）；
- `unread[]`：组内**按时间倒序**；
- `normal[]`：**保留原有排序** —— 状态档优先
  `running > question > approval > failed > idle > cold`，同档按时间从新到旧；
  「按时间倒序」只是**大分类**（未读 / 正常），不是把 `normal` 改成纯时间序；
- **并集恰好 16 个**：未读组**优先占格**，剩余名额由 `normal` 按原排序补齐；
  **不设 `unreadShown` 之类的未读组单独上限**（总上限 16、未读优先已足够）；
- 两组互斥 → 设备拼装**无需去重**；
- 有待答（pending）的会话在原排序里本就是 `question`/`approval` 高档，会自然入选 `normal` 前列，
  无需再加"待答保底"规则。

### 2.2 关于裁决 2 的解释

排序（时间倒序）由宿主算好；**拼装顺序由设备按自身布局偏好决定**：

| 布局 | 拼装结果 |
|---|---|
| ROW（竖向滚轮） | `unread[]`（时间倒序）**置顶** ++ `normal[]`（原有排序） |
| WHEEL（仿时钟表盘） | `normal[]`（原有排序）++ `reverse(unread[])` → **末尾倒序沉底** |

切换布局**零延迟、零协议动作**（布局是设备本地偏好，存 NVS）。

> ⚠️ 这**修订**根 AGENTS「按插件顺序渲染，不要自行重排」：允许设备按布局对两组做
> **拼接与组内倒置**；除此之外不得改变宿主给出的组内时间序与字段。

---

## 3. 最终接口面（dial 协议 v2）

### 3.1 端点表

| 分组 | 方法 | 路径 | 鉴权 | 用途 |
|---|---|---|---|---|
| 推送 | GET | `/api/dial/v1/stream` | Bearer | SSE：列表推送 + 实时 tail；**并发上限 8，第 9 条 `507 {"error":"capacity"}`** |
| 会话 | GET | `/api/dial/v1/sessions/<id>?view=status\|tail` | Bearer | 详情 / 最后一条回复 |
| 会话 | POST | `/api/dial/v1/sessions/<id>` | Bearer | **应答**（提问 + 审批合并） |
| 会话 | PATCH | `/api/dial/v1/sessions/<id>` | Bearer | **设置状态**（`{"state":"read"}`） |
| 配对 | POST | `/api/dial/v1/pair` | 匿名 | 申请票据；请求体 `{deviceId, name, code, secret}`，**`code` 必填**（缺失 → 400） |
| 配对 | POST | `/api/dial/v1/pair/status` | 匿名 | 取令牌（`deviceId`+`ticketId`+`secret`） |
| 发现 | UDP | 48183 | — | `discover` / `announce` / `leave` |
| 管理 | — | 管理页 + admin-rpc | 宿主管理员 | 批准配对、吊销设备（不在设备协议内） |

### 3.2 动词语义（同路径三动词）

| 动词 | 语义 | 请求体 |
|---|---|---|
| GET | **看**：读该会话的详情；`view=tail` 时读最后一条助手回复正文 | — |
| POST | **做**：对该会话发起一次应答动作 | `{kind:"question"\|"approval", key, answers[]\|outcome}` |
| PATCH | **改**：部分更新该会话的状态 | `{"state":"read"}` |

- 三动词**合并注册为一条路由**，handler 内按 `req.method` 分派
  （宿主 exact 路由按 pathname 逐字匹配、不支持路径参数，故 `/sessions/<id>` 由
  `/api/dial/v1/sessions` 这**一条 prefix 路由**（不带尾斜杠）承载，见 §7 裁决 7）。
- 不支持的方法 → **405 + `Allow: GET, POST, PATCH`**（OPTIONS 的正当用途由此表达）。
- 配对**保持两条独立路径**、都用 POST：`/pair/status` 是固件配对状态机的既有依赖
  （AGENTS 风险 #25 的三元组修复落在该路径），且票据 secret **不得进 URL**。

### 3.3 推送帧（三帧）

| 帧 | 时机 | 载荷 |
|---|---|---|
| `hello` | 建流后第一帧 | `{proto:2, caps:[…], list:{normal:[…], unread:[…]}}` — 能力协商 + 首帧完整列表（**重连天然对齐**） |
| `list` | 任何列表相关变化后（1 s 合并窗口） | `{normal:[…], unread:[…], generatedAt}` — **全量替换**，无增量 |
| `tail` | 助手流式输出（300 ms 节流） | `{id, text}` — 实时打字尾巴（会话页用） |

- 心跳：15 s `: ping`（保活 + 死链判定）。
- 原 `status` / `pending` / `message` / `agent-error` 四帧**全部合并进 `list` 行字段**。
- 断线重连：无 `id:` 字段、无 Last-Event-ID → 靠 `hello` 帧整表对齐，**无需游标补差**。
- **并发上限**：同一插件实例最多 8 条 `/stream` 并发流；第 9 条返回
  `507 {"error":"capacity"}`。

### 3.4 列表行字段（最终）

| 保留 | 去掉 |
|---|---|
| `id`、`title`、`status`、`queued`、`unread`、`unreadFailed`、`createdAt`、`pendingKind`（仅 `question`/`approval`/空）、`tokens.pressure`、**`tokens.contextWindow`** | `failure`、`cwd`、`pending`（正文）、`tokens` 其余字段（`byKind`/`input`/`output`/`cache*`） |

- ⚠️ `tokens.contextWindow` **必须一起留**：没有分母算不出百分比（UI 显示 `已用/上限 (百分比)`）。
- ⚠️ `pending` **正文与 `key` 只在详情 GET 出现**（§1.6 安全面：`pending.key` 对所有已配对设备可见）。
- 列表行**不含 `failure`** → 失败标记改由详情页展示。

### 3.5 已读语义

| 项 | 规则 |
|---|---|
| 端点 | `PATCH /sessions/<id>`，体 `{"state":"read"}` |
| 触发时机 | **进入"详情-会话"页**（聚焦该会话）时立即发一次 |
| 不算已读 | 仅在列表里看到 / 滚动过 / 收到推送 |
| 幂等 | 是（宿主全局读位，重复调用无副作用） |
| 生命周期 | 读位只存宿主内存，**宿主重启即失** |
| 扩展 | `state` 为枚举，未来可加 `pin`/`star`；路径不再变 |
| 失败 | 静默重试（沿用 `pend_read` + `READ_RETRY_LIMIT 3`） |

### 3.6 会话页与 `view` 参数

固件新增 UI 页「会话页」，两个视图：

| 视图 | 内容 | 数据来源 |
|---|---|---|
| 状态视图 | 三卡片（会话统计 / Token 用量 / 上下文已用）+ 待答块 + 失败标记 | `GET /sessions/<id>?view=status` |
| 回复视图 | 该会话**最后一条助手回复**正文（大字、可滚动）+ 实时流式尾巴 | `GET /sessions/<id>?view=tail` 拉首屏 + SSE `tail` 帧续流 |

- `view` 省略时等同 `view=status`。
- `view=tail` 返回 `{id, text}`。

---

## 4. 宿主侧改动清单

| 文件 | 改动 |
|---|---|
| `src/routes.js` | 删 `/hello`、`/sessions`(exact)、`/status`；`/sessions/<id>` 由 prefix 改 **exact**，handler 内按 GET/POST/PATCH 三路分派；`/read`→PATCH `/sessions/<id>`；`/answer`+`/approve` 合并为 **POST** `/sessions/<id>`（体带 `kind`）；405 带 `Allow` 头 |
| `src/sse.js` | 帧收敛为 `hello`/`list`/`tail`；删 `publishStatus` 变更环与 `statusSince`；`list` 帧改推 `{normal, unread}` 两组；删 `pending`/`message`/`agent-error` 广播 |
| `src/views.js` | `unread[]` 组内按时间倒序、`normal[]` **保留原有状态档排序**；产出 `normal[]`/`unread[]` 且并集恰好 16（未读优先占格）；列表行瘦身；`detail(id, view)` 支持 `view=tail`；**新增：`session/title` 事件时 `titleCache.delete(id)`**（修 §1 延迟源 5） |
| `src/pending.js` | 新增统一入口 `reply(sessionId, kind, key, payload)`；`pendingOf` 拆成"列表用 kind 标记"与"详情用正文"两个出口 |
| `src/reading.js` | `markRead` 语义不变，路由改 PATCH |
| `src/util.js` | `DIAL_CAPS` 增 `list.split`、`detail.view`、`session.state`；`proto` 常量 1 → 2 |
| `src/config.js` + `cordis.patch.yml` + HANDOVER §2.3 | 不新增未读组上限配置；`sessionsShown`（总上限 16）与 `listFrameIntervalMs` 保留 |

## 5. 固件侧改动清单

| 文件 | 改动 |
|---|---|
| `shared/idf-components/dsh_proto/dsh_proto.h` + `.c` | ① 行结构改：去 `failure`/`cwd`/pending 正文，留 `tokens.pressure`+`contextWindow`；② **新增两组解析** `parse_list(normal[], unread[])`；③ 详情解析加 `view=tail` 变体；④ **删除 `/status` 增量解析器**（游标/合并逻辑整体移除） |
| `m5dial-idf/main/dsh/dsh_sse.c` + `.h`（**新增**） | SSE 客户端：`fetch_headers()` + chunked 读（**IDF 6.1 必踩点**）；按 `\n\n` 切帧；`event:`/`data:` 解析；**逐行 cJSON 解析（不整帧建树）**，无 PSRAM 峰值控制；15 s 心跳判活；退避重连；重连靠 `hello` 帧整表对齐 |
| `m5dial-idf/main/dsh/dsh_client.c` | ① 状态机重写：`ST_STREAM` 为主，轮询只保留 detail；② 删 `/status`（1 s）与 `/sessions`（3 s）分支；③ detail 请求加 `?view=`；④ `http_xchg_to()` 三态 GET/POST/PATCH（`esp_http_client_set_method(c, HTTP_METHOD_PATCH)`）；⑤ 401×3 / 退避 / 断流重连保留（原「TCP×3 重发现」已按 2026-12-19 裁决移除，见 §7-9） |
| `m5dial-idf/main/dsh/dsh_model.c/.h` | 列表快照结构改两组 → 拼装后落成单表（ROW/WHEEL 拼装在此完成）；新增 `view=tail` 文本模型 |
| `m5dial-idf/main/dsh/dsh_store.c` | 已读请求改 PATCH；新增"已读已发"去重标记（防重复） |
| `m5dial-idf/main/ui/ui_session_list.c` | 拼装规则落地（ROW 置顶 / WHEEL 末尾倒序沉底） |
| `m5dial-idf/main/ui/ui_session_detail.c` / `ui_session_reply.c` | 会话页：状态视图（打开时发 `PATCH {"state":"read"}`）+ 回复视图（`view=tail` 首屏 + SSE `tail` 帧续流） |
| `m5dial-idf/main/CMakeLists.txt` | 新增 `dsh_sse.c` / `dsh_sse_frame.c` / `ui_session_reply.c` 等 |

---

## 6. 不存在的端点（当前接口面）

下列端点在现行协议中**不存在**，固件不得调用：

| 不存在的端点 | 现行替代 |
|---|---|
| `GET /hello` | SSE `hello` 帧（能力协商 + 首帧列表） |
| `GET /sessions`（REST 全量） | SSE `list` 帧整表推送 |
| `GET /status?since=` | `hello` 帧整表对齐（无游标机制） |
| `POST /sessions/<id>/read` | `PATCH /sessions/<id>` 体 `{"state":"read"}` |
| `POST /sessions/<id>/answer`、`/approve` | `POST /sessions/<id>`（体带 `kind`） |
| `/sessions/<id>` 尾部子路径 | 单条 prefix 路由 + 方法分派；尾部子路径一律 404 |

**破坏性**：插件与固件**必须同版本发布**；`proto` 恒为 **2**。

---

## 7. 已裁决事项（补充裁决）

| # | 议题 | 结论 |
|---|---|---|
| 1 | `normal` 的排序 | **保留原有排序**（状态档优先再按时间）；时间只是"未读/正常"大分类，不是把 `normal` 改成纯时间序；待答会话因原排序高档自然入选，无需额外保底 |
| 2 | `proto` 1 → 2 与 AGENTS 冲突 | **以本重构为准**：根 AGENTS 与插件 AGENTS 的协议/路由相关内容**完全重写**，不保留旧接口、旧代码的描述 |
| 3 | `tokens.contextWindow` | 必须与 `pressure` 同留，否则百分比算不出 |
| 4 | `pending.key` 进详情 GET | 只在详情 GET 出现；**不得进日志、不得进列表帧** |
| 5 | 未读组上限 | **不设**：总上限 16、未读优先占格即可，不需要 `unreadShown` |
| 6 | `listFrameIntervalMs` 是否下调 | 下调到 300~500 ms 可把列表延迟压到亚秒，但宿主重建列表频率上升（corpus 扫描/标题读）→ 先实测再定 |
| 7 | `/sessions/<id>` 的「exact 路由」措辞（施工回传） | 宿主的 `webserver.register` exact 路由按 pathname **逐字**匹配（`exact.get(pathname)`）、**不支持路径参数**，`/sessions/<id>` 无法注册成 exact。实现采用**功能等价**形态：`/api/dial/v1/sessions` 这**一条 prefix 路由**，handler 从 remainder 解析 id、按 `req.method` 分派 GET/POST/PATCH、其余回 `405` + `Allow: GET, POST, PATCH`，尾部子路径一律 404。与「单路由 + 方法分派 + 405/Allow」的规格意图一致；§3.2 按此读。 |
| 8 | SSE `tail` 帧 `text` 的取值（施工回传） | `text` = 当前正在打字的助手回复的**累积全文**，按 `TAIL_KEEP_CHARS`（4000）封顶（超出取尾部），`agent/assistant-stream` 的 `start` 帧重置缓冲。会话页直接以它渲染「正在打的回复」；首屏仍由 `GET /sessions/<id>?view=tail` 提供上一条已完成回复。 |
| 9 | 「TCP 失败×3 → 重新发现」健壮性行为（**2026-12-19 用户裁决**） | **移除**：TCP 失败只指数退避重试**原宿主**，不重新发现、不换宿主。理由：令牌是宿主级的，多宿主 LAN 下「重新发现取首应答宿主」会让设备拿 A 的令牌连 B → 必然 401 → ×3 后自动清令牌进配对（2026-12-19 真机事故：**无任何解绑操作却出现配对码**）；且 TCP 失败多为设备侧 WiFi 漫游等瞬时故障，本就该重试原宿主。换宿主只发生在：显式解绑/重配对，或 401×3 令牌失效。固件已删 `tcp_streak`/`TCP_FAIL_LIMIT`/`ctx_tcp_rediscover`；取证与修复详见根 AGENTS §8-42 |

## 8. 实施顺序与验收

| 步 | 内容 | 验收 | 状态 |
|---|---|---|---|
| 1 | 本文档 + HANDOVER §5 + 根 AGENTS §5（流程/超时/速查）与插件 AGENTS（路由准入/协议条款/前缀规则）**完全重写** | 无旧接口描述残留 | ✅ 完成（2026-12-15/16） |
| 2 | **宿主侧实现**（views 排序两组 + sse 三帧 + routes + reply/PATCH/view） | 插件冒烟三绿 + 新断言："list 帧并集 = 16 且未读优先占格"、"list 行不含 failure/cwd/pending 正文"、"POST 两种 kind 都能结算"、"PATCH read 幂等" | ✅ 完成 |
| 3 | **固件 `dsh_proto` 实现**（行结构、列表两组、详情 view） | 主机端喂真实 JSON 自测 | ✅ 完成（全断言） |
| 4 | **固件 SSE 客户端最小验证程序**（只连 `/stream`、打印帧名与长度，不接 UI） | 半天内证伪"chunked 读 + 无 PSRAM 内存峰值" | ✅ 完成（`dsh_sse_frame` 5/5 + `dsh_sse` 代码） |
| 5 | 固件状态机接线 + 会话页 + 拼装规则 | 51 `idf.py build` 零错误 → 烧录 → 串口打点量"事件→上屏"延迟 | ✅ 完成（2026-12-18 在 51 烧写并真机验证通过：`m5dial_idf.bin` 0x23cb10、`hello: proto=2 caps=11 rows=16`、连续待答通过） |
| 6 | 真机验收 + 1 h 压测（内存水位、socket 泄漏、WiFi 漫游） | 根 AGENTS §7.6 M5Dial 清单勾选 | 🟡 部分完成：已验 `hello` 整表对齐、两组顺序（ROW 未读置顶 / WHEEL 末位倒序）、`POST` 带 key 连续作答；待验 `PATCH` 已读、`view=tail` 回复视图、401×3 自动解绑、1 h 压测（原「TCP×3 重新发现」项已按 §7-9 裁决移除） |

---

## 9. 版本与文档同步

本协议的宿主侧与固件侧同步清单（版本号、`HANDOVER.md`、`README.md`、两侧 AGENTS、
`REQUIREMENTS-*.md`、固件 `dsh_proto` 注释）均已完成，与当前实现一致。
真机验收状态见 §8 步骤 6。
