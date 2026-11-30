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
      return response({ url: 'wss://api.sgroup.qq.com/websocket' })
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

test('绑定用户：收到 C2C 验证码后返回 author.user_openid', async t => {
  const { manager, socket, started, waiting } = await makeManager('user')
  t.after(() => manager.cancel(started.id))
  socket.message({ op: 0, t: 'FRIEND_ADD', s: 2, d: { openid: 'unverified' } })
  assert.equal(manager.status(started.id).binding.status, 'waiting')
  socket.message({ op: 0, t: 'C2C_MESSAGE_CREATE', s: 3, d: { author: { user_openid: 'unverified' }, content: `0${waiting.code}1` } })
  assert.equal(manager.status(started.id).binding.status, 'waiting')
  socket.message({ op: 0, t: 'C2C_MESSAGE_CREATE', s: 4, d: { author: { user_openid: 'user-openid' }, content: ` ${waiting.code} ` } })
  const binding = manager.status(started.id).binding
  assert.equal(binding.status, 'success')
  assert.equal(binding.openId, 'user-openid')
  assert.equal(manager.matches(started.id, 'user', 'user-openid', { appId: 'app-1', clientSecret: 'secret-1' }), true)
  assert.equal(manager.matches(started.id, 'group', 'user-openid', { appId: 'app-1', clientSecret: 'secret-1' }), false)
  assert.equal(manager.matches(started.id, 'user', 'user-openid', { appId: 'app-1', clientSecret: 'rotated' }), false)
})

test('绑定群：入群只生成候选，确认选中的群后才返回成功', async t => {
  const { manager, socket, started } = await makeManager('group')
  t.after(() => manager.dispose?.())
  socket.message({ op: 0, t: 'GROUP_ADD_ROBOT', s: 2, d: { group_openid: 'group-openid' } })
  const binding = manager.status(started.id).binding
  assert.equal(binding.status, 'candidate')
  assert.equal(binding.openId, '')
  assert.equal(binding.candidateOpenId, 'group-openid')
  assert.equal(manager.confirm(started.id, 'different').ok, false)
  assert.equal(manager.confirm(started.id, binding.candidateOpenId).binding.openId, 'group-openid')
})

test('绑定群：群里 @机器人 的验证码也能匹配 group_openid', async t => {
  const { manager, socket, started, waiting } = await makeManager('group')
  t.after(() => manager.dispose?.())
  socket.message({ op: 0, t: 'GROUP_AT_MESSAGE_CREATE', s: 2, d: { group_openid: 'group-openid', content: `<@!bot> ${waiting.code}` } })
  assert.equal(manager.status(started.id).binding.openId, 'group-openid')
})

test('缺少 AppID/AppSecret 不启动绑定；取消可中断流程', async () => {
  const manager = createQqBindingManager({ WebSocketImpl: FakeWebSocket, fetchImpl: async () => response({}) })
  assert.equal(manager.start({ appId: '', clientSecret: 'secret' }).ok, false)
  const started = manager.start({ type: 'user', appId: 'app-1', clientSecret: 'secret-1' })
  manager.cancel(started.id)
  assert.equal(manager.status(started.id).binding.status, 'cancelled')
})

test('取消发生在 token 或 gateway REST 等待中时，中止请求且不会创建迟到 socket', async () => {
  for (const blockToken of [true, false]) {
    const step = Promise.withResolvers()
    const reached = Promise.withResolvers()
    let created = 0
    const manager = createQqBindingManager({
      WebSocketImpl: class { constructor() { created++ } },
      fetchImpl: (url, init) => {
        if (url.includes('getAppAccessToken') && !blockToken) return response({ access_token: 'token' })
        reached.resolve(init.signal)
        return step.promise
      },
    })
    const start = manager.start({ appId: 'app', clientSecret: 'secret' })
    const signal = await reached.promise
    manager.cancel(start.id)
    step.resolve(response(blockToken ? { access_token: 'late' } : { url: 'wss://api.sgroup.qq.com/websocket' }))
    await tick()
    assert.equal(signal.aborted, true)
    assert.equal(created, 0)
  }
})

test('已知请求 ID 可以在 start 抵达前撤销；成功待保存的结果也可撤销', async t => {
  let calls = 0
  const manager = createQqBindingManager({ fetchImpl: async () => { calls++; return response({}) } })
  t.after(() => manager.dispose())
  const id = 'a'.repeat(32)
  assert.equal(manager.cancel(id).ok, true)
  assert.equal(manager.start({ id, appId: 'app', clientSecret: 'secret' }).ok, false)
  assert.equal(calls, 0)

  const bound = await makeManager('user')
  t.after(() => bound.manager.dispose())
  bound.socket.message({ op: 0, t: 'C2C_MESSAGE_CREATE', d: { author: { user_openid: 'one' }, content: bound.waiting.code } })
  const config = { appId: 'app-1', clientSecret: 'secret-1' }
  assert.equal(bound.manager.matches(bound.started.id, 'user', 'one', config), true)
  assert.equal(bound.manager.cancel(bound.started.id).binding.openId, '')
  assert.equal(bound.manager.matches(bound.started.id, 'user', 'one', config), false)
})

test('活跃任务数有限，终态到期回收，卸载中止所有任务', () => {
  let now = 0
  const manager = createQqBindingManager({ log: {}, now: () => now, fetchImpl: () => new Promise(() => {}) })
  const starts = Array.from({ length: 8 }, () => manager.start({ appId: 'app', clientSecret: 'secret' }))
  assert.ok(starts.every(r => r.ok))
  assert.equal(manager.start({ appId: 'app', clientSecret: 'secret' }).ok, false)
  manager.cancel(starts[0].id)
  assert.equal(manager.status(starts[0].id).binding.status, 'cancelled')
  now += 121_000
  assert.equal(manager.status(starts[0].id).ok, false)
  manager.dispose()
  assert.equal(manager.status(starts[1].id).ok, false)
  assert.equal(manager.start({ appId: 'app', clientSecret: 'secret' }).ok, false)
})
