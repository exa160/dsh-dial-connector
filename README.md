# dsh-dial-connector

**把桌面旋钮屏设备接进 DSH：插件在宿主侧提供设备接口、推送流与配对管理，设备据此展示会话与代答。**

[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/exa160/dsh-dial-connector)
[![npm](https://img.shields.io/npm/v/dsh-dial-connector)](https://www.npmjs.com/package/dsh-dial-connector)
[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)
[![dsh-plugin](https://img.shields.io/badge/topic-dsh--plugin-blue)](https://github.com/topics/dsh-plugin)

> 非官方项目，与 M5Stack / M5Dial / SuperDial 无隶属关系；它是运行在 DSH 里的原生插件，不是网页版。
> 设备端固件是独立工程，本仓库只交付 **DSH 侧插件**。

## 预览

![Harness 设置面板里的「Dial 连接器」页（实机截图，已脱敏）](docs/images/dsh-dial-settings.png)

### 设备端真机界面

M5Dial 固件 UI（240×240 圆屏）：

| 会话列表 | 轮盘布局 | 待答提问 | 待批审批 |
|---|---|---|---|
| ![M5Dial 设备端会话列表](docs/images/m5dial-session-list.png) | ![M5Dial 设备端轮盘布局](docs/images/m5dial-session-wheel.png) | ![M5Dial 设备端待答提问页](docs/images/m5dial-pending-2026-12-18.png) | ![M5Dial 设备端待批审批页](docs/images/m5dial-approval-2026-12-18.png) |

## 它解决什么问题

- **给设备开一组宿主接口**：插件在 DSH 上提供会话列表、单会话详情、代答、标记已读四类设备接口，
  外加一条 SSE 推送流；设备不必自己理解宿主状态。
- **配对与设备管理**：待配对请求可点「批准」或按 6 位码批准；已绑定设备可随时撤销；
  支持局域网发现与「邀请配对」。
- **整表推送**：列表由 `hello` / `list` / `tail` 三帧推送，`hello` 兼作能力协商与断线重连对齐，
  不需要设备轮询。
- **设备鉴权**：每台设备一枚独立令牌（`Authorization: Bearer dshdial-<id>.<secret>`），
  主机只保存 SHA-256 哈希；撤销设备即刻失效，设备 Peer 无 `/api` 通道与远端 RPC 权限。
- **管理通道**：管理功能走 owner-only 的 `/dial` Connection RPC
  （`summary` / `approve` / `deny` / `approveByCode` / `revoke` / `invite`），没有 HTTP 管理端点。
- **与 Web GUI 同源**：未读口径复用宿主的全局读位，设备标记已读后浏览器侧同步可见。
- **成本可控**：冷会话语料最多每 `corpusTtlMs` 扫一次持久化目录，事件驱动的列表重建不做全量扫描。

## 安装

### 从 npm 安装（推荐）

```bash
dsh plugin --profile web add dsh-dial-connector
```

> npm 新包可能处于审核期；若上述命令暂时 404，请使用下面的源码安装。

### 源码安装（npm 审核期 / 未发布时）

```bash
dsh plugin --profile web add github:exa160/dsh-dial-connector
```

## 快速开始

1. **让 Harness 在局域网可达**（关键）：DSH 默认只监听回环地址，设备连不上。

   ```bash
   dsh web --host 192.168.x.x    # 填你的局域网 IP；不支持 0.0.0.0
   ```

2. **让设备进入配对模式**：M5Dial / SuperDial 上长按旋钮进入配对，屏显 6 位码，
   同时开始 UDP `announce` 广播。
3. **主人批准**：浏览器打开 DSH WebUI → **设置** → 「Dial 连接器」→
   在「待配对请求」里看到设备名、IP 与 6 位码，点「批准」（或直接输入码按码批准）。
4. **设备确认**：设备屏显「绑定到 <主机名>？」，按旋钮确认，设备令牌写入设备 NVS；
   之后所有请求带 `Authorization: Bearer dshdial-<id>.<secret>`。
5. **用起来**：旋钮在会话列表间移动、按下看详情、进入待答页作答。

> 兼容性提示：Device 的请求会带 `Host: <监听地址>:<端口>`，Connection 会校验 `Host` 头。
> 经反代或端口映射时，请把对外地址加入 Connection 的 `trustedHosts` 配置。

## 设备协议速览（dial 协议 v2，`proto = 2`）

所有设备接口在 `/api/dial/v1` 前缀下，JSON / UTF-8。

| 方法 | 路径 | 准入 | 用途 |
|---|---|---|---|
| `GET` | `/stream` | `Bearer` + `device` | SSE 推送：`hello` / `list` / `tail` 三帧，15 s 心跳，并发上限 8 |
| `GET` | `/sessions/<id>` | `Bearer` + `device` | 会话详情；`?view=tail` 只取最后一条助手回复 |
| `POST` | `/sessions/<id>` | `Bearer` + `device` | 代答：`{"kind":"question","key":…,"answers":[…]}` / `{"kind":"approval",…,"outcome":…}` |
| `PATCH` | `/sessions/<id>` | `Bearer` + `device` | 标记已读：`{"state":"read"}`（幂等） |
| `POST` | `/pair` | 匿名 | 申请配对票据（体含 `deviceId` / `name` / `code` / `secret`） |
| `POST` | `/pair/status` | 匿名 | 取令牌（`deviceId` + `ticketId` + `secret` 三元组） |
| UDP | `48183` | — | 发现：`discover` / `announce` / `leave` / `invite` |

列表是**两组互斥**的：`unread[]`（组内时间倒序）与 `normal[]`（状态档优先
`running > question > approval > failed > idle > cold`），**并集恰好 `sessionsShown`（默认 16）**，
未读优先占格；`list` 帧是全量替换，没有增量游标。

设备代答**只经 owner gateway client 结算**（`$events` 流绑定 + `$events/result` 信封），
**没有直接结算回退**：gateway 不可用时设备作答返回 `503 {"error":"unavailable"}`，
设备端显示 RETRY，可重提交。

完整规格见 [docs/PROTOCOL.md](docs/PROTOCOL.md) 与 [docs/HANDOVER.md](docs/HANDOVER.md)。

## 实际输出

设备端（ESP32 串口）：

```text
hello: proto=2 caps=11 rows=16
answer ok (status=200)
ui: 答后就地前进到下一条待答
ui: 答后已无待答，退出待答页
```

宿主端（DSH 启动日志）：

```text
dial-connector: ready (console on the Settings page, 0 device(s) loaded)
```

SSE 首帧与列表帧的形状（`hello` / `list`）：

```text
event: hello
data: {"proto":2,"caps":["push.list","list.split","detail.view","session.state","tokens.byKind",
       "status.pending","status.failed","status.unread","answer.question","answer.approval",
       "stats.session"],"list":{"normal":[...],"unread":[...]}}

event: list
data: {"normal":[...],"unread":[...],"generatedAt":1734600000000}

: ping
```

## 配置

配置挂在 bundle patch 行 id `dial-connector` 上，**整行替换**（bundle patch 语义是替换整行 `config`，不合并）。
在 profile 的 `cordis.patch.yml` 里覆盖：

| 字段 | 默认 | 说明 |
|---|---|---|
| `discoveryPort` | `48183` | UDP 发现端口；`0` 关闭发现功能 |
| `maxDevices` | `8` | 已绑定设备上限 |
| `pairingTicketTtlMs` | `120000` | 配对票据有效期（15 s–1 h） |
| `maxPendingPairs` | `8` | 同时保留的配对票据上限 |
| `pairCreatePerMinute` | `12` | 每来源 IP 每分钟配对创建上限 |
| `sessionsShown` | `16` | 设备端会话列表条数（旋钮 16 格），也是 `normal` + `unread` 两组的并集上限 |
| `detailTailChars` | `1200` | 详情接口返回的末条回复最大字符数 |
| `liveTailIntervalMs` | `300` | SSE 打字尾巴最小间隔 |
| `listFrameIntervalMs` | `1000` | SSE 列表帧最小间隔（合并窗口） |
| `corpusTtlMs` | `30000` | 冷会话快照有效期；宿主冷列表会遍历持久化目录，插件最多每 TTL 扫一次 |

## 权限与风险

- **纯 HTTP 明文**，只在可信局域网内使用；配对瞬间存在局域网 MITM 风险。
- **主机只存令牌哈希**（SHA-256），不存明文；撤销设备即刻失效。
- **管理通道 owner-only**：设备 Peer 无 `/api` 通道与远端 RPC 权限。
- **依赖宿主服务面**：缺任一必需服务即加载失败并给出明确错误，不会静默降级。
- **有界资源**：并发 SSE 流上限 8，配对创建有每 IP 每分钟上限。
- **不采集遥测**，不内置任何账号、地址或令牌。
- **卸载插件**会移除设备接口与 UDP 套接字，但已配对设备的凭证记录仍保留在凭证库。

## 兼容性

- **DSH**：`engines.dsh` 为 `^0.3.0-rc.3 || ^0.4.0-alpha.1 || ^0.4.1-alpha.1`（覆盖 `0.3.0-rc.3` / `0.3.0-rc.4` / `0.4.0-alpha.1` / `0.4.1-alpha.1`）。
  DSH 会硬校验 `engines.dsh`，不覆盖当前版本时**直接跳过该 bundle**（日志 `skipping profile bundle …`）。
- **Node.js**：`>= 22.6`（DSH `0.4.1-alpha.1` 实际要求 `^24.22.3 || >= 26.13.1`）。
- **profile**：Web profile 挂载客户端半边（设置面板页）；hostless / sdk profile 仍可用设备接口，
  但没有管理页与全局未读。
- **设备**：dial 协议 v2（`proto = 2`）——M5Dial、SuperDial 及任何实现同一协议的设备。
  插件与固件**同版本发布**，新增能力只走 `hello` 帧的 `caps` 标记。
- **平台**：Linux / macOS（依赖宿主 WebServer 与 UDP 发现）。

## 文档索引

| 文档 | 内容 |
|---|---|
| [docs/HANDOVER.md](docs/HANDOVER.md) | 交接文档：部署现状、鉴权模型、端点与帧契约、验证状态、已知限制 |
| [docs/PROTOCOL.md](docs/PROTOCOL.md) | dial 协议 v2 唯一权威规格（列表推送与行字段） |
| [docs/HOST-GATEWAY.md](docs/HOST-GATEWAY.md) | owner gateway 结算路径的实现说明 |
| [docs/SESSION-EVENTS.md](docs/SESSION-EVENTS.md) | 会话事件投影口径 |
| [docs/TOKEN-BY-KIND.md](docs/TOKEN-BY-KIND.md) | token 分类（`byKind`）口径与估算边界 |
| [docs/DETAIL.zh.md](docs/DETAIL.zh.md) | 插件详情页文案（设置面板内展示） |
| [docs/REQUIREMENTS-session-events.md](docs/REQUIREMENTS-session-events.md) | 固件侧验收要求：会话事件 |
| [docs/REQUIREMENTS-token-by-kind.md](docs/REQUIREMENTS-token-by-kind.md) | 固件侧验收要求：token 分类 |
| [CHANGELOG.md](CHANGELOG.md) | 版本沿革 |

## 开发

```bash
pnpm install                        # 唯一的运行依赖是 @deepseek-ai/schemastery
node --test                         # 无构建步骤，纯 ESM，改完即生效
```

本地冒烟与宿主集成测试清单在开发工作区里（`node .smoke/harness.mjs` 等 6 个脚本，
覆盖配对全链路、SSE 三帧、两组列表契约、gateway 结算、已读、帧节流与 scope 迁移）。

## DSH Plugin 市场信息

- **能力分类**：集成与连接（`integration`）
- **安装命令**：`dsh plugin --profile web add dsh-dial-connector`
- **源码安装**：`dsh plugin --profile web add github:exa160/dsh-dial-connector`
- **GitHub topic**：`dsh-plugin`
- **许可证**：MITNC-1.1（source-available，非 OSI 开源；见 [LICENSE](LICENSE)）
- **插件导出**：`apply(ctx)`（function plugin：`name` / `inject` / `Config` / `apply`）
- **仓库根目录**包含 `package.json`（包名 `dsh-dial-connector`，版本与 `index.js` 的 `PLUGIN_VERSION` 同步）
- **收录声明**：本项目授权 DSH Plugin（<https://dsh-plugin.org/>）收录本仓库，并在该站展示插件信息。

## 许可证

<img src="icon.svg" width="96" alt="dsh-dial-connector 插件图标" align="right" />

本插件代码采用 [MITNC-1.1（MIT + No Capture License）](LICENSE)，属于 **source-available**（非 OSI 开源）；许可证正文来自 [the-shop/mitnc](https://github.com/the-shop/mitnc)。M5Dial / SuperDial / M5Stack 的名称、界面与商标归各自权利人所有；
本仓库不包含设备端固件源码、第三方字体与图标资源。
