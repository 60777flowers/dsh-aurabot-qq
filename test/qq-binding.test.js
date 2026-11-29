// QQ 官方 Bot OpenID 绑定流程（2026-11-29）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createQqBindingManager } from '../src/onebot/qq-binding.js'

class FakeWebSocket {
  static instances = []
  constructor(url) {
    this.url = url
    this.readyState = 0
    this.listeners = {}
    this.sent = []
    FakeWebSocket.instances.push(this)
  }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) }
  emit(type, event = {}) { for (const fn of this.listeners[type] || []) fn(event) }
  open() { this.readyState = 1; this.emit('open') }
  message(value) { this.emit('message', { data: JSON.stringify(value) }) }
  send(value) { this.sent.push(JSON.parse(value)) }
  close() { this.readyState = 3; this.emit('close') }
}

const response = (body) => ({ ok: true, status: 200, async json () { return body } })
const tick = () => new Promise((resolve) => setImmediate(resolve))

async function makeManager (kind = 'user') {
  FakeWebSocket.instances = []
  const calls = []
  const manager = createQqBindingManager({
    WebSocketImpl: FakeWebSocket,
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      if (url.includes('getAppAccessToken')) return response({ access_token: 'access-1' })
      return response({ url: 'wss://gateway.example/ws' })
    },
  })
  const started = manager.start({ type: kind, appId: 'app-1', clientSecret: 'secret-1' })
  assert.equal(started.ok, true)
  await tick(); await tick()
  const socket = FakeWebSocket.instances[0]
  assert.ok(socket, '应建立 QQ 网关 WebSocket')
  socket.open()
  socket.message({ op: 10, d: { heartbeat_interval: 1000 } })
  assert.equal(socket.sent[0].op, 2)
  assert.equal(socket.sent[0].d.token, 'QQBot access-1')
  assert.equal(socket.sent[0].d.intents, 33554432)
  socket.message({ op: 0, t: 'READY', s: 1, d: {} })
  const waiting = manager.status(started.id).binding
  assert.equal(waiting.status, 'waiting')
  return { manager, socket, started, waiting, calls }
}

test('绑定用户：收到 C2C 验证码后返回 author.user_openid', async () => {
  const { manager, socket, started, waiting } = await makeManager('user')
  socket.message({ op: 0, t: 'C2C_MESSAGE_CREATE', s: 2, d: { author: { user_openid: 'user-openid' }, content: `验证码 ${waiting.code}` } })
  const binding = manager.status(started.id).binding
  assert.equal(binding.status, 'success')
  assert.equal(binding.openId, 'user-openid')
})

test('绑定群：收到 GROUP_ADD_ROBOT 后返回 group_openid', async () => {
  const { manager, socket, started } = await makeManager('group')
  socket.message({ op: 0, t: 'GROUP_ADD_ROBOT', s: 2, d: { group_openid: 'group-openid' } })
  const binding = manager.status(started.id).binding
  assert.equal(binding.status, 'success')
  assert.equal(binding.openId, 'group-openid')
})

test('绑定群：群里 @机器人 的验证码也能匹配 group_openid', async () => {
  const { manager, socket, started, waiting } = await makeManager('group')
  socket.message({ op: 0, t: 'GROUP_AT_MESSAGE_CREATE', s: 2, d: { group_openid: 'group-openid', content: `@机器人 ${waiting.code}` } })
  assert.equal(manager.status(started.id).binding.openId, 'group-openid')
})

test('缺少 AppID/AppSecret 不启动绑定；取消可中断流程', async () => {
  const manager = createQqBindingManager({ WebSocketImpl: FakeWebSocket, fetchImpl: async () => response({}) })
  assert.equal(manager.start({ appId: '', clientSecret: 'secret' }).ok, false)
  const started = manager.start({ type: 'user', appId: 'app-1', clientSecret: 'secret-1' })
  manager.cancel(started.id)
  assert.equal(manager.status(started.id).binding.status, 'cancelled')
})
