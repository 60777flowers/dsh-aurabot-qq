# QQ 连接断开通知

Aurabot 可以监听 OneBot 网关状态，在 QQ 连接断开时通过一个或多个外部渠道发出通知。功能默认关闭，关闭时不会改变原有的连接、重连和消息流程。

## 启用方式

日常使用推荐在面板「连接 → 连接状态」卡片下方的「断联通知渠道」按钮打开配置页：总开关、去重窗口、心跳探测、全局模板，以及 Telegram / Webhook / QQ Bot 三个渠道的开关、地址、凭证、模板、超时和重试。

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
        "template": "",
        "timeoutMs": 5000,
        "retries": 2,
        "retryDelayMs": 1000
      },
      "qqbot": {
        "enabled": false,
        "apiBase": "http://127.0.0.1:3000",
        "accessToken": "",
        "targetType": "private",
        "targetId": "",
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
| `heartbeatSec` | 主动心跳探测周期（秒），`0` 表示不主动探测；大于 0 时定期用 `get_login_info` 探活，探测超时按心跳超时发通知并重连 |
| `dedupeWindowSec` | 同一账号、实例的重复断开事件去重窗口（秒）；心跳超时与其后紧随的 WS close 只通知一次 |
| `timeoutMs` | 单个渠道请求的超时时间（毫秒） |
| `retries` | 首次发送失败后的额外重试次数，`0` 表示只尝试一次 |
| `retryDelayMs` | 重试基础间隔；第 N 次重试等待 `retryDelayMs * N` 毫秒 |
| `template` | 全局消息模板，渠道自己的 `template` 非空时优先 |
| `channels.<name>.enabled` | 单独启用/禁用某个渠道 |
| `channels.<name>.template` | 渠道专用模板，留空使用全局模板 |
| `channels.<name>.timeoutMs` / `retries` / `retryDelayMs` | 渠道级覆盖值 |

模板占位符：`{time}`、`{account}`、`{instance}`、`{gateway}`、`{state}`、`{reason}`（中文原因）、`{reasonCode}`（内部原因码）、`{detail}`、`{eventId}`。

## 内置渠道

### `telegram`

调用 Telegram Bot API `sendMessage`：

- `apiBase`：默认 `https://api.telegram.org`；
- `botToken`：BotFather 给的 token；
- `chatId`：接收通知的私聊或群 chat id。

### `webhook`

向 `url` 发送 `POST` JSON：

```json
{ "text": "渲染后的通知文本", "event": { "id": "...", "at": 1790000000000, "state": "disconnected", "reason": "abnormal_disconnect", "account": "...", "instance": "..." } }
```

- `token` 非空时自动加 `Authorization: Bearer <token>`；
- `headers` 可追加自定义请求头（不要在这里放密钥，优先用 `token` 字段）。

### `qqbot`

通过 OneBot v11 HTTP API 发消息（适合另有一个可用的 OneBot HTTP 服务/NapCat）：

- `apiBase`：例如 `http://127.0.0.1:3000`；
- `accessToken`：OneBot HTTP token，可留空；
- `targetType`：`private` 或 `group`；
- `targetId`：QQ 号或群号。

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
- 通知发送器不会获取或记录 token 原文；Telegram `botToken`、Webhook `token`、QQBot `accessToken` 都在面板公开配置里脱敏。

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
