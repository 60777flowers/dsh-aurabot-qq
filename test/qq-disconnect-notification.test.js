// QQ 断开通知：配置归一化、事件分类、渠道发送、重试和去重回归（2026-11-28）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { normalize, publicConfig, mergeFromPanel } from '../src/core/config.js'
import { classifyDisconnect, createQQDisconnectNotifier } from '../src/onebot/disconnect-notifier.js'

const silent = { info () {}, warn () {}, debug () {}, error () {} }
const fixedNow = Date.UTC(2026, 10, 28, 13, 0, 0)
const response = (status = 200, body = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  async json () { return body },
  async text () { return typeof body === 'string' ? body : JSON.stringify(body) },
})

const noticeConfig = (channels = {}, extra = {}) => ({
  qqDisconnectNotice: {
    enabled: true,
    dedupeWindowSec: 60,
    timeoutMs: 1000,
    retries: 1,
    retryDelayMs: 1,
    template: '断开 {account} / {reason} / {instance}',
    channels,
    ...extra,
  },
})
const event = { state: 'disconnected', detail: 'code 1006', account: '10001', instance: 'ws://127.0.0.1:3001' }

function notifier (config, fetchImpl, extra = {}) {
  return createQQDisconnectNotifier({
    getConfig: () => config,
    log: silent,
    fetchImpl,
    now: () => fixedNow,
    sleep: async () => {},
    ...extra,
  })
}

test('配置：默认关闭，三个内置渠道都有独立配置', () => {
  const n = normalize({}).qqDisconnectNotice
  assert.equal(n.enabled, false)
  assert.equal(n.dedupeWindowSec, 60)
  assert.equal(n.channels.telegram.enabled, false)
  assert.equal(n.channels.webhook.enabled, false)
  assert.equal(n.channels.webhook.body, '')
  assert.equal(n.channels.qqbot.enabled, false)
  assert.equal(n.channels.qqbot.appId, '')
  assert.equal(n.channels.qqbot.apiBase, 'https://api.sgroup.qq.com')
  assert.equal(n.channels.qqbot.accessToken, undefined, '旧 OneBot accessToken 字段已移除')
  assert.equal(n.channels.qqbot.targetType, undefined, '旧 targetType 字段已移除')
})

test('配置：渠道凭证在面板公开配置里脱敏', () => {
  const c = normalize(noticeConfig({
    telegram: { enabled: true, botToken: 'bot-secret' },
    webhook: { enabled: true, token: 'webhook-secret' },
    qqbot: { enabled: true, clientSecret: 'qq-secret' },
  }))
  const p = publicConfig(c).qqDisconnectNotice.channels
  assert.equal(p.telegram.botToken, '')
  assert.equal(p.telegram.botTokenSet, true)
  assert.equal(p.webhook.token, '')
  assert.equal(p.webhook.tokenSet, true)
  assert.equal(p.qqbot.clientSecret, '')
  assert.equal(p.qqbot.clientSecretSet, true)
})

test('配置：渠道凭证传 null 能清空，空串保持旧值（面板清空按钮走 null）', () => {
  const c = normalize(noticeConfig({
    telegram: { enabled: true, botToken: 'bot-secret' },
    webhook: { enabled: true, token: 'webhook-secret' },
    qqbot: { enabled: true, clientSecret: 'qq-secret' },
  }))
  const cleared = mergeFromPanel(c, { qqDisconnectNotice: { channels: { telegram: { botToken: null } } } })
  assert.equal(cleared.qqDisconnectNotice.channels.telegram.botToken, '')
  const unchanged = mergeFromPanel(c, { qqDisconnectNotice: { channels: { telegram: { botToken: '' } } } })
  assert.equal(unchanged.qqDisconnectNotice.channels.telegram.botToken, 'bot-secret')
})

test('classifyDisconnect：主动停止、异常关闭、正常关闭、心跳超时能被区分', () => {
  assert.equal(classifyDisconnect('stopped'), 'active_disconnect')
  assert.equal(classifyDisconnect('disconnected', 'code 1006'), 'abnormal_disconnect')
  assert.equal(classifyDisconnect('disconnected', 'code 1000'), 'normal_close')
  assert.equal(classifyDisconnect('disconnected', 'heartbeat timeout'), 'heartbeat_timeout')
})

test('总开关关闭时不发任何渠道请求', async () => {
  let calls = 0
  const n = notifier({ qqDisconnectNotice: { enabled: false } }, async () => { calls++; return response() })
  const r = await n.notify(event)
  assert.equal(calls, 0)
  assert.equal(r.skipped, 'disabled')
})

test('心跳超时按中文原因渲染模板，并与紧随的 close 事件去重', async () => {
  const bodies = []
  const n = notifier(noticeConfig({ webhook: { enabled: true, url: 'https://example.test/hook' } }), async (url, init) => {
    bodies.push(JSON.parse(init.body)); return response()
  })
  const first = await n.notify({ ...event, detail: 'heartbeat timeout', reason: 'heartbeat_timeout' })
  assert.equal(first.ok, true)
  assert.match(bodies[0].text, /心跳超时/)
  const second = await n.notify({ state: 'stopped', detail: '', account: '10001', instance: 'ws://127.0.0.1:3001' })
  assert.equal(second.skipped, 'deduped', '心跳超时后紧随的主动停止不应再发一条')
  assert.equal(bodies.length, 1)
})

test('webhook 渠道按模板发送；失败按配置重试；同一事件窗口内去重', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return calls.length === 1 ? response(500) : response(200, { ok: true })
  }
  const n = notifier(noticeConfig({ webhook: { enabled: true, url: 'https://example.test/hook', token: 'h' } }), fetchImpl)
  const first = await n.notify(event)
  assert.equal(first.ok, true)
  assert.equal(calls.length, 2, '第一次 500 后应重试一次')
  assert.equal(calls[0].init.headers.authorization, 'Bearer h')
  const body = JSON.parse(calls[1].init.body)
  assert.equal(body.text, '断开 10001 / 异常掉线 / ws://127.0.0.1:3001')
  assert.equal(body.event.reason, 'abnormal_disconnect')
  assert.equal(body.event.account, '10001')

  const second = await n.notify(event)
  assert.equal(second.skipped, 'deduped')
  assert.equal(calls.length, 2, '同一事件短时间重复触发不应再发')
})

test('webhook 的自定义 JSON body 支持 Aurabot 变量占位', async () => {
  const calls = []
  const body = `{
  "title": "QQ 连接断开",
  "content": "时间: \${time}\\n账号: \${account}\\n实例: \${instance}\\n原因: \${reason}\\n详情: \${detail}"
}`
  const n = notifier(noticeConfig({
    webhook: { enabled: true, url: 'https://example.test/hook', body },
  }), async (url, init) => { calls.push({ url, init }); return response(200) })
  const r = await n.notify(event)
  assert.equal(r.ok, true)
  const payload = JSON.parse(calls[0].init.body)
  assert.equal(payload.title, 'QQ 连接断开')
  assert.match(payload.content, /账号: 10001/)
  assert.match(payload.content, /实例: ws:\/\/127\.0\.0\.1:3001/)
  assert.match(payload.content, /原因: 异常掉线/)
  assert.match(payload.content, /详情: code 1006/)
})

test('telegram 渠道调用 Bot API，带 chat_id 和模板文本', async () => {
  const calls = []
  const n = notifier(noticeConfig({
    telegram: { enabled: true, botToken: 'T', chatId: 'C' },
  }), async (url, init) => { calls.push({ url, init }); return response(200, { ok: true }) })
  const r = await n.notify(event)
  assert.equal(r.ok, true)
  assert.equal(calls[0].url, 'https://api.telegram.org/botT/sendMessage')
  const body = JSON.parse(calls[0].init.body)
  assert.equal(body.chat_id, 'C')
  assert.equal(body.text, '断开 10001 / 异常掉线 / ws://127.0.0.1:3001')
})

test('qqbot 渠道使用 QQ 开放平台官方 Bot API（AppID/AppSecret -> token，C2C/群 OpenID）', async () => {
  const calls = []
  let tokenCalls = 0
  const n = notifier(noticeConfig({
    qqbot: { enabled: true, appId: 'app-1', clientSecret: 'secret-1', openId: 'user-openid', groupOpenId: 'group-openid' },
  }), async (url, init) => {
    calls.push({ url, init })
    if (url === 'https://bots.qq.com/app/getAppAccessToken') {
      tokenCalls++
      return response(200, { access_token: 'access-1', expires_in: '7200' })
    }
    return response(200, { id: 'msg-1' })
  })
  const r = await n.notify(event)
  assert.equal(r.ok, true)
  assert.equal(tokenCalls, 1)
  const tokenCall = calls.find((c) => c.url === 'https://bots.qq.com/app/getAppAccessToken')
  assert.deepEqual(JSON.parse(tokenCall.init.body), { appId: 'app-1', clientSecret: 'secret-1' })
  const messages = calls.filter((c) => c.url.includes('/messages'))
  assert.deepEqual(messages.map((c) => c.url), [
    'https://api.sgroup.qq.com/v2/users/user-openid/messages',
    'https://api.sgroup.qq.com/v2/groups/group-openid/messages',
  ])
  for (const c of messages) {
    assert.equal(c.init.headers.authorization, 'QQBot access-1')
    assert.deepEqual(JSON.parse(c.init.body), { msg_type: 0, content: '断开 10001 / 异常掉线 / ws://127.0.0.1:3001' })
  }
  // 同一 notifier 的后续通知复用 access_token，不重复换 token。
  await n.notify({ ...event, account: '10002' })
  assert.equal(tokenCalls, 1)
})

test('可注册自定义渠道，内置渠道之外也能扩展', async () => {
  const got = []
  const n = notifier(noticeConfig({ custom: { enabled: true } }), async () => response(), {
    channels: { custom: async ({ message, event: ev }) => { got.push({ message, ev }) } },
  })
  const r = await n.notify(event)
  assert.equal(r.ok, true)
  assert.equal(got.length, 1)
  assert.equal(got[0].message, '断开 10001 / 异常掉线 / ws://127.0.0.1:3001')
  assert.equal(got[0].ev.state, 'disconnected')
})

test('面板手工测试：绕过总开关和渠道 enabled，直接用草稿配置发送', async () => {
  const calls = []
  const cfg = noticeConfig({ telegram: { enabled: false, botToken: 'T', chatId: 'C' } }, { enabled: false }).qqDisconnectNotice
  const n = notifier(noticeConfig({ telegram: { enabled: false, botToken: 'T', chatId: 'C' } }, { enabled: false }), async (url, init) => {
    calls.push({ url, init })
    return response(200, { ok: true })
  })
  const r = await n.testChannel('telegram', cfg, { account: '10001' })
  assert.equal(r.ok, true)
  assert.equal(r.channel, 'telegram')
  assert.equal(calls.length, 1)
  const body = JSON.parse(calls[0].init.body)
  assert.equal(body.chat_id, 'C')
  assert.match(body.text, /手工测试/)
  assert.match(body.text, /10001/)
})

test('宿主接线：onState 的 disconnected/stopped 会调用通知服务', () => {
  const host = readFileSync(new URL('../src/host.js', import.meta.url), 'utf8')
  assert.match(host, /createQQDisconnectNotifier\s*\(/, '宿主应创建断开通知服务')
  assert.match(host, /if \(s === 'disconnected' \|\| s === 'stopped'\)/, '应监听两类断开状态')
  assert.match(host, /disconnectNotifier\.notify\s*\(/, '断开状态应触发通知')
  assert.match(host, /heartbeatSec/, '应提供可选心跳探测')
  assert.match(host, /route\('\/panel\/notice-test'/, '应提供面板手工测试接口')
  assert.match(host, /disconnectNotifier\.testChannel\s*\(/, '手工测试应调用通知服务')
})
