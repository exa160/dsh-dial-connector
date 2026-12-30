# dsh-dial-connector 交接文档（dsh 侧优化 / 测试用）

> 交付物：本仓库根目录 —— 一个同时充当 Cordis 插件与 bundle 的包（纯 ESM JS，无需构建）。
> 当前插件版本 **v0.10.2**；设备协议为 **dial 协议 v2**（`proto = 2`，唯一权威规格 `PROTOCOL.md`，本文 §5 是其宿主侧概览）。
> 目标版本：**dsh 0.4.1-alpha.1（兼容 0.3 rc / 0.4.0-alpha.1）**；`engines.dsh` 声明为 `^0.3.0-rc.3 || ^0.4.0-alpha.1 || ^0.4.1-alpha.1`（覆盖 0.3.0-rc.3 / 0.3.0-rc.4 / 0.4.0-alpha.1 / 0.4.1-alpha.1）。
> 插件在 `apply()` 里校验所需服务面，版本不匹配会**加载失败并给出明确错误**，不会静默降级。
> 配套硬件固件（M5Dial / SuperDial 端）走同一套 dial 协议，协议见本文“设备协议”一节。
> **版本沿革见 `../CHANGELOG.md`**；本文正文只描述当前状态。

---

## 0. 接手须知（当前部署与验证状态）

### 部署现状（2026-12-30）

| 宿主 | 地址 | DSH 版本 | 插件 | 安装方式 |
|---|---|---|---|---|
| 本机 | `192.168.x.x:3080` | 0.4.1-alpha.1 | 运行中 v0.10.2（热重载生效，`POST /api/dial/v1/pair {}` → `400 {"error":"invalid"}`，接口已装载） | profile `link:` → 本仓库目录 |
| 主机 B | `192.168.x.x:3080` | **0.3.0-rc.4** | **v0.10.0**（已换装并重启） | profile `link:` → `<插件目录>` |

**主机 B 上的装法**：

1. 插件源码放 `<插件目录>/`（不含 `node_modules`）；
2. `node_modules/` 从旧插件目录复制（`schemastery` 是插件自己的依赖，
   profile 的 pnpm 工作区**不会**给 link 进来的包装依赖）；
3. profile 的 `package.json`：`dependencies` 与 `dsh.profile.bundles` 里都指向
   `dsh-dial-connector`（`link:` 指向上述目录）；
4. `pnpm install`（PATH 要带 `~/.npm-global/bin`）→ profile 的 `node_modules/`
   里出现 `dsh-dial-connector` 软链；
5. 重启 DSH（主机 B 上是裸进程 `dsh web`，cwd=`<家目录>`，**没有** systemd 单元；
   重起法：`kill -TERM <pid>` 后 `setsid nohup dsh web &`）。

**运行环境事实**：

- 主机 B 的 DSH 是**裸进程**（`dsh web`，无 systemd 单元）：换插件 / 升级 DSH / 换 Node 后
  都要手动 `kill -TERM` + `setsid nohup dsh web &` 重起。
- DSH 硬校验插件的 `engines.dsh`：不覆盖当前 DSH 版本的 bundle 在启动时**直接跳过**
  （日志 `skipping profile bundle …`）。`engines.dsh` 必须覆盖宿主运行的 DSH 版本
  （本机 0.4.1-alpha.1、主机 B 0.3.0-rc.4）才会装载；主机 B 上其它插件（如 `dsh-miloco-bridge`）
  仍按 0.3.0-rc.4 声明。
- 主机 B 的 Node 是 **26.15.1**（NodeSource apt 源），满足 DSH 0.3.0-rc.4 的
  `engines.node: ^24.22.3 || >=26.13.1`。NodeSource 的 nodejs 替换 Ubuntu 捆绑包时
  会移除其 dev 工具包（webpack / eslint / node-gyp / libnode-dev / nodejs-doc）——
  主机 B 上没有需要它们的场景：ESP-IDF 固件构建走 IDF 自带工具链，插件依赖（schemastery）
  是纯 JS、无需编译原生模块。
- 本机是 **0.4.1-alpha.1**，主机 B 是 **0.3.0-rc.4** —— 两台跨 0.3 rc / 0.4.x，
  但 dial 协议侧行为一致（`proto: 2`、11 个 caps）。

**凭证 scope 与 bundle 行 id**：凭证 scope 与 bundle 行 id 都是 **`dial-connector`**。
旧 scope `m5-connecter` 下的凭证记录在启动时**自动迁移**到新 scope
（`src/devices.js` 的 `LEGACY_SCOPE`，令牌哈希随记录搬走；迁移完成前读记录还会回落到
旧 scope）——**不需要重新配对**。若 profile 的 `cordis.patch.yml` 曾按行 id 覆盖过
`config`，行 id 必须用 `dial-connector`（bundle patch 语义是整行替换 `config`，不合并）；
本机与主机 B 的 profile 都没有覆盖过该行。

### M5Dial 真机验证现状（2026-12-18）

- **构建（主机 B）**：`m5dial_idf.bin` **0x23cb10**（app 分区 0x280000，余 0x434f0 / 11%），
  静态 **DIRAM 192,618 B / 56.36%**，IRAM 16,384 B / 100%。
- **烧写（主机 B）**：`idf.py -p /dev/ttyACM0 -b 460800 flash` 成功（esptool Hash OK，
  hard reset）；启动无 panic/WDT，WiFi 连接 `<WiFi SSID>` 得到 `192.168.x.x`，
  SSE `hello: proto=2 caps=11 rows=16`。
- **真机连续待答（通过）**：从根会话连续两条提问，设备串口序列为
  `answer ok (status=200)` → `ui: 答后就地前进到下一条待答` → 装载第二条 →
  `answer ok (status=200)` → `ui: 答后已无待答，退出待答页`；两道题均在 M5Dial 作答
  （Q1「能显示」、Q2「已前进」）。
- **UI 渲染**：主机 B 上 `render.py --page pending/approval` 通过；截图在
  `shared/docs/images/m5dial-{pending,approval}-2026-12-18.png`。
- **当前限制**：上述真机验证记录于 2026-12-18，当时设备配对本机（运行中 v0.9.1），
  覆盖的是**固件连续待答 UI**，不是 主机 B v0.10.0 gateway 的真实设备路径；设备当前配对状态
  与 gateway 真实设备路径仍待复核（本机已升至 0.4.1-alpha.1 并热重载 v0.10.2，可作为复核环境）。
  测试期间本机的 detail GET/PATCH 多次 1.5 s 超时（SSE/POST 正常），部署时应复核宿主 detail 延迟。

### 仍开放的事项

- **`sessionProjections` 是否进 `inject`**：已确认 `dsh-base` 全 profile 挂载（本插件用
  `ctx.get?.` 取并整体降级，不进必需列表）；若后续确认所有 profile 恒挂载，可考虑升级为 `inject`。

**改这个插件时请先知道这四件事**：

1. **插件不拥有任何原始定时器**。所有延时走宿主 `std:timer` 服务（`ctx.timeout` / `ctx.interval`）。
   冒烟里有断言守着这条。宿主 `std:timer` 只保证生命周期（归插件 fiber 所有，卸载即回收），
   **不隔离异常**：回调抛错仍是 `uncaughtException`，会被 fail-loud 处理器 `process.exit(1)`，
   因此每个 timer 回调必须自己兜错。**待答交互本身不设任何超时**，所以 `src/pending.js`
   里一个定时器都没有。
2. **待答交互是 Cordis 瀑布流**，插件以 `{prepend: true, global: true}` 注册
   `approval/request` 与 `user-questions/request`。`next()` 每个请求**只调用一次**。
   两条链的"无人应答"表现**不同**：审批链解析 `'unavailable'`，提问链**以 `NO_PROVIDER` 拒绝**
   ——两者都只是"没人接"，插件都必须继续等设备。
   **插件是转发器，不是裁决者**：插件**不设自己的超时**，请求完全由 dsh 原生链路主导——
   Web GUI 卡片照常可答、晚答照常生效；没人应答就一直等。插件绝不掐断 dsh 本会继续等待的请求。
   **设备作答只经 owner gateway client 的 `gateway.reply`（`$events/result`）结算，
   禁止重新引入直接 `entry.resolve`**；未绑定到 gateway 的请求设备作答返回
   `503 {"error":"unavailable"}`，无回退。
   冒烟里有专门的回归用例守着这条（假 `next` 抛 `NO_PROVIDER`；C4/C4.1 断言）。
3. **路由前缀不带尾斜杠**，且 `/api/dial/v1/sessions` 是唯一的前缀路由——WebServer 的 exact 路由
   按 pathname 逐字匹配、不支持路径参数，故 `/sessions/<id>` 只能由它承接：handler 从 remainder
   解析 id、按 `req.method` 分派 GET/POST/PATCH，其余方法回 `405` + `Allow: GET, POST, PATCH`。
4. **设备令牌是宿主级授权**：代答让设备可以替宿主 agent 作答，`pending.key` 也不是密钥
   （每台已配对设备都读得到详情）。这是有意的安全面扩大，改动前请读 5.1.1 与第 8 节。

---

## 1. 功能总览

| 能力 | 说明 |
|---|---|
| 管理界面 | Web GUI 设置面板的「Dial 连接器」页：待配对审批、按码批准、设备撤销、局域网发现列表、邀请配对 |
| 会话列表 | 取**根会话**（排除 `origin: 'subagent' \| 'side'`），过滤空白会话后分**两组**：`unread[]`（时间倒序）+ `normal[]`（状态档 **running > question > approval > failed > idle > cold**，同档创建时间倒序）；**并集恰好 `sessionsShown`（16）**、未读优先占格；整表由 SSE `list` 帧推送（无 REST 列表），设备侧按布局拼装（见 5.1） |
| 全局未读展示 | 行与详情携带 `unread` / `unreadFailed`（口径：宿主 `ctx.sessionStatus` 读记录，与 Web GUI 共享）；未读组**优先占格**、组内时间倒序；设备进入会话页时 `PATCH {"state":"read"}` 标记已读（见 5.1.2） |
| 会话详情 | 标题、状态、轮/步、模型、耗时、**精确 token 口径**、**token 分类明细 `byKind`（估算口径，见 5.2.1）**、最后一条用户消息与助手回复（尾部截断）；`?view=tail` 只取最后一条助手回复 `{id, text}`（见 5.1） |
| 会话状态细分 | 六值状态 `running` / `question` / `approval` / `failed` / `idle` / `cold`；`pending` 正文与 `failure` **只在详情**，行只有 `pendingKind` 标记（见 5.1.1） |
| 设备代答 | 设备可对**根会话**的待答提问/审批作答（`POST /sessions/<id>`，体带 `kind`），与 Web GUI 并行竞答，先应答者生效；作答经 owner gateway client 结算（见 5.1.1） |
| 实时推送 | SSE **三帧**：`hello`（能力协商 + 首帧完整列表）、`list`（两组列表全量替换）、`tail`（流式尾巴节流）；状态/待答/失败并入 `list` 行字段（见 5.3） |
| 配对 | Dial 屏显 6 位码 → 管理页批准（点按钮或按码批准）→ Dial 按旋钮确认 → 下发设备令牌 |
| 设备管理 | 已绑定设备列表 / 撤销；局域网发现（配对模式广播）与邀请配对 |
| 鉴权 | 每设备独立 256 位令牌；主机只存 SHA-256 哈希；令牌仅授予受限 `device` Peer |

---

## 2. 安装与配置

### 2.1 安装

```sh
# 把本仓库拷到运行 dsh 的机器后：
dsh plugin --profile web add /path/to/dsh-dial-connector
```

- 本包既是插件又是 bundle：`cordis.patch.yml` 里的行 `dial-connector` 指向本包自己，
  因此**没有兄弟目录依赖**，单独拷贝这一个目录即可。
- 安装后重启 dsh（或在启用 HMR 的 profile 中热加载）。
- 本地开发时可用 `link:` 方式安装，使源码改动在 profile 重新合成时直接生效。
  注意 `link:` 不会替被链接的包安装它自己的依赖，所以**首次开发要先在包目录里执行
  `pnpm install`**（把 `@deepseek-ai/schemastery` 装进包目录的 `node_modules/`）。
  从 npm 安装时不需要这一步，`dependencies` 会自动生效。

### 2.2 前置条件（重要）

1. **局域网监听**：dsh 默认只监听回环地址。设备要连上，必须以局域网 IP 启动：
   `dsh web --host 192.168.x.x`（不支持 `0.0.0.0`）。
2. **Host 校验**：Connection 对所有 `/api` 前缀请求校验 `Host` 头。设备请求的 `Host: 192.168.x.x:3080`
   等于监听地址字面量即可通过；若经过反代/端口映射，需要把对外地址加入 Connection 的 `trustedHosts` 配置。
   这条校验对**匿名路由同样生效**，所以配对接口也必须带正确的 `Host`。
3. 设备与主机在同一局域网、无 AP 隔离（已确认）。

### 2.3 配置字段（bundle patch 行 id：`dial-connector`）

| 字段 | 默认 | 说明 |
|---|---|---|
| `discoveryPort` | `48183` | UDP 发现端口；`0` 关闭发现功能 |
| `maxDevices` | `8` | 已绑定设备上限 |
| `pairingTicketTtlMs` | `120000` | 配对票据有效期（15s–1h） |
| `maxPendingPairs` | `8` | 同时保留的配对票据上限 |
| `pairCreatePerMinute` | `12` | 每来源 IP 每分钟配对创建上限 |
| `sessionsShown` | `16` | 设备端会话列表条数（旋钮 16 格） |
| `detailTailChars` | `1200` | 详情接口返回的末条回复最大字符数 |
| `liveTailIntervalMs` | `300` | SSE 打字尾巴最小间隔 |
| `listFrameIntervalMs` | `1000` | SSE 列表帧最小间隔 |
| `corpusTtlMs` | `30000` | **冷会话快照**的有效期（1 s–10 min）。宿主列出冷会话的唯一入口会遍历持久化根目录，所以快照最多每 TTL 刷新一次，事件驱动的列表重建不扫描目录 |

**不设未读组单独上限**（无 `unreadShown`）——未读优先占格、总上限 `sessionsShown`（16）已足够。
`sessionsShown` 是 `normal[]` + `unread[]` 两组的**并集**上限。

覆盖方式：`cordis.patch.yml` 对 id `dial-connector` 的行做整行替换（bundle patch 语义：替换整行 config，不合并）。

---

## 3. 配对流程（两端时序）

```
M5Dial（配对模式）                          dsh 插件                                  主人（浏览器）
  │ 长按旋钮进入配对：生成本机 deviceId+secret   │                                          │
  │ 屏显 6 位码；开始 UDP announce 广播        │                                          │
  │ POST /api/dial/v1/pair ──────────────────▶│ 建票据 {code, ip, ttl}                    │
  │                                           │◀── /dial RPC: summary ───────────────────│ 管理页看到
  │                                           │    （名称/IP/码/倒计时）                  │ 名称+IP+码
  │                                           │◀── /dial RPC: approveByCode ─────────────│ 输码或点"批准"
  │                                           │ 生成 token，写凭证记录（只存哈希）         │
  │ POST /api/dial/v1/pair/status ───────────▶│ {state:'approved', token, host}           │
  │ 屏显"绑定到 <主机名>？"                    │                                          │
  │ 用户按旋钮确认 → 令牌写入 NVS              │                                          │
  │ 之后所有请求带 Authorization: Bearer       │                                          │
```

- 管理侧操作不走 HTTP 路由，而是 owner-only 的 `/dial` Connection RPC 通道
  （`summary` / `approve` / `deny` / `approveByCode` / `revoke` / `invite`，见 5.5）。
- 重复 POST `/pair`（相同 deviceId+secret）幂等返回原票据，不续期——对应 dsh 自带 pairing 的恢复语义。
- 同一票据“拒绝”后不可再批准；首个决定生效。
- 已批准票据在 TTL 内可重复拉取同一 token（丢失响应恢复），TTL 过期即销毁。
- 管理页还提供“撤销设备”（删除凭证记录，令牌立即失效）。

---

## 4. 鉴权机制

### 4.1 设备令牌

- 格式：`dshdial-<deviceId>.<secret>`；`deviceId` 形如 `d<12位小写字母数字>`；`secret` 为 256 位 randomBytes 的 base64url（43 字符）。
- 主机侧存储：凭证 seam 记录 `dial-connector/device-<deviceId>`（`kind: 'grant'`），payload 只含
  `tokenHash = SHA-256(整个凭证字符串)` 与名称/时间戳/IP，**不存明文**。撤销 = 删除记录。
- 请求头：`Authorization: Bearer <凭证>`；校验在内存哈希表上进行，`timingSafeEqual` 常数时间比较，认证热路径全同步。

### 4.2 Peer 与权限隔离

- 插件通过 `ctx.connection.authentication.register(provider)` 注册验证器；通过后用
  `ctx.connection.createPeer({ principal: { kind: 'device', deviceId, name }, interactions: 'none' })` 发放 **每设备一个复用的 Peer**。
- `kind: 'device'` 是本插件自定义的 principal 类型（DSH 内置的类型只有 `owner`），但 Connection
  在运行时不对 principal 做任何校验，因此该 Peer 可用；`interactions: 'none'` 使其不参与事件转发，
  也不具备 `/api` 通道与远端调用的任何权限（那些接口只认 owner）。
- 管理通道要求 `peer.principal.kind === 'owner'`（浏览器 Cookie / Token 登录），设备令牌无法调用。
- 设备 Peer 的 `interactions` 仍是 `'none'`：**代答动作由 Host 侧插件执行**（插件在 Host 侧接管瀑布流
  并经 gateway 结算），所以设备令牌获得了“代答权”（可以让 agent 执行原本被拒绝的工具），
  但**没有** `/api` 通道与远端调用的任何权限。

### 4.3 路由准入策略（重要）

WebServer 的路由 `auth` **默认是 `required`**：没有声明时，无凭据的请求会在到达处理器之前被拒。
本插件的 4 条路由注册全部显式声明：

| 路由 | `auth` | 含义 |
|---|---|---|
| `POST /api/dial/v1/pair`、`POST /api/dial/v1/pair/status` | `anonymous` | 设备尚未配对，没有凭据；Connection 的 Host/Origin 来源校验仍然生效 |
| `GET /api/dial/v1/stream` | `required` | 必须携带设备 Bearer 令牌，处理器再校验 `principal.kind === 'device'` |
| `GET\|POST\|PATCH /api/dial/v1/sessions/<id>`（**同一条 prefix 路由**，handler 内按方法分派） | `required` | 必须携带设备 Bearer 令牌，处理器再校验 `principal.kind === 'device'`；其余方法 `405` + `Allow` |

管理功能不在 HTTP 路由上，而在 `/dial` RPC 通道（见 5.5）：通道入口统一判定
`peer.principal.kind === 'owner'`，设备令牌连通道都进不去。

> **前缀路由不带尾斜杠**：WebServer 的前缀匹配是「路径等于前缀，或以 `<前缀>/` 继续」。
> 前缀写成 `/api/dial/v1/sessions/` 时，比较用的 `<前缀>/` 变成双斜杠，请求会全部落到
> SPA 兜底并得到 404。本插件唯一的前缀路由因此写作 `/api/dial/v1/sessions`；exact 路由按
> pathname 逐字匹配、不支持路径参数，故 `/sessions/<id>` 由这条前缀路由承接——handler 从
> remainder 解析 id 并按 `req.method` 分派；bare 前缀与任何尾部子路径一律 404。

### 4.4 加密与已知限制（按需求降级说明）

- **按你的决定，本版本使用纯 HTTP，不做 TLS**：链路上内容（会话标题、回复文本、令牌）为明文，仅做身份认证与准入控制。局域网内的被动监听者可读到对话内容；主动中间人在**配对瞬间**可截获令牌。
- 升级路径（接口协议不变）：dsh 侧 WebServer 开启 `tls` 配置（自签证书即可），Dial 侧在配对时额外钉扎证书指纹（SHA-256），随后所有请求改走 HTTPS。固件协议字段已预留 `protocol` 字段用于此切换。
- 配对路由是匿名的，受 WebServer 的 Host/Origin/Fetch-Metadata 源策略约束，另有每 IP 限流、票据数量上限与 TTL。

---

## 5. 设备协议（v2）

所有 JSON；字符集 UTF-8。设备端点要求 `Authorization` 头（除配对端点外）。`proto` 为 **2**。
会话列表**没有 REST 端点**——它整表由 SSE `list` 帧推送，重连靠 `hello` 帧对齐（无游标补差）。
唯一权威规格是 `PROTOCOL.md`；本节是宿主侧概览。

### 5.1 端点与会话资源

| 方法/路径 | 鉴权 | 请求 | 响应 |
|---|---|---|---|
| `GET /api/dial/v1/stream` | 设备 | — | SSE 流（见 5.3）；并发上限 8，超出 `507 {"error":"capacity"}` |
| `GET /api/dial/v1/sessions/<id>` | 设备 | 可选 `?view=status\|tail` | `SessionDetail`（`view=status`，省略同）；`view=tail` → `{id, text}`；未知 id → `404 {"error":"not-found"}` |
| `POST /api/dial/v1/sessions/<id>` | 设备 | `{kind:"question"\|"approval", key, answers[]\|outcome}` | `200 {"ok":true}`；错误码见 5.1.1 |
| `PATCH /api/dial/v1/sessions/<id>` | 设备 | `{"state":"read"}` | `200 {"ok":true}`；标记已读（全局读位，幂等）；`400`/`404`/`503` 见 5.1.2 |
| `POST /api/dial/v1/pair` | 匿名 | `{deviceId, name, code, secret}`（`code` 必填，缺则 400） | `{state:'pending', ticketId, expiresAt}`；错误：`400 invalid`、`413 too-large`、`429 rate-limited`、`507 capacity` |
| `POST /api/dial/v1/pair/status` | 匿名（票据身份） | `{deviceId, ticketId, secret}` | `{state:'pending',expiresAt}` / `{state:'denied'}` / `{state:'unknown'}` / `{state:'approved', token, host:{port,protocol,name}, expiresAt}` |

> **`/sessions/<id>` 是一条路由**：WebServer 的 exact 路由按 pathname **逐字**匹配、不支持路径
> 参数，故它注册为 `/api/dial/v1/sessions` 这一条 **prefix 路由**，handler 从 remainder 解析 id、
> 按 `req.method` 分派 GET/POST/PATCH；**其余方法 → `405` + `Allow: GET, POST, PATCH`**（OPTIONS
> 的正当用途由此表达）。

`SessionRow`（`list` 帧里的一行，**不含** `failure`/`cwd`/`pending` 正文，正文只在详情 GET）：

```json
{
  "id": "…", "title": "旋转按钮程序",
  "status": "running | question | approval | failed | idle | cold",
  "queued": 2,
  "unread": false, "unreadFailed": null,
  "createdAt": 1700000000000,
  "pendingKind": "question | approval | null",
  "tokens": { "pressure": 12345, "contextWindow": 131072 }
}
```

`tokens` 未知时**整个字段为 `null`**（不用 0 伪造），且仅对**活动中的会话**给值（冷会话为
`null`，避免为列表整卷回放日志）。`pendingKind` 只是 kind 标记；`pending` 正文（含 `key`）**只在详情 GET**。

**选席与排序（两组）**：宿主先过滤不可见会话（blank/hidden，见下），再分**互斥**两组：

- `unread[]`：未读会话，组内**按时间倒序**（排序键 = 最后观察到的 `turn/end` 时刻 `turnEndTimes`，
  缺失回退 `createdAt`；**新→旧**）。
- `normal[]`：其余会话，**保留原有状态档排序** `running(5) > question(4) > approval(3) > failed(2) > idle(1) > cold(0)`，
  同档 `createdAt` **从新到旧**。

**并集恰好 `sessionsShown`（默认 16）**：未读组**优先占格**（未读超过 16 时截到 16），剩余名额由
`normal` 补齐。**不设未读组单独上限**（无 `unreadShown`）。两阶段：先按内存事实排序截取，再只对入选行
取标题与压力（token 优先读 `src/projections.js` 的 `sessionProjections` 内存表，缺失才回退
`tokenMeter.contextPressure`，仅对入选 ≤16 行）。**设备侧按布局拼装**（ROW = `unread` 置顶 + `normal`；
WHEEL = `normal` + `reverse(unread)` 沉底），切换布局零协议动作（布局存设备 NVS）。

空白会话过滤：列表在 `slice(0, sessionsShown)` **之前**隐藏"从未启动"的会话，
当且仅当三条件同时成立：`blank`（日志中从未出现 `turn/start`）、无折叠标题、无 agent 活动
（不存在，或非 running 且 inbox 为空）。活动会话用同步的 `sessionQuery.getListMetadata`，
冷会话用 `sessionProjectionCache`（零 IO；0.3 为 `checkpointRowsForHeader` 原始行读，
pre-0.3 为 `cachedSnapshot`，见 §6），缓存未命中视为可见（与宿主
Web GUI 的 "unknown and visible" 策略一致）。被过滤会话按 id 请求详情仍返回 200。

**语料新鲜度**：列表的语料 = 活会话（宿主内存，实时）+ 冷会话（快照，最多每
`corpusTtlMs` 刷新一次）。因此**新出现在别的进程里的冷会话**最迟一个 TTL 后进入列表；
本进程里新建的会话是活的，立刻可见；本进程里关掉的会话（`session/disposed`）立刻让快照过期，
下一次重建即刷新。事件驱动的重建（`agent/status`、`session/event`、`session/created` …）
不触碰持久化根目录。

`SessionDetail`（`view=status` 的正文；`pending` 正文、`failure`、`cwd` **只在这里**出现）：

```json
{
  "id": "…", "title": "…", "status": "running", "queued": 0, "live": true,
  "pending": null,
  "failure": null,
  "turn": 3, "step": 2, "stepOpen": true, "elapsedMs": 42000,
  "model": { "provider": "deepseek", "model": "deepseek-chat" },
  "cwd": "…", "createdAt": 1700000000000, "cursor": 148,
  "tokens": {
    "usage":   { "uncachedInputTokens": 12000, "outputTokens": 800, "cacheReadTokens": 3000, "cacheWriteTokens": 500 },
    "pressure": { "pressureTokens": 12345, "projectedTokens": 12800, "contextWindow": 131072 },
    "byKind":  { "system": 1000, "tools": 5000, "conversation": 2000, "other": 0, "total": 8000, "source": "estimated" }
  },
  "lastUser": { "text": "帮我写个…（≤200字符）", "at": 1700000000000 },
  "lastAssistant": { "text": "…（尾部 ≤detailTailChars）", "at": 1700000000000, "interrupted": false },
  "stats": { "turns": 2, "steps": 3, "llmMs": 1500, "toolMs": 700, "ttftMs": 320, "ttftSteps": 2, "decodeMs": 980, "decodeTokens": 640 },
  "generatedAt": 1700000000000
}
```

`stats`（caps `stats.session`）：宿主 `sessionStats` 投影的八字段映射
（全日志口径：`turns`/`steps` 为已闭合步数计数，`llmMs`/`toolMs`/`ttftMs`/`decodeMs`
为墙钟毫秒和，`ttftSteps` 为记录到首 token 的步数，`decodeTokens` 为同批步的
provider 输出 token 和）。投影缺失、降级详情或任一字段不是非负数 → `null`。
**列表行永远不带 `stats`**（列表成本敏感，AGENTS §1.5）。

冷会话的日志无法装配（缺持久化 provider、日志损坏）时，详情接口仍返回 `200`，字段为空并附
`"degraded": true`，而不是报错——列表里选得中的条目不会出现“打不开”的情况。

**`view=tail`**：返回 `{id, text}`——该会话**最后一条助手回复**正文，按 `detailTailChars`（1200）截断；
没有则 `text: null`。实现**复用详情折叠的 `lastAssistant`**（同一条 `observeSession` + fold 缓存路径，
不另写解析、不重复截断），是**单会话读**（observation 租约用完即释放），不在事件回调里调用。
降级详情（`degraded: true`）的 `lastAssistant` 为 `null`，故 tail 也回 `text: null`。

#### 5.1.1 会话状态口径与设备代答

**状态口径**（`SessionRow.status` 与 `SessionDetail.status` 取值集合）：

| status | 含义 |
|---|---|
| `running` | agent 正在生成 |
| `question` | agent 在运行中，等待人类回答（`ask_user_question` 类提问未决） |
| `approval` | agent 在运行中，等待人类审批（`approval.request` 未决） |
| `failed` | 有 agent、不在跑，且**上一轮以执行错误收尾**（`idle` 的细分） |
| `idle` | 有 agent、无未决交互（**包含**“输入已进 inbox 但 driver 未被唤醒”这一情形） |
| `cold` | **没有活动 agent**（对应宿主的 `agentAvailable === false`） |

- `question` / `approval` 是 `running` 的**细分**：宿主在提问/审批期间 agent 状态仍是 `running`
  （提问发生在工具执行内部），所以“等待回答”与“运行中”在宿主侧本来无法区分，是插件自己细分的。
- 三种人类参与形态（普通提问 / 计划评审 / CUA 授权）都归入 `question`，因为 `intent` 不进会话事件，
  日志侧无法区分。
- `normal[]` 组内排序：**running > question > approval > failed > idle > cold**，同级按 `createdAt` 倒序。
- `failed` 的口径 = 宿主 `turn/end` 的 `reason.kind === 'error'`（与 `ctx.sessionStatus` 记的
  `failed` 字段、Web GUI 的红色 failed 角标同源）。**只覆盖“这一轮崩了”**：被用户中止
  （`aborted`）、输出到上限（`max-tokens`）、pre-step 被拒（`blocked`）都不算失败。
  **工具失败看不见**——工具报错但 agent 兜住继续跑，这一轮仍以 `completed` 结束。
  下一轮 `turn/start` 会清掉该标记；插件重载后也丢失（事件没有 backlog）。
- **固件侧必须注意**：未知 `status` 一律回退 `idle`（不要显示成离线）。

**`pending` 与 `failure` 只在详情**：`pending` 正文（含 `key`）与 `failure` **只出现在 `SessionDetail`**，
**不进 `list` 行**（行只有 `pendingKind` 标记；失败标记由详情页展示）。`pending` 无待答交互时为 `null`：

```json
"pending": { "key": "…", "kind": "question", "callId": "…", "questions": [{ "id": "q1", "question": "要继续吗？", "options": [{ "label": "继续" }] }] }
```

审批时 `kind` 为 `"approval"`，并带 `tool`、`reason`（`callId` 可选）。`key` 由插件生成，
与该次待答交互同生命周期；已结算的交互保留其 `key`，以便设备重试时得到 `409 already-answered`
而非 `404 not-found`。`failure` 形如 `{ "message": "模型不可用", "code": "LLM_UNAVAILABLE" }`，
只有 `status === "failed"` 时非 `null`。

**设备代答（`POST /api/dial/v1/sessions/<id>`，提问 + 审批合并为一条）**：

| `kind` | 请求体 | 说明 |
|---|---|---|
| `question` | `{kind:"question", key, answers:[{id, selected:[…], custom?}]}` | `answers` 必须为每道待答问题各命名恰好一次（与宿主 `ctx.userQuestions.answer()` 契约一致） |
| `approval` | `{kind:"approval", key, outcome}` | `outcome` 取值 `allowed-once` / `rejected` / `cancelled`（**不含** `unavailable`——那是宿主内部的 fail-closed 值） |

成功 `200 {"ok":true}`。插件内部由 `src/pending.js` 的**统一入口** `reply(sessionId, kind, key, payload)`
按 `kind` 分派到 `answerQuestion` / `answerApproval`。

| 错误情形 | 响应 |
|---|---|
| 方法非 GET/POST/PATCH | `405 {"error":"method-not-allowed"}` + `Allow: GET, POST, PATCH` |
| `key` 缺失 / `kind` 未知 / `answers`、`outcome` 非法 | `400 {"error":"invalid"}` |
| 找不到对应待答项 | `404 {"error":"not-found"}` |
| 已被别处答过 | `409 {"error":"already-answered"}` |
| 待答项未经 gateway 转发（未绑定 eventId）或 gateway 结算失败 | `503 {"error":"unavailable"}` |

**应答是怎么发生的（经 owner gateway client 结算）**：宿主侧的待答交互是
Cordis **瀑布流（waterfall）**——`approval/request` 与 `user-questions/request` 两种事件，
由宿主按链依次交给回答者；**先应答者生效**，其余回答者被撤回。dsh 0.3 的
`dsh-api-remotes` 把这些瀑布流转发给 **gateway 的 owner 事件流**（`$events`）：
插件的 `src/gateway-client.js` 以 owner Peer 打开该流，收到 `waterfall` 帧后由
`src/pending.js` 的 `bindForwarded` 按 eventId 绑定到本地待答 entry（审批按
`callId`，`toolName+reason` 兜底；提问按 `wait.callId`，规范化问题指纹兜底）。
设备作答时插件**不直接 resolve 瀑布流**，而是经 `$events/result` 信封
（`gateway.reply(eventId, {kind:'result', value})`，同一 owner Peer）结算：
gateway 结算后宿主瀑布流的 `next()` 自然返回设备答案，**浏览器投递收到 `cancel`**。

插件在 Host 侧以 `{prepend: true, global: true}` 注册自己的监听器，因此：

- **并行**：插件立即调用 `next()` 委托给下游（**Web GUI 的卡片照常弹出**），同时把请求开放给设备。
  Web 端与设备端**谁先应答谁生效**。
- **Web 端能看到设备选了什么**：设备作答经 gateway 结算后，这个值作为瀑布流的返回值
  交给宿主（gateway 同时向浏览器投递发 `cancel`，GUI 卡片被撤回），
  于是答案**由宿主写进会话日志**——提问走 `ask_user_question` 的工具结果，审批走 `approval/decided`。
  Web GUI 的“已回答”卡片读的就是日志，所以**设备答的和人答的，Web 端都能看到，无需任何 UI 改动**。
  > 一处口径差异：宿主的 **timed** 提问在超时后才被回答时，GUI 会额外写一条
  > `user/message`（`source.kind = 'user-question-reply'`）；设备作答走的是同一条瀑布流，
  > 但**不**写这条消息，因此 timed 提问的“晚到回答”在对话里的呈现与 GUI 略有不同。
  > legacy 提问（默认模式）没有这个差别——GUI 走的也是瀑布流。
- 链上无人应答时（**审批链解析为 `'unavailable'`、提问链以 `NO_PROVIDER` 拒绝**——两者都只是
  “没人接”，不是决定），插件**继续等待设备**。
- **插件不设任何自己的超时**：插件是转发器，不是裁决者。请求完全由 dsh 原生链路
  主导——Web GUI 卡片照常可答、晚答照常生效；**没人应答就一直等**（legacy
  `ask_user_question` 本身也没有宿主侧超时：`dsh-tool-ask-user/src/index.ts` 不声明
  `timeoutMs`）。插件绝不掐断 dsh 本会继续等待的请求，也绝不拿一个空的答案批次冒充
  “人类什么都没说”。工具调用被取消时审批以 `'unavailable'` 收场、提问拒绝 `ASK_ABORTED`。
- **无回退**：设备作答的唯一结算通道是 `$events/result`。entry 未被
  gateway 帧绑定（流断开、事件早于插件注册、宿主未转发）或信封结算失败时，
  作答返回 `'unavailable'` → `503`；**没有**直接 resolve 回退。设备端据此显示
  RETRY 并允许重提交。**禁止重新引入直接 `entry.resolve`**（冒烟 6l 静态断言守着）。
- **连续待答（协议零变更）**：同一会话可以挂多条待答；详情只投影
  **队首**（最旧一条）。设备答完当前 `pending.key` 后，gateway 结算使该条关闭，
  下一次详情 GET 的 head 自动变为下一条（key 变化）；固件侧据此在同一
  待答页自动前进，不跨会话跳转。**一条 `questions[]` 内多问题的批量作答仍须
  Web UI**（设备只逐条答队首）。
- 插件只接管**根会话**的待答交互；subagent / side conversation 的请求原样 `next()` 委托，行为不变。
- **安全面**：设备令牌因此获得“代答权”（可以让 agent 执行原本被拒绝的工具）。设备 Peer 的 `interactions`
  仍是 `'none'`，设备本身**不能**调用 `/api` 通道或远端 RPC；代答动作由 Host 侧插件执行（见 4.2）。
  ⚠️ `pending.key` **不是密钥**：它只出现在**详情 GET**（`GET /sessions/<id>`）的 `pending` 正文里，
  而任何已配对设备都能读详情，因此**任何一台已配对设备都能代答任何根会话**——设备令牌是宿主级的授权，
  不是会话级的。`pending.key` **不得进日志、不得进 `list` 帧**（行只有 `pendingKind` 标记）。

#### 5.1.2 宿主全局未读与设备标记已读（PATCH）

**口径来源**：宿主 `ctx.sessionStatus` 服务（`client-ui-session-status` 包，只有 Web
profile 挂载）的内存读记录 `{completedTurn, failed, readTurn, manualUnread}`。
未读口径是**宿主全局读位**，不是每设备未读——dial 与 Web GUI 共享同一读位。

- **未读判定**：存在读记录且（`manualUnread` 或 `completedTurn > readTurn`）；
  **无记录 = 已读**。与 Web GUI 的公式一致（仅差“当前查看中”的一帧级例外窗口，
  设备侧忽略）。
- **字段**：行与详情的 `unread` / `unreadFailed`，取值 `true | false | null`
  （`null` = 读位不可用：headless 无服务，或记录形状异常降级）。
  `unreadFailed` = 未读且最后一个完成 turn 以执行错误结束。
- **只有服务运行期间结束的 turn 产生未读**（历史首次观察即视为已读）；记录只存内存，
  dsh 重启即失。Web GUI 打开会话会自动推进读位；GUI 的“标记未读”同样计入。
- **选席与展示**：见 5.1——未读组**优先占格**，组内**时间倒序**（`turnEndTimes`，缺省回退
  `createdAt`，新→旧）。
- **标记已读**：`PATCH /api/dial/v1/sessions/<id>`，体**必须**是 `{"state":"read"}`，调宿主
  `mark(id, {type:'read', throughTurn})`，推进全局读位并清手动标记（幂等）。
  **全局写**：dial 标记已读会同步清掉 Web GUI 的未读（反之亦然）。
  **已读只在进入会话页时发**是**固件责任**——宿主不自行推断（仅在列表看到/滚动过不算已读）。
- **读位变化不产生会话事件**：设备自己 `PATCH` 已读后，宿主主动触发一次 `list` 重刷
  （`sse.requestList()`），未读点立即清；Web GUI 侧的读位变化没有事件，设备在**下一次
  `list` 帧**（任何会话事件触发）或重连 `hello` 时拾取。

| 错误情形 | 响应 |
|---|---|
| 方法非 GET/POST/PATCH | `405 {"error":"method-not-allowed"}` + `Allow: GET, POST, PATCH` |
| 体不是 `{"state":"read"}`（其它 state / 缺体） | `400 {"error":"invalid"}` |
| 会话不存在 | `404 {"error":"not-found"}` |
| `sessionStatus` 缺失（headless）/ 服务关闭中 / 写入失败 | `503 {"error":"unavailable"}` |

**读记录访问方式**：宿主没有官方读取 API（公开方法只有 `mark` / `follow`），插件以
防御性检查直接读服务的 `records` Map（内部实现，TS `private`）：`instanceof Map` +
逐字段类型校验，异常即降级 `null`；引擎范围 `^0.3.0-rc.3 || ^0.4.0-alpha.1 || ^0.4.1-alpha.1`（该形状在 0.4.1-alpha.1 未变，已核实）。
`follow()` 不采用（Host 侧调用语义未验证）。
实现见 `src/reading.js`：服务通过 `ctx.get('sessionStatus')` 取（**可选注入**，
headless 下为 `undefined`，一切降级为 `null` / `503`）。

### 5.2 token 口径定义（精确口径）

| 字段 | 来源 | 含义 |
|---|---|---|
| `tokens.usage.*` | 投影 `tokenUsage`（token-meter 注册） | **Provider 实报**的整卷累计：未缓存输入 / 输出 / 缓存读 / 缓存写（四个桶互斥，reasoning 已含在 output 内） |
| `tokens.pressure.pressureTokens` | 投影 `contextPressure` | 最近一次请求 Provider 实报的 prompt 侧占用（不含输出） |
| `tokens.pressure.projectedTokens` | 同上 | 下一次请求的预估占用 = 实报锚点 + 表面增量重估 |
| `tokens.pressure.contextWindow` | 同上 | 最新已知路由容量 |
| `tokens.pressure` / `tokens.contextWindow`（列表行） | `src/projections.js` 内存表（优先）→ `ctx.tokenMeter.contextPressure()`（回退） | 仅 `pressureTokens/contextWindow` 的廉价读取，只对入选 ≤16 行 |
| `tokens.byKind.*` | 投影 `contextBreakdown`（内存表优先，`observeSession` 回退） | 启发式构成估算（**非** provider 实报），口径见 5.2.1 |

冷会话详情通过 `ctx.sessionQuery.observeSession(id, {projectionMode:'all'})` 一次性取得 header/events/投影基线（内部带按修订号缓存的 LRU），并把租约释放回查询引擎。

#### 5.2.1 `byKind` 分类口径（估算）

宿主 `dsh-token-meter` 的 `contextBreakdown` 投影按固定密度启发式（约 4 字符/token）
给上下文构成定价；插件直接映射三桶，不重扫事件、不改宿主：

| byKind 字段 | 来源桶 | 说明 |
|---|---|---|
| `system` | `systemTokens` | 存活的非空 system/message 节点 |
| `tools` | `toolsTokens` | **仅**最新 request/header 的工具 schema；tool_call 参数与 tool result 是表面节点，归 `conversation` |
| `conversation` | `messageTokens` | 其余全部可见表面节点（user / assistant / tool result / developer，含 reasoning 与附件） |
| `other` | — | **恒为 0**：三桶穷尽全部表面内容，没有残差桶 |
| `total` | 三项和 | 构成近似和，**与 `pressureTokens` 系统性偏离（低估方向）** |
| `source` | — | 只有 `estimated` / `unknown`，**永远不会有 `provider`** |

投影缺失或冷会话降级（`degraded: true`）时返回统一 unknown 形状
`{system:null, tools:null, conversation:null, other:null, total:null, source:"unknown"}`，
固件对 `unknown` 退回单一进度环。

**固件验收注意**：宿主投影源码注释原文 "present these as approximations of
composition, never as a total"——四段色带之和明显小于压力环已填充段属预期，
请勿按"色带填满压力环"验收（需求文档 §2.1 约束 2 已预留该不一致的处理）。
语义边界的正式回传见 `REQUIREMENTS-token-by-kind.md` 第 7 节。

### 5.3 SSE 事件（`GET /api/dial/v1/stream`）

只有三帧：`hello` / `list` / `tail`；状态 / 待答 / 失败等事实并入 `list` 行字段，
**没有**独立的 `status` / `pending` / `message` / `agent-error` 帧。
`event:` 名与 `data:` JSON：

| event | data | 触发 |
|---|---|---|
| `hello` | `{proto:2, caps:["push.list","list.split","detail.view","session.state","tokens.byKind","status.pending","status.failed","status.unread","answer.question","answer.approval","stats.session"], time, list:{normal:[…], unread:[…]}}` | 建流即发；能力协商 + 首帧完整列表（**重连对齐靠它**） |
| `list` | `{normal:[…], unread:[…], generatedAt}` | 任何列表相关变化后，按 `listFrameIntervalMs`（1 s）合并窗口；**全量替换**，无增量、无游标 |
| `tail` | `{id, text}` | 助手流式输出，按 `liveTailIntervalMs`（300 ms）节流；`text` 为当前正在打字回复的累积文本（≤ `TAIL_KEEP_CHARS`，会话页用） |

- 心跳：15 s SSE 注释行 `: ping`（保活 + 死链判定）；设备断开由 `req/res 'close'` 清理。
- **没有** SSE `id:` 字段、没有 Last-Event-ID → 重连后靠 `hello` 帧整表对齐，**无游标补差**。
- 同一插件实例最多 8 条并发流；第 9 条返回 `507 {"error":"capacity"}`（每条流占一个心跳定时器
  与响应缓冲，上限防止失窃令牌耗尽宿主连接）；**吊销设备会立即关闭它已建立的流**。

### 5.4 UDP 发现（端口 `discoveryPort`，JSON ≤512 字节，`v:1`）

| 方向 | 帧 | 说明 |
|---|---|---|
| 设备→广播 | `{"v":1,"t":"discover","id":"…","name":"…"}` | 主机单播回 `{"v":1,"t":"host","name":主机名,"port":3080,"protocol":"http:","proto":2}`；设备以回包源 IP 为主机地址 |
| 设备→广播 | `{"v":1,"t":"announce","id":"…","name":"…","code":"123456"}` | 配对模式信标；管理页“发现的 Dial”列表（TTL 10 分钟，上限 16 条） |
| 设备→广播 | `{"v":1,"t":"leave","id":"…"}` | 从发现列表移除 |
| 管理→单播 | `{"v":1,"t":"invite"}` | 管理页“邀请配对”，提示目标 Dial 进入配对模式 |

发现帧不含机密、不用于鉴权；所有鉴权仍走令牌。
> 注：主机回包里的 `proto` 字段是 dial 协议版本（当前 **2**，与 SSE `hello` 的 `proto` 同源，取自
> `src/util.js` 的 `PROTO`）；发现**信封版本 `v`** 是 `1`，两者含义不同，勿混用。

### 5.5 管理通道（owner Peer）

管理功能走一条 **Connection RPC 通道** `/dial`，只有 owner Peer 能调用；
设备令牌（`device` principal）在通道入口就被拒绝。

| 端点 | 请求 | 说明 |
|---|---|---|
| `summary` | `{}` | `{proto, pluginVersion, discoveryPort, webOrigin, pending[], decided[], devices[], discovered[]}`；`discovered[]` 每项带 `paired`（该 deviceId 是否已在已配对注册表里） |
| `approve` | `{ticketId}` | 批准一张待配对票据；票据不存在 → `dial/not-found`；**同一 deviceId 再次批准＝换令牌**（旧令牌即刻失效、该设备的旧 SSE 流被断开） |
| `deny` | `{ticketId}` | 拒绝一张待配对票据；首个决定生效 |
| `approveByCode` | `{code}` | 按 6 位码批准；无匹配 → `dial/not-found` |
| `revoke` | `{deviceId}` | 撤销设备（删凭证记录，令牌即刻失效） |
| `invite` | `{ip, port}` | 发送 UDP 邀请；发现关闭 → `dial/unavailable` |

**设备地址（显示用）**：宿主取设备地址有三条来源，优先级从高到低：

| 来源 | 谁给的 | 可信度 |
|---|---|---|
| UDP `announce` 的来源地址 | 服务端观测（UDP 不经中继） | 高；配对票据用这个 |
| `X-Forwarded-For` 首段 | 反向代理 | 仅显示 |
| `X-Dial-Client-IP` | 设备自报 | 仅显示 |
| TCP 对端地址 | 服务端观测 | 直连部署下就是真地址；经中继时是回环 |

自报地址（后两条）**只用于显示**，不参与准入与限流判定。

失败结果的 `code`：`dial/forbidden`、`dial/not-found`、`dial/invalid`、
`dial/capacity`、`dial/unavailable`、`dial/unknown-endpoint`、`dial/failed`。

---

## 6. 实现要点（给 dsh 侧审阅）

- **插件形态**：function plugin（`name`/`inject`/`Config`/`apply`），纯 ESM JS，无构建步骤；
  依赖注入 10 项：`webServer, connection, connection:authentication, typertGateway, credentials, sessionQuery, sessions, agents, tokenMeter, std:timer`
  ——全部由 dsh-base 随带（`typertGateway` 即其 `typert-gateway` 行 / `dsh-api-gateway` 提供的
  owner 事件网关服务，设备作答结算必需；缺任何一个**加载失败**）。
- **半边分工**：Host 半边（`index.js`）提供设备接口与 `/dial` 管理通道；Client 半边（`client.js`）
  是 classic script，注册 `settings.section` 条目（id `dial-connector`），在设置面板里渲染「Dial 连接器」页。
  Client 通过 `ctx.connection.rpc.call('/dial', …)` 调用管理通道。
- **定时器**：插件**不拥有任何原始定时器**。所有延时走宿主的 `std:timer` 服务
  （`ctx.timeout` / `ctx.interval`），定时器归插件自己的 fiber 所有，卸载即回收。
  宿主 `std:timer` **不隔离异常**：回调抛错仍是 `uncaughtException`，会被 fail-loud 处理器
  `process.exit(1)`，因此每个 timer 回调必须自己 try/catch（当前实现均满足）。
- **路由**：全部 `ctx.webServer.register`，每条显式声明 `auth`；`/api/dial/v1/*` 不会与
  Connection 的 `/api` RPC 冲突（exact 优先）。共 4 条路由：`/stream`（exact）、
  `/sessions`（**prefix**，handler 内解析 id + 按 `req.method` 分派 GET/POST/PATCH、其余 405+`Allow`）、
  `/pair`、`/pair/status`（exact）。exact 路由按 pathname 逐字匹配、不支持路径参数，
  所以 `/sessions/<id>` 只能走 prefix。
- **事件**：`ctx.on('session/event'|'agent/status'|'agent/assistant-stream'|'agent/inbox/*'|'agent/error'|'session/created'|'agent/created'|'agent/disposed')` 驱动 SSE 与缓存失效；全部反注册函数在插件卸载时释放。
- **待答交互**：插件在 Host 侧以 `{prepend: true, global: true}` 注册 `approval/request` 与
  `user-questions/request` 两个瀑布流监听器（`src/pending.js`），因此排在 Web GUI 的远程转发器之前、
  又能把请求委托给它。`prepend` 让插件先看到请求但仍能 `next()`；`global` 让根上下文的监听器
  看得到所有 agent 的作用域事件。`next()` 每个请求**只调用一次**。
- **gateway 结算**：`src/gateway-client.js` 以 `connection.createPeer({principal:{kind:'owner'}, interactions:'answer'})`
  创建 owner Peer，`typertGateway.wireStream.open('$events', …)` 打开转发事件流：首帧 `ready`
  绑定 clientId，`waterfall` 帧携带待答事件、`cancel` 帧解绑；断流丢弃旧 clientId 并用
  `ctx.timeout` 指数退避（1s→2s→…→30s）重开，复用同一 Peer；`reply(eventId, outcome)` 经
  `connection.createSharedFetchHandler('/api')` 以同一 Peer 发 `$events/result` 信封。
  `src/pending.js` 以 `bindForwarded`/`unbindForwarded` 维护帧到 entry 的 eventId 绑定，
  未绑定或结算失败一律 `'unavailable'`（503），**无回退**。teardown 先 `gateway.dispose()`
  再 `pending.dispose()`。
- **凭证**：仅使用 `readRecord/modifyRecord/deleteRecord/listRecords` + `credentials/record-updated` 失效；
  遵循“空值即不存在”的接缝规则（本插件不写空值）。凭证键按接缝文档的文法
  （`<scope>/<id>`，两段都是 `^[a-z][a-z0-9-]*$`）在 `src/devices.js` 里本地构造，
  这样第三方插件不必为了一个纯函数把整个 `@deepseek-ai/dsh-credentials` 拉进运行时依赖。
  scope 为 `dial-connector`；legacy scope `m5-connecter` 的记录启动时自动迁移。
- **会话读取**：列表只做「增量语料 + 标题批读」；详情才 `observeSession`；
  无任何对已废弃同步读 API 的调用。
  列表的空白会话过滤同样廉价：`blank` 判定走同步投影读（活动）或零 IO 缓存表读（冷），
  标题批读只对 blank 候选做；过滤前置于 `slice(0, sessionsShown)`。
- **增量语料**：`sessionQuery.listSessions()` 会 `persistence.list()`，即**遍历持久化根目录**
  （每个已存会话一次 `stat`）。它因此**不能**出现在事件驱动的热路径上。`src/corpus.js` 把语料拆成两半：
  活会话来自 `ctx.sessions.list()`（内存，零 IO），冷会话来自一份快照——
  最多每 `corpusTtlMs` 刷新一次，且只在需要冷行时刷新；`session/disposed` / `agent/disposed`
  会把快照标记过期。快照失效时沿用旧数据（扫描失败不清空列表），并按 TTL 退避，不在每个请求上重试。
  冷会话的标题与空白标记取自宿主**投影缓存**（`sessionProjectionCache`，内存表读，零 IO），
  与宿主自己的冷列表同源；只有缓存没有记录、或缓存标题为 `null`（checkpoint 可能落后于日志）
  的会话才回落到 `readTitleSnapshots`（整卷日志）。
  **0.3 的读法**：`checkpointRowsForHeader(header)` 返回原始 checkpoint 行
  `key → { ver, seq, val }`（`val` 即投影状态值），插件直接取 `rows.title.val` 与
  `rows.sessionListMetadata.val.blank`；默认读拒绝低 Session 格式的记录时，用
  `acceptLowerFormatVersion: true` 再读一次**只借标题**（宿主冷列表同款第二次读），
  `blank` 不跨格式边界信任。运行时没有该函数则回退旧 `cachedSnapshot` 路径（两代宿主通用）。
  排序口径与宿主一致（`createdAt` 倒序，同值按 id）。
- **byKind 组装**：直接读 `observeSession` 顺带返回的 `contextBreakdown` 投影三桶
  （framework drives, the plugin computes）；`PROTO` 与 `DIAL_CAPS` 常量在 `src/util.js`，
  只有 SSE `hello` 帧一处用（caps 的唯一载体）。
- **投影索引**：`src/projections.js` 订阅 `ctx.sessionProjections.onChanged`，
  维护 `Map<sessionId, {tokenUsage?, contextPressure?, contextBreakdown?}>`（逐字段防御校验，
  照 `others/dsh-esp-buddy` 的 `counter()`/`tokenUsage()`/… 写法）。列表行与详情的 token
  **优先读这张内存表**，缺失才回退 `tokenMeter.contextPressure`（仅入选 ≤16 行）/
  `observeSession` 投影。服务用 `ctx.get?.('sessionProjections')` 取，**缺失整体降级**、不加载失败
  （dsh-base 全 profile 挂载，但插件不把它列进必需 `inject`）。`session/created` 补种、
  `session/disposed` 删除、`dispose()` 清空。
- **stats 组装**：同一次 `observeSession(id, {projectionMode:'all'})` 已带回
  `sessionStats` 投影值（宿主 `dsh-session-stats` 在 0.3 挂载），`statsOf()` 做八字段
  防御映射，任一字段不符即整体 `null`；只进详情，不进列表行。
- **会话事件折叠**：`user/message` 事件的 `data` **就是**用户消息本身（不是 `data.message`）；
  `assistant/message` 才是 `data.message`。
- **状态推导**：turn/step 由事件折叠（`turn/start`、`step/start/end`）；运行耗时取最后一个未闭合 `turn/start`。
- **状态派生口径**：`views.deriveStatus()` 由「有无活动 agent」+「宿主 `agent.status`」+「待答交互类型」
  +「上一轮是否以执行错误收尾」四者派生六态。没有活动 agent → `cold`；有 agent 但宿主状态不是
  `running` → `idle`（含“输入已进 inbox 但 driver 未被唤醒”），
  除非上一轮以错误收尾 → `failed`；宿主状态是 `running` 时，按待答交互类型细分出
  `question` / `approval`，否则是 `running`。
  `question` / `approval` 是插件自己的细分，宿主侧两者都是 `running`；`failed` 同样对齐宿主
  的 `turn/end` reason（`kind === 'error'`），与 Web GUI 的红色 failed 角标同源。
- **SSE 三帧**：`src/sse.js` 只发 `hello` / `list` / `tail` 三帧。`list` 帧由
  `scheduleList()` 合并按 `listFrameIntervalMs` 重建（事件回调只置标志 + 调度，**不同步构建**）；
  列表只在 `clients.size > 0` 时构建；广播循环里每个 client 的 `send` 单独 try/catch。
  没有 `GET /status`，重连对齐靠 `hello` 整表，无游标补差。
  `tail` 帧按 `liveTailIntervalMs` 节流，缓冲按 `TAIL_KEEP_CHARS` 封顶、dispose 时清。
- **并行应答瀑布流**：`approval/request` 与 `user-questions/request` 是 Cordis 瀑布流；插件以
  `{prepend: true, global: true}` 注册监听器，先 `next()` 委托（Web GUI 卡片照常弹出），
  再把请求开放给设备，**先应答者生效**。链上无人应答（`'unavailable'` / `NO_PROVIDER`）时继续等设备；
  **插件不设自己的超时**，没人应答就一直等，与没有插件时完全一致。插件只接管
  **根会话**（`origin` 为 undefined）的待答交互，subagent / side conversation 原样委托。
  设备作答经 owner gateway client 的 `$events` 流 / `$events/result` 信封结算
  （见上「gateway 结算」条）。
- **pending 字段**：由 `src/pending.js` 投影的只读描述，无待答时为 `null`；`key` 与该次交互同生命周期。
  已结算的交互会保留其 `key`，以便设备重试时得到 `409 already-answered` 而不是 `404 not-found`。
  `pending` 正文**只进详情**（列表行只有 `pendingKind` 标记）；设备应答走统一入口
  `pending.reply(sessionId, kind, key, payload)`，按 `kind` 分派到 `answerQuestion` / `answerApproval`。
- **清理**：SSE 心跳、配对票据清扫定时器、UDP socket、Peer、gateway client 都挂在插件 fiber 的
  effect 上，卸载即回收；SSE 客户端的响应也会在卸载时关闭。

---

## 7. 验证状态

### 7.1 本地冒烟（当前覆盖）

`.smoke/` 下共 **6 个脚本**（权威覆盖清单见 `.smoke/README.md`）：

| 脚本 | 覆盖 |
|---|---|
| `harness.mjs` | 端到端场景：路由表与准入、配对全链路、设备鉴权、SSE 三帧、两组列表契约、详情/tail、**gateway 结算**（审批/提问作答、连续两问、无 callId 指纹匹配、链上先答、未绑定 503 无回退、静态「无直接 resolve」断言）、PATCH 已读、增量语料、安全加固 |
| `paired-state.test.mjs` | 已配对状态与地址解析回归：`X-Forwarded-For` → `X-Dial-Client-IP` → TCP 对端优先级；配对票据 IP 取服务端观测的 UDP 地址；重新配对换令牌、断旧流、不占第二名额；发现列表 `paired` 标记 |
| `timer.test.mjs` | 源码不得出现裸 `setTimeout`/`setInterval`/`clearTimeout`/`clearInterval`；帧节流合并 |
| `debug-discovery.mjs` | 真实 UDP 套接字：discover 回包（`proto:2`）、announce 记录、invite |
| `rename.test.mjs` | 凭证 scope 迁移回归：legacy `m5-connecter` 记录启动时迁入 `dial-connector`、旧记录删除、迁移前后令牌都可用 |
| `gateway-client.test.mjs` | owner gateway client 传输层：owner Peer（`principal: owner`、`interactions: answer`）、`$events` 流 `ready`/`waterfall`/`cancel` 帧、`$events/result` 信封（同一 Peer、clientId 来自 ready 帧）、退避重连、dispose |

运行方式与假宿主说明（`fake-gateway.mjs` 由 `harness.mjs` 与 `paired-state.test.mjs`
共同 import；除 `rename.test.mjs` 直接 import 包源码外，其余脚本都会先把
`dsh-dial-connector/` 复制到 `.smoke/work/` 并把运行中 DSH 的真实
`@deepseek-ai/schemastery` 软链进去）见 `.smoke/README.md`。

冒烟里的假路由复刻真实 WebServer 的匹配规则（精确表优先，再取最长前缀，且前缀只匹配
「等于前缀」或「以 `<前缀>/` 继续」），因此 `/sessions/<id>` 的 prefix 路由缺陷能被它挡住。

### 7.2 真实 dsh 上的实测状态

当前实测状态见 **§0**（部署现状与 M5Dial 真机验证现状）：本机已升至 DSH 0.4.1-alpha.1 并
热重载插件 v0.10.2（`POST /api/dial/v1/pair {}` → `400 {"error":"invalid"}`，设备接口与
`/dial` 管理通道已装载）；主机 B 上 v0.10.0 已换装并重启；M5Dial 固件侧真机验证（烧写、`hello: proto=2 caps=11 rows=16`、
连续待答）已通过。**仍待复核**：主机 B 的 gateway 真实设备路径（设备当前配对 `本机`）；
`本机` 上 detail GET/PATCH 的延迟（测试期间多次 1.5 s 超时）。

**dsh 侧集成测试清单**见第 9 节。

---

## 8. 已知限制

- 纯 HTTP 明文（见 4.4）；配对瞬间存在局域网 MITM 风险，需 TLS + 证书钉扎才闭环。
- 撤销设备会立即关闭该设备已建立的 SSE 流，并删除其凭证记录；之后同一令牌重连被 401 拒绝。
- 并发 SSE 流上限为 8：第 9 条设备流返回 `507 {"error":"capacity"}`；设备断开后重连即可恢复。持有有效令牌者可占满这 8 条流，属有界拒绝服务（内存与心跳定时器不会无界增长）。
- 列表行的 `tokens` 只对活动会话提供；冷会话需选中后由 detail 提供（避免列表轮询整卷回放）。
- `/dial` RPC 通道与其它插件的通道名冲突时，`connection.rpc.handle` 会抛错导致加载失败。
- UDP 广播在部分隔离网络（guest Wi-Fi 等）不可用；此时设备发现不可用，但已知主机地址的直连不受影响。
- 空白会话过滤的残留：会话持久化后变冷、且投影缓存没有它的行时，无法在不 hydrate 日志的前提下
  证明其 blank，该会话仍会显示——与 Web GUI 行为一致，属可接受限制。
- 管理页是 Web GUI 设置面板里的 React slot（`settings.section`，id `dial-connector`），文案走插件 locale，不是 Host 直接提供的独立 HTML 文档。
- **事件配对没有 backlog**：插件只能知道**自己运行期间**发生的未决提问/审批。插件重载（HMR）时正悬着的提问会丢失，
  状态退回 `running`。timed 模式的提问可用宿主的 `userQuestions` 投影部分恢复，legacy 模式（默认）恢复不了。
- **设备先答时 Web 端卡片由 gateway 撤回**：设备作答经 `$events/result`
  结算后，gateway 向所有投递方推 `cancel` 帧，浏览器侧的待答卡片随之撤回。
- **gateway 不可用期间设备不能作答**：`$events` 流断开重连的窗口内、
  或事件未经 gateway 转发时，entry 没有绑定 eventId，设备作答一律
  `503 {"error":"unavailable"}`（**无回退**）；设备端显示 RETRY、
  可重提交，流恢复后作答即恢复。
- **一条 `questions[]` 内多问题的批量作答仍须 Web UI**：协议只投影队首
  `pending`，设备逐条答；同一会话连续多条待答时设备靠 head key 变化自动前进，
  但**单条请求内的多个问题**不拆批、不自动前进。
- **未读口径为宿主全局读位**：`ctx.sessionStatus` 记录只存内存、
  重启即失、只在 Web profile 挂载，服务未运行期间结束的 turn 不构成未读；插件防御性直读其
  `records`（内部实现），DSH 升级后形状变化会降级为 `null` 而非报错。未读“变未读时刻”
  无 backlog（只在插件运行期间可观察）。标记已读是全局写：dial 与 Web GUI 互相可见。
- **提问的 `intent` 不可见**：计划评审与 CUA 授权在日志侧与普通提问无法区分。
- **部署侧延迟**：测试期间 `本机` 宿主的 detail GET/PATCH 多次 1.5 s 超时（SSE/POST 正常）；
  部署时应复核宿主 detail 延迟（见 §0）。

---

## 9. dsh 侧测试清单（建议）

1. `dsh plugin install` 后 `dsh --dump-config` 确认 `dial-connector` 行存在；启动日志应出现
   `dial-connector: ready (console on the Settings page, 0 device(s) loaded)`。
2. 浏览器打开 Web GUI → **设置** → 左侧导航应出现「Dial 连接器」条目；点开后三个区块
   （待配对请求 / 已配对设备 / 局域网中发现的 Dial）可见，控制台无 JS 报错。
3. 用 curl 直接调 `POST /api/dial/v1/pair`（带正确 `Host` 头与 6 位 `code`）：应返回 `200 {state:'pending'}`，
   而不是 401 —— 这一条直接验证匿名准入策略是否生效。
4. 用 curl 调 `GET /api/dial/v1/sessions/<真实会话 id>`（带设备令牌）：应返回 200 的详情，
   而不是 404 —— 这一条验证前缀路由的写法（带尾斜杠的前缀永远不匹配）。
5. 与固件联调：配对（含拒绝路径、票据过期路径）、撤销后再连 401、撤销即断已开 SSE、SSE 断线重连、双设备并发、第 9 条流 507。
6. 压力点：长会话（数千事件）首次 detail 的耗时（应为百毫秒级，后续走缓存）；16 个会话轮询时宿主 CPU 无明显变化。
7. 卸载插件：路由消失（404）、UDP 端口释放、凭证记录保留（重新安装后设备无需重新配对）。
8. **详情 GET**：`GET /api/dial/v1/sessions/<id>`（带设备令牌）返回完整 `SessionDetail`
   （含 `pending` 正文与 `key`、`failure`、`stats`）；`?view=tail` 返回 `{id, text}`
   （最后一条助手回复、按 `detailTailChars` 截断、无则 `text: null`）；未知 id → `404 {"error":"not-found"}`。
9. **审批作答**：会话有未决审批时，`POST /api/dial/v1/sessions/<id>` 体
   `{"kind":"approval","key":"<pending.key>","outcome":"allowed-once"}` 应返回 `200 {"ok":true}`；
   重复提交同一个 `key` → `409 {"error":"already-answered"}`；未知 `key` → `404`；
   非法 `outcome` → `400 {"error":"invalid"}`；用 `GET` 调同一路径 → `405 {"error":"method-not-allowed"}`
   + `Allow: GET, POST, PATCH`。
10. **提问作答**：`POST` 体 `{"kind":"question","key":"…","answers":[{"id":"q1","selected":["继续"]}]}`
    应返回 `200 {"ok":true}`；少答一道题（或答了不存在的题 id）→ `400 {"error":"invalid"}`；
    对没有待答交互的会话 → `404 {"error":"not-found"}`。
11. **`failed` 状态**：让某个会话的 turn 以执行错误收尾（`turn/end` 的 `reason.kind === 'error'`）后，
    `list` 帧中该会话 `status` 应为 `"failed"`，`GET /sessions/<id>` 详情的 `failure` 应带
    `{"message":…,"code":…}`；下一轮开始后（或以 `completed` / `aborted` 收尾后）应回到 `"idle"`，
    `failure` 变 `null`。`hello` 帧的 `caps` 应含 `"status.failed"`。
12. **零超时**：制造一个没人应答的提问（不点 GUI 卡片、dial 也不作答），
    该请求应**一直保持打开**（宿主不返回错误），dial 侧 `pending` 仍在；
    随后用 dial 作答，应经 `$events/result` 正常结算。
13. **未读字段**：`hello` 帧的 `caps` 应含 `"status.unread"`；`list` 帧的每行应带 `unread` /
    `unreadFailed` 两键（取值 `true`/`false`/`null`）。
14. **未读派生**：某会话 turn 结束后、未在 Web GUI 打开过时，该会话应在 `unread[]` 组；
    在 Web GUI 打开（自动 acknowledge）后下一次 `list` 帧回到 `normal[]` 组；
    GUI“标记未读”（`manualUnread`）同样应计为未读。
15. **两组口径**：`normal[]` / `unread[]` 互斥、并集恰好 `sessionsShown`；未读优先占格
    （未读超过 `sessionsShown` 时正常档被挤出）；`unread[]` 组内时间倒序（新→旧）；
    `normal[]` 组内状态档优先 `running > question > approval > failed > idle > cold`、同档 `createdAt` 新→旧。
16. **标记已读**：`PATCH /api/dial/v1/sessions/<id>` 体 `{"state":"read"}` 应返回 `200 {"ok":true}`
    且幂等；其它 state / 缺体 → `400`；未知会话 id → `404`；用 `GET` 调 → `405`；
    headless（无 `sessionStatus`）→ `503 {"error":"unavailable"}` 且列表未读字段全为 `null`。
17. 设备标记已读后，该会话在下一次 `list` 帧中 `unread: false`（全局读位；Web GUI 侧应同步）。
18. **gateway 结算**：未绑定到事件的待答请求（未经 gateway 转发、或 `$events` 流断开期间），
    设备作答返回 `503 {"error":"unavailable"}`，**无回退**；链上已被浏览器/外部回答后，
    设备作答得 `404`/`409`，且**不产生第二个 `$events/result`**。

---

## 10. 目录结构

```
dsh-dial-connector/            ← 仓库根 = 可安装的包（Host 插件 + Client 半边 + bundle）
  README.md                    ← 交付说明（当前版本、安装、协议速览、风险、兼容性）
  CHANGELOG.md                 ← 版本沿革
  LICENSE                      ← MITNC-1.1（source-available，非 OSI 开源）
  package.json                 ← engines.dsh / dependencies / exports / files / dsh.bundle / dsh.client
  cordis.patch.yml             ← 行 id `dial-connector` 与配置默认值
  index.js                     ← Host 半边：name/inject/Config/apply
  client.js                    ← Client 半边：设置面板的「Dial 连接器」页
  src/
    config.js                  ← 配置 schema + 加载期校验
    devices.js                 ← 设备注册表（凭证 seam，内存哈希表；legacy scope 迁移）
    auth.js                    ← AuthenticationProvider + per-device Peer
    pairing.js                 ← 配对票据/码/限流/审批
    discovery.js               ← UDP 发现
    gateway-client.js          ← 进程内 owner gateway client（$events 流 + $events/result 结算）
    pending.js                 ← 待答交互服务（瀑布流接管 + 设备代答 + 统一 reply 入口）
    reading.js                 ← 宿主读记录适配层（可选服务 + 全局未读 + 标记已读）
    projections.js             ← 投影内存索引（订阅 sessionProjections.onChanged，token 读优先走它）
    corpus.js                  ← 增量语料（活会话来自内存，冷会话来自最多每 TTL 刷新一次的快照）
    views.js                   ← 列表（normal/unread 两组）/详情/tail 视图 + 有界缓存
    sse.js                     ← SSE hub（三帧 hello/list/tail、按窗口合并）
    routes.js                  ← 设备侧 HTTP 路由（端点 + 准入策略 + 方法分派）
    admin-rpc.js               ← 管理通道 `/dial`（仅 owner）
    http-util.js               ← body/JSON/SSE/错误映射
    util.js                    ← 令牌/哈希/常数比较/PROTO/DIAL_CAPS 等
  locale/{en,zh}.json          ← 插件卡元数据
  icon.svg                     ← 插件图标
  docs/
    HANDOVER.md                ← 本文档
    PROTOCOL.md                ← **dial 协议 v2 唯一权威规格**（未读档口径亦以本文为准）
    HOST-GATEWAY.md            ← owner gateway 结算路径的当前实现说明
    SESSION-EVENTS.md          ← 会话状态事件与设备代答的设计裁决
    TOKEN-BY-KIND.md           ← token 分类明细的设计裁决
    REQUIREMENTS-session-events.md  ← 固件侧需求与验收条款（当前口径）
    REQUIREMENTS-token-by-kind.md   ← 固件侧需求与验收条款（当前口径）
    DETAIL.md                  ← 详情文档（英文）
    DETAIL.zh.md               ← 详情文档（中文）
    images/                    ← README 与详情页用的实机截图（已脱敏）
```

> 本地冒烟（`.smoke/`）与固件工程在开发工作区，不随本包发布。
