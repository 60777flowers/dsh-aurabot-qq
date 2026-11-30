import test from 'node:test'
import assert from 'node:assert/strict'
import { createDisconnectHeartbeat } from '../src/onebot/disconnect-heartbeat.js'

function harness() {
  let at = 0
  let enabled = true
  let generation = 1
  let connected = true
  let failures = 0
  const calls = []
  const capture = () => {
    const bound = generation
    return {
      isCurrent: () => connected && generation === bound,
      call: (action, params, options) => new Promise((resolve, reject) => calls.push({ action, options, resolve, reject })),
    }
  }
  const tick = createDisconnectHeartbeat({
    now: () => at,
    state: () => ({ enabled: enabled && connected, generation, intervalMs: 1000 }),
    capture,
    onFailure: () => { failures++ },
  })
  return {
    tick, calls, advance: () => { at += 1000 }, failures: () => failures,
    disable: () => { enabled = false }, stop: () => { connected = false; generation++ },
    replace: () => { generation++ },
  }
}
const timedOut = () => Object.assign(new Error('超时'), { code: 'ONEBOT_WS_TIMEOUT' })

test('断联探活关闭时不发请求，同代际即使间隔已到也仅一条在途', async () => {
  const h = harness()
  const first = h.tick()
  h.advance()
  await h.tick()
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].action, 'get_login_info')
  assert.equal(h.calls[0].options.transport, 'ws')
  h.calls[0].resolve()
  await first
  h.disable()
  h.advance()
  await h.tick()
  assert.equal(h.calls.length, 1)
})

test('断联探活旧结果不得重连已停止或替换的连接', async () => {
  for (const action of ['stop', 'replace', 'disable']) {
    const h = harness()
    const old = h.tick()
    h[action]()
    if (action === 'replace') {
      const next = h.tick()
      assert.equal(h.calls.length, 2)
      h.calls[1].resolve()
      await next
    }
    h.calls[0].reject(timedOut())
    await old
    assert.equal(h.failures(), 0, action)
  }
})

test('只对在用连接的传输故障或探活超时采取动作，不处理业务错误', async () => {
  const h = harness()
  const first = h.tick()
  h.calls[0].reject(Object.assign(new Error('超时'), { data: { message: '超时', retcode: 100 } }))
  await first
  assert.equal(h.failures(), 0)
  h.advance()
  const second = h.tick()
  h.calls[1].reject(timedOut())
  await second
  assert.equal(h.failures(), 1)
})
