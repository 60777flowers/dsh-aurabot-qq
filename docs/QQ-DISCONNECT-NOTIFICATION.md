# QQ 连接断开通知

Aurabot 可以监听旧版直连 QQ 的 OneBot / SnowLuma 网关状态，在 QQ 连接断开时通过一个或多个外部渠道发出通知。此功能不监控由多平台网关托管的 QQ。通知默认关闭，关闭时不会改变原有的连接、重连和消息流程。

## 启用方式

从面板「通讯平台 → QQ → 打开 QQ 详细设置」进入，在「连接状态」卡片点「断联通知渠道」。上方的总开关、去重窗口、心跳和全局模板用「保存通知设置」保存；下方「保存本渠道」只提交选中渠道的改动。切换渠道不会保存或丢弃其他草稿。

「发送测试」直接使用当前草稿。Telegram 的 API 地址以及 QQ 官方 Bot 的 AppID、API 地址或 token 地址改变时，不会沿用先前保存的密钥；应重新填写对应凭证。自定义 Telegram / QQ 地址必须使用 HTTPS，不跟随重定向，也不要在地址中放查询参数或凭据。

也可以直接编辑 `config.json`，或用 `AURABOT_QQ_DISCONNECT_NOTIFY` 环境变量控制总开关：

```bash
AURABOT_QQ_DISCONNECT_NOTIFY=1  # 1/true/yes/on 打开；0/其他值关闭
```

环境变量存在时优先于配置文件里的 `qqDisconnectNotice.enabled`。

配置文件位于 Aurabot 数据目录的 `config.json`（默认 `~/.dsh/plugins-data/aurabot/config.json`，可用 `AURABOT_DATA_DIR` 覆盖）。示例文件 [`qq-disconnect-notification.example.json`](./qq-disconnect-notification.example.json) 的内容就是 `qqDisconnectNotice` 这个键的值，整体粘贴到 `config.json` 的顶层 `qqDisconnectNotice` 字段即可。

## 配置示例

```json
{
  "qqDisconnectNotice": {
    "enabled": true,
    "heartbeatSec": 0,
    "dedupeWindowSec": 60,
    "timeoutMs": 5000,
    "retries": 2,
    "retryDelayMs": 1000,
    "template": "QQ 连接断开\n时间: {time}\n账号: {account}\n实例: {instance}\n原因: {reason}",
    "channels": {
      "telegram": {
        "enabled": false,
        "apiBase": "https://api.telegram.org",
        "botToken": "",
        "chatId": "",
        "template": "",
        "timeoutMs": 5000,
        "retries": 2,
        "retryDelayMs": 1000
      },
      "webhook": {
        "enabled": true,
        "url": "https://example.com/hooks/aurabot",
        "token": "",
        "headers": {},
        "body": "",
        "template": "",
        "timeoutMs": 5000,
        "retries": 2,
        "retryDelayMs": 1000
      },
      "qqbot": {
        "enabled": false,
        "apiBase": "https://api.sgroup.qq.com",
        "tokenUrl": "https://bots.qq.com/app/getAppAccessToken",
        "appId": "",
        "clientSecret": "",
        "openId": "",
        "groupOpenId": "",
        "template": "",
        "timeoutMs": 5000,
        "retries": 2,
        "retryDelayMs": 1000
      }
    }
  }
}
```

## 字段说明

| 字段 | 说明 |
| --- | --- |
| `enabled` | 通知总开关，默认 `false` |
| `heartbeatSec` | 主动心跳探测周期（秒）。关闭通知或设为 `0` 时不探测；开启后通过当前 QQ WebSocket 调用 `get_login_info`，传输故障或超时才通知并重连 |
| `dedupeWindowSec` | 同一账号、实例的重复断开事件去重窗口（秒）；心跳超时与其后紧随的 WS close 只通知一次 |
| `timeoutMs` | 单个渠道请求的超时时间（毫秒） |
| `retries` | 首次发送失败后的额外重试次数，`0` 表示只尝试一次 |
| `retryDelayMs` | 重试基础间隔；第 N 次重试等待 `retryDelayMs * N` 毫秒 |
| `template` | 全局消息模板，渠道自己的 `template` 非空时优先 |
| `channels.<name>.enabled` | 单独启用/禁用某个渠道 |
| `channels.<name>.template` | 消息模板，留空使用全局模板；Webhook 的自定义 body 优先使用 `body` |
| `channels.<name>.timeoutMs` / `retries` / `retryDelayMs` | 渠道级覆盖值 |

### 占位符说明

消息模板使用 `{变量}`，Webhook 自定义 body 使用 `${变量}`。常用占位符：

| 占位符 | 内容 |
|---|---|
| `{time}` / `${time}` | 通知时间，北京时间，例如 `2026-11-29 15:17:44 +08:00` |
| `{account}` / `${account}` | 机器人 QQ 号 |
| `{instance}` / `${instance}` | 当前连接入口，通常是 WebSocket/HTTP 地址；未配置时是网关名。手动测试固定为「面板手动测试」；Telegram / QQ 官方 Bot 默认只发送 URL 的 `origin`（不含账号密码、路径与查询参数），Webhook 保留完整地址 |
| `{reason}` / `${reason}` | 中文断开原因，例如「异常掉线」「心跳超时」 |
| `{detail}` / `${detail}` | 底层断开细节，例如 `code 1006`、`heartbeat timeout`；主动停止时可能为空 |
| `${message}` | 仅 Webhook body：按消息模板渲染后的完整通知文本 |
| `${event}` | 仅 Webhook body：完整事件对象，只能作为整个字段值使用 |

## 内置渠道

### `telegram`

调用 Telegram Bot API `sendMessage`：

- `apiBase`：默认 `https://api.telegram.org`；
- `botToken`：BotFather 给的 token；
- `chatId`：接收通知的私聊或群 chat id。

### `webhook`

向 `url` 发送 `POST` JSON。`body` 留空时发送默认结构：

```json
{ "text": "渲染后的通知文本", "event": { "id": "...", "at": 1790000000000, "state": "disconnected", "reason": "abnormal_disconnect", "account": "...", "instance": "..." } }
```

`body` 非空时作为自定义 JSON 模板，例如：

```json
{
  "title": "QQ 连接断开",
  "content": "时间: ${time}\n账号: ${account}\n实例: ${instance}\n原因: ${reason}\n详情: ${detail}"
}
```

用 `${变量}` 占位，常用变量见上方「占位符说明」。未知变量会让本次发送报错并写日志。

- `token` 非空时自动加 `Authorization: Bearer <token>`；
- `headers` 可追加自定义请求头（不要在这里放密钥，优先用 `token` 字段）。

### `qqbot`（QQ 官方 Bot / QQ 开放平台）

使用 QQ 开放平台官方 Bot API（不是个人 QQ 机器人，也不是 OneBot）：

- `appId` / `clientSecret`：QQ 开放平台机器人 AppID 与 AppSecret；服务端用它们调用 `https://bots.qq.com/app/getAppAccessToken` 换 `access_token`；
- **绑定用户 OpenID**：填好 AppID/AppSecret 后点「绑定用户 OpenID」，60 秒内私聊机器人，只发送面板显示的完整验证码。仅添加好友不会触发绑定。
- **绑定群 OpenID**：60 秒内在目标群 @机器人并只发送完整验证码；若是通过拉机器人入群触发，则在面板核对候选 OpenID 并点「确认此群」。开放平台需开通相应的单聊／群聊事件权限。
- 绑定只保存已核验的目标及本次填写的机器人身份配置，不保存其他草稿。绑定期间若修改机器人身份或对应目标，请重新绑定。
- `openId`：C2C 私聊目标的用户 OpenID；
- `groupOpenId`：群聊目标的群 OpenID；
- 两者至少填一个；都填时分别向私聊和群发送。明确被平台拒绝（如 4xx、业务错误码）时只重试对应目标；响应丢失、超时或 5xx 等送达状态未知时不自动重发，避免重复通知。测试结果区分单聊和群聊；
- 发送接口为 `POST /v2/users/{openid}/messages` / `POST /v2/groups/{group_openid}/messages`，请求头 `Authorization: QQBot <access_token>`，正文 `{"msg_type":0,"content":"..."}`。

## 致谢

QQ 官方 Bot 的 OpenID 绑定流程参考了 [BetterGenshinImpact](https://github.com/babalae/better-genshin-impact/tree/refactor/20260930/BetterGenshinImpact/Service/Notification) 的 `QqWebSocketHelper` / Notification 模块（GPL-3.0）。本项目未直接使用其源码，仅参考流程并独立实现，特此感谢 BetterGenshinImpact 及其贡献者。

## 触发与原因

`src/host.js` 在 `createOneBotClient` 的 `onState` 回调中监听 `disconnected` 和 `stopped`：

- `disconnected` + close code `1006`：`abnormal_disconnect`（异常掉线）；
- `disconnected` + detail 含 `heartbeat` / `心跳`：`heartbeat_timeout`（心跳超时）；
- `disconnected` + close code `1000` / `1001`：`normal_close` / `remote_going_away`；
- `stopped`：`active_disconnect`（主动停止、配置变更或插件关闭）。

事件记录包含 `time`、`account`（`botQQ`）、`instance`（当前 WS/HTTP 端点或 gateway 名）、`gateway`、`state`、`reason`、`detail`。通知发送不阻塞重连和消息主流程；发送失败只写日志。

## 可靠性与扩展

- 每个渠道按 `retries` 有限重试，最终失败记录 `[qq-disconnect] ... 通知最终失败`；
- 同一事件在 `dedupeWindowSec` 内只触发一次；
- 内置渠道实现在 `src/onebot/disconnect-notifier.js`，`createQQDisconnectNotifier({ channels })` 可以传入额外发送器；返回对象的 `registerChannel(name, sender)` 用于运行时注册：
  ```js
  notifier.registerChannel('dingtalk', async ({ message, event, timeoutMs, fetchImpl }) => {
    // 发送 message，失败时 throw；重试由 notifier 统一处理
  })
  ```
- 通知发送器不会获取或记录 token 原文；Telegram `botToken`、Webhook `token`、QQ 官方 Bot 的 `clientSecret` 都在面板公开配置里脱敏。

## 验证

自动测试：

```bash
node --test test/qq-disconnect-notification.test.js
```

手动验证：

1. 在 `config.json` 启用 `webhook`，把 `url` 指向本地临时 HTTP 服务（例如 `http://127.0.0.1:18080/hook`）；
2. 启动 Aurabot/DSH 面板，确认 QQ 已连接；
3. 停止 SnowLuma 或断开 OneBot WS（也可直接调用 `onebot.stop()` 模拟主动断开）；
4. 观察本地 HTTP 服务收到 `POST`，正文含断开时间、账号、实例和原因；
5. 在 `dedupeWindowSec` 内重复断开，确认不会重复发送。
