# 变更沿革

本文件只记录版本沿革；仓库其它文档的正文只描述当前状态。

## v0.10.2（2026-12-30）

- 适配 DSH 0.4.1-alpha.1：`timer` 服务键改为 `std:timer`（DSH 0.4.0-alpha.2 起），修复 Host 半边 pending 不激活；`engines.dsh` / `DSH_TARGET_VERSION` 扩为 `^0.3.0-rc.3 || ^0.4.0-alpha.1 || ^0.4.1-alpha.1`。dial 协议 v2 零变更。
- 许可证由 MIT 改为 MITNC-1.1（MIT + No Capture License，source-available，非 OSI 开源）；`package.json` 使用 npm 自定义许可写法 `SEE LICENSE IN LICENSE`。

## v0.10.1（2026-12-24）

- 适配 DSH 0.4.0-alpha.1：`engines.dsh` 扩为 `^0.3.0-rc.3 || ^0.4.0-alpha.1`（保留 0.3 rc 支持），`DSH_TARGET_VERSION` 同步；`inject` 关联服务键迁移为 `connection:authentication`。dial 协议 v2 零变更。

## v0.10.0（2026-12-18）

- 设备作答改由进程内 owner event client（`src/gateway-client.js`：owner Peer + `$events` 流 + `$events/result` 信封）结算，删除直接 `entry.resolve()`；未绑定到 gateway 的请求设备作答返回 `503 {"error":"unavailable"}`，无回退。
- `inject` 增 `typertGateway`；`engines.dsh` 升 `^0.3.0-rc.3`（不再支持 0.2.3 与 0.3 alpha 代宿主）。dial 协议 v2 零变更。

## v0.9.1（2026-12-17）

- 修控制台两缺陷：已配对设备显示真实 IP（设备自报 `X-Dial-Client-IP` + 宿主按 `X-Forwarded-For` → `X-Dial-Client-IP` → TCP 对端取显示地址）；已配对设备不再被重复邀请配对（同 deviceId 再次批准＝换令牌、断开旧 SSE 流、不占第二个设备名额）。协议不变。

## v0.9.0（2026-12-17）

- 包名 / bundle 行 id / 凭证 scope / 界面文案改名为 dial 连接器（包 `dsh-dial-connector`、行 id `dial-connector`、scope `dial-connector`）；旧凭证 scope `m5-connecter` 的记录启动时自动迁移，无需重新配对。协议不变。

## v0.8.0（2026-12-15）

- dial 协议 v2 落地：SSE 三帧 `hello`/`list`/`tail`、`GET|POST|PATCH /sessions/<id>` 单路由方法分派、`POST /pair`、`POST /pair/status`；列表拆 `normal[]`/`unread[]` 两组；已读改 `PATCH {"state":"read"}`；`proto` 1→2，破坏性变更，插件与固件同版本发布。

更早记录见 git log。

---

未读档口径见 `PLAN-list-push.md`（原 `PLAN-unread.md` 的口径已并入该文件并移除）。
---

## v0.10.0 发布记录（2026-12-19）

- npm：`dsh-dial-connector@0.10.0`（`dist-tags.latest = 0.10.0`），MIT。
- GitHub：https://github.com/exa160/dsh-dial-connector（public，topic `dsh-plugin`）。
- 产物：`dsh-dial-connector-0.10.0.tgz`，40 个文件 / 230 kB（解包 469 kB）；
  npm shasum `753859f84f9ba5db6c867e4c1f0c38fb1e92669c`。
- README / LICENSE / CHANGELOG 与 `docs/`（协议、交接、固件验收要求）随包发布，已做隐私脱敏。

## v0.10.1 发布记录（2026-12-24）

- npm：`dsh-dial-connector@0.10.1`（`dist-tags.latest = 0.10.1`），MIT。
- 产物：`dsh-dial-connector-0.10.1.tgz`，40 个文件 / 230.7 kB（解包 470.4 kB）；
  npm shasum `f572f6406b4d460a99a20e9bf47ac61dc708fac9`。
- README / LICENSE / CHANGELOG 与 `docs/`（协议、交接、固件验收要求）随包发布，已做隐私脱敏。

## v0.10.2 发布记录（2026-12-30）

- npm：`dsh-dial-connector@0.10.2`（`dist-tags.latest = 0.10.2`），MITNC-1.1（source-available，非 OSI 开源）。
- GitHub：https://github.com/exa160/dsh-dial-connector（public，topic `dsh-plugin`）；Release：https://github.com/exa160/dsh-dial-connector/releases/tag/v0.10.2。
- 产物：`dsh-dial-connector-0.10.2.tgz`，40 个文件 / 233.9 kB（解包 478.8 kB）；
  npm shasum `2cab5eb930951e80bbba2828f61ecf116f9216de`。
- README / LICENSE / CHANGELOG 与 `docs/`（协议、交接、固件验收要求）随包发布，已做隐私脱敏。
