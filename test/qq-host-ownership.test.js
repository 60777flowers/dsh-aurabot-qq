import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createFakeDsh } from './helpers/fake-dsh.js'
import { startMockOneBot } from './helpers/mock-onebot.js'
import { createIdentity } from '../src/gateway/identity.js'
import { makeFakeAdapter } from './helpers/fake-adapter.js'

// 全量并跑时两个 mock OneBot 的握手和群消息排队会被明显拉长；这个用例本身
// 等的是状态推进，不是固定时延，所以给足超时，避免把资源竞争误报成功能回归。
async function waitFor(predicate, message, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(20)
  }
  assert.fail(message)
}

async function startHost(t, { legacyQqEnabled = false, groups = [], legacySelf, config = {}, beforeApply, hostOptions } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'aurabot-qq-owner-'))
  const oldDir = process.env.AURABOT_DATA_DIR
  const oldWorkspace = process.env.AURABOT_WORKSPACE
  process.env.AURABOT_DATA_DIR = dataDir
  process.env.AURABOT_WORKSPACE = join(dataDir, 'workspace')
  let legacy
  let managed
  let fake
  let host
  t.after(async () => {
    try {
      fake?.dispose()
      await host?.gateway?.stopAll()
      await Promise.all([managed?.close(), legacy?.close()])
    } finally {
      if (oldDir === undefined) delete process.env.AURABOT_DATA_DIR
      else process.env.AURABOT_DATA_DIR = oldDir
      if (oldWorkspace === undefined) delete process.env.AURABOT_WORKSPACE
      else process.env.AURABOT_WORKSPACE = oldWorkspace
      try { rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch {}
    }
  })

  const botQQ = '20000002'
  const ownerQQ = '10000001'
  legacy = await startMockOneBot({ selfId: legacySelf ?? botQQ })
  managed = await startMockOneBot({ selfId: botQQ })
  fake = createFakeDsh({ brain: async () => '收到' })
  const platform = { enabled: true, backend: 'onebot', selfId: botQQ, httpUrl: managed.httpUrl, wsUrl: managed.wsUrl, token: managed.token }
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
    enabled: true,
    legacyQqEnabled,
    setupDone: true,
    dryRun: false,
    allow: { groups },
    gateway: 'onebot',
    botQQ,
    ownerQQ,
    snowluma: {
      httpUrl: legacy.httpUrl,
      wsUrl: legacy.wsUrl,
      httpToken: legacy.token,
      wsToken: legacy.token,
    },
    platforms: { qq: platform },
    ...(typeof config === 'function' ? config(platform) : config),
  }))

  const { apply } = await import('../src/host.js')
  beforeApply?.(dataDir)
  host = apply(fake.ctx, hostOptions)
  await host.ready
  return { host, fake, legacy, managed, botQQ, ownerQQ, platform, dataDir }
}

test('升级后仅启用辅助 QQ 时不显示或启动默认 QQ，添加接口保留旧版归属', async (t) => {
  const { host, fake, legacy } = await startHost(t, {
    legacyQqEnabled: true,
    config: (platform) => ({ botQQ: '', snowluma: {}, platforms: { 'qq#2': platform } }),
  })
  const bootstrap = (await fake.call('/panel/bootstrap')).json()
  assert.equal(bootstrap.legacyQq.userEnabled, false)
  assert.equal(bootstrap.snowluma, null)
  assert.deepEqual(bootstrap.connections.map(({ instanceId }) => instanceId), ['qq#2'])
  const before = host.getConfig().platforms.qq
  const add = (await fake.call('/platforms/add', { platform: 'qq' })).json()
  assert.equal(add.code, 'LEGACY_QQ_OWNS_DEFAULT')
  assert.deepEqual(host.getConfig().platforms.qq, before)
  assert.equal(host.getConfig().legacyQqConnectionEnabled, undefined)
  const platforms = (await fake.call('/platforms')).json()
  assert.equal(platforms.instances.some(({ legacy: direct }) => direct), false)
  assert.equal((await fake.call('/onebot/reconnect')).json().ok, false)
  assert.equal(legacy.calls.length, 0)
})

test('旧版 QQ 配对仅保留核对入口，重启后仍不产生 QQ 主人绑定', async (t) => {
  for (const boundElsewhere of [false, true]) {
    await t.test(boundElsewhere ? '旧 QQ 已绑定其他人' : '旧 QQ 尚未绑定', async (subtest) => {
      let identity
      let owner
      let holder
      const hostOptions = { adapters: [() => makeFakeAdapter({ id: 'feishu', name: '测试飞书' })] }
      const { host, fake, legacy, ownerQQ } = await startHost(subtest, {
        legacyQqEnabled: true, hostOptions,
        config: { gateway: 'snowluma', snowluma: { autoStart: false, autoAttach: false }, platforms: { feishu: { enabled: true } } },
        beforeApply(dataDir) {
          identity = createIdentity({ dataDir: join(dataDir, 'gateway'), log: { info() {}, warn() {}, error() {} } })
          owner = identity.claimOwner('feishu', 'ou_owner')
          if (boundElsewhere) holder = identity.resolve('qq', '10000001')
        },
      })
      const check = async (plugin, dsh) => {
        const bootstrap = (await dsh.call('/panel/bootstrap')).json()
        assert.equal(bootstrap.legacyQq.needsPairReview, true)
        assert.equal(bootstrap.legacyQq.configured, false)
        assert.equal(bootstrap.legacyQq.userEnabled, false)
        assert.equal(bootstrap.legacyQq.active, false)
        assert.equal(bootstrap.snowluma, null)
        assert.deepEqual(bootstrap.connections.map(({ instanceId }) => instanceId), ['feishu'])
        const view = (await dsh.call('/platforms')).json()
        const legacyCard = view.instances.find(({ legacy: direct }) => direct)
        assert.match(legacyCard?.detail || '', /核对旧版 QQ/)
        assert.equal((await dsh.call('/platforms/legacy-qq/toggle', { enabled: true })).json().ok, false)
        assert.equal((await dsh.call('/onebot/reconnect')).json().ok, false)
        assert.equal(plugin.getConfig().ownerQQ, '')
        assert.equal(plugin.getConfig().ownerPersonId, owner)
        assert.equal(plugin.getConfig().legacyQqConnectionEnabled, undefined)
        assert.equal(Boolean(identity.accountOn(owner, 'qq')), false)
        assert.equal(identity.lookup('qq', ownerQQ) || null, holder || null)
        assert.equal(legacy.calls.length, 0)
      }
      await check(host, fake)
      assert.equal((await fake.call('/save', { ownerName: '现有主人', legacyQqPairReviewBot: null })).json().ok, true)
      await host.gateway?.stopAll()
      fake.dispose()
      const restarted = createFakeDsh({ brain: async () => '收到' })
      const { apply } = await import('../src/host.js')
      const restored = apply(restarted.ctx, hostOptions)
      try {
        await restored.ready
        await check(restored, restarted)
      } finally {
        await restored.gateway?.stopAll()
        restarted.dispose()
      }
    })
  }
})

test('清除旧版连接地址后保留的机器人号不能沿用旧验号结果', async (t) => {
  const { fake, legacy } = await startHost(t, {
    legacyQqEnabled: true,
    config: (platform) => ({ ownerQQ: '', platforms: { 'qq#2': platform } }),
    hostOptions: { adapters: [() => makeFakeAdapter({ id: 'feishu', name: '测试飞书' })] },
    beforeApply(dataDir) {
      const identity = createIdentity({ dataDir: join(dataDir, 'gateway'), log: { info() {}, warn() {}, error() {} } })
      identity.claimOwner('feishu', 'ou_owner')
    },
  })
  assert.equal((await fake.call('/onebot/reconnect')).json().ok, true)
  const addresses = { wsUrl: '', httpUrl: '' }
  const saved = (await fake.call('/save', {
    snowluma: addresses, platforms: { qq: addresses, feishu: { enabled: true } },
  })).json()
  assert.equal(saved.ok, true, saved.message)
  const view = (await fake.call('/platforms')).json()
  assert.equal(view.legacyQq.configured, false)
  assert.equal(view.legacyQq.userEnabled, false)
  assert.equal(view.instances.some(({ legacy: direct }) => direct), false)
  await waitFor(() => legacy.connected() === 0, '清除配置后旧版连接仍在线')
})

test('网关 QQ 本号群消息只补进对应群上下文，不触发回复', async (t) => {
  const { host, fake, managed, botQQ, ownerQQ } = await startHost(t, { groups: ['555', '556'] })
  await waitFor(() => host.gateway?.instances().some((entry) => entry.instance === 'qq' && entry.self?.account === botQQ), '网关 QQ 未通过登录核对')
  const text = (value) => ({ type: 'text', data: { text: value } })
  const mentionBot = { type: 'at', data: { qq: botQQ } }
  const echo = '本号在 QQ 前台说的测试文字'
  const groupEvent = (groupId, userId, messageId, message) => ({
    message_type: 'group', group_id: Number(groupId), user_id: Number(userId), message_id: messageId,
    sub_type: 'normal', sender: { user_id: Number(userId), nickname: '群成员', role: 'member' }, message,
  })
  let selfEvents = 0
  const offEvent = host.gateway.onEvent((event) => { if (event.type === 'self-sent') selfEvents++ })
  t.after(offEvent)
  const self = { ...groupEvent('555', botQQ, 9101, [text(echo)]), post_type: 'message_sent' }
  managed.push(self)
  managed.push(self)
  await waitFor(() => selfEvents === 2, '网关没有收到两次本号事件')
  assert.equal(fake.turns.length, 0)
  assert.equal(managed.sent('send_group_msg').length, 0)

  managed.push(groupEvent('556', ownerQQ, 9102, [mentionBot, text('另一个群的问题')]))
  await waitFor(() => fake.turns.length === 1, '另一个群没有启动回复')
  assert.doesNotMatch(fake.turns[0].userText, new RegExp(echo))

  managed.push(groupEvent('555', ownerQQ, 9103, [mentionBot, text('本群的问题')]))
  await waitFor(() => fake.turns.length === 2, '本群没有启动回复')
  assert.equal(fake.turns[1].userText.split(echo).length - 1, 1)
  assert.match(fake.turns[1].userText, /你（本号）/)
})

test('默认 QQ 由网关托管时，旧入口和总开关均不会启动直连', async (t) => {
  const { host, fake, legacy, managed, botQQ, ownerQQ } = await startHost(t)
  await waitFor(() => host.gateway?.instances().some((entry) => entry.instance === 'qq' && entry.self?.account === botQQ), '网关 QQ 未通过登录核对')
  assert.equal(host.onebot, null)
  const statuses = (await fake.call('/platforms')).json().instances
  assert.equal(statuses.filter((entry) => entry.instance === 'qq').length, 1)
  assert.equal(statuses.some((entry) => entry.legacy), false)

  assert.equal((await fake.call('/onebot/reconnect')).json().ok, false)
  assert.equal((await fake.call('/snowluma/attach')).json().ok, false)
  assert.equal((await fake.call('/onebot/test')).json().ok, true)
  assert.equal((await fake.call('/save', { botQQ: '20000003' })).json().ok, false)
  assert.equal((await fake.call('/platforms/settings', { instance: 'qq', patch: { selfId: '20000003' } })).json().ok, false)
  assert.equal(host.getConfig().botQQ, botQQ)
  assert.equal(host.getConfig().platforms.qq.selfId, botQQ)
  assert.equal((await fake.call('/permissions/friends')).json().ok, false)
  managed.state.friends = [{ user_id: Number(ownerQQ), nickname: '主人' }]
  assert.deepEqual((await fake.call('/permissions/friends')).json(), { ok: true, friends: [{ id: ownerQQ, name: '主人' }] })
  assert.ok(managed.sent('get_friend_list').length)

  await host.hub.sendText(`private:${ownerQQ}`, '网关出站')
  assert.equal(managed.sent('send_private_msg').length, 1)
  assert.equal(legacy.calls.length, 0)

  const complete = (await fake.call('/setup/done', { platformOnly: true, completion: 'qq-gateway', platform: 'qq', instance: 'qq' })).json()
  assert.equal(complete.ok, true, complete.message)
  assert.equal(host.getConfig().legacyQqConnectionEnabled, undefined)

  assert.equal((await fake.call('/save', { enabled: false, legacyQqEnabled: true })).json().ok, true)
  assert.equal(host.getConfig().legacyQqEnabled, false)
  await waitFor(() => managed.connected() === 0, '关闭总开关后网关 QQ 未退出')
  assert.equal((await fake.call('/onebot/reconnect')).json().ok, false)

  assert.equal((await fake.call('/save', { enabled: true })).json().ok, true)
  await waitFor(() => managed.connected() === 1, '重新开启总开关后网关 QQ 未恢复')
  await delay(3100) // 等启动看门狗运行一次，再确认没有拉起直连。
  assert.equal(legacy.connected(), 0)
  assert.equal(legacy.calls.length, 0)
})

test('旧版 QQ 专用开关持久化选择，停用清理快照，错号不回滚选择', async (t) => {
  const { host, fake, legacy } = await startHost(t, { legacyQqEnabled: true, legacySelf: '20000003' })
  const toggle = '/platforms/legacy-qq/toggle'
  const initialRevision = host.qqOwnership.status().revision
  assert.equal((await fake.call('/save', { legacyQqConnectionEnabled: true })).json().ok, true)
  assert.equal(host.getConfig().legacyQqConnectionEnabled, undefined)
  assert.equal((await fake.call('/platforms/toggle', { instance: 'qq', enabled: false })).json().ok, false)
  assert.equal((await fake.call(toggle, { enabled: 'false' })).json().ok, false)
  const disabled = (await fake.call(toggle, { enabled: false })).json()
  assert.equal(disabled.ok, true)
  assert.equal(disabled.legacyQq.userEnabled, false)
  assert.ok(disabled.qqOwnershipRevision > initialRevision)
  assert.equal((await fake.call(toggle, { enabled: false })).json().qqOwnershipRevision, disabled.qqOwnershipRevision)
  const state = (await fake.call('/state')).json()
  assert.deepEqual(state.onebot, { state: 'stopped', login: null, endpoint: { httpUrl: '', wsUrl: '' }, problem: '', warmup: null })
  assert.equal(state.snowluma, null)
  assert.equal((await fake.call('/panel/pulse')).json().connections.some(row => row.instanceId === 'onebot'), false)
  const calls = legacy.calls.length
  const diag = (await fake.call('/platforms/legacy-qq/diagnostics')).json()
  assert.equal(diag.ok, true)
  assert.equal(diag.configRevision, disabled.configRevision)
  assert.equal(legacy.calls.length, calls)

  const enabled = (await fake.call(toggle, { enabled: true })).json()
  assert.equal(enabled.ok, true)
  assert.equal(enabled.legacyQq.userEnabled, true)
  await waitFor(() => legacy.sent('get_login_info').length > 0 && legacy.connected() === 0, '旧版未进行错号核对')
  assert.equal(host.getConfig().legacyQqConnectionEnabled, true)
  assert.equal((await fake.call('/panel/pulse')).json().connections.some(row => row.verified), false)
  const verificationCount = legacy.sent('get_login_info').length
  await fake.call('/onebot/reconnect', {})
  assert.ok(legacy.sent('get_login_info').length > verificationCount, '应可显式重试验号')
  assert.equal((await fake.call(toggle, { enabled: false })).json().ok, true)
  assert.equal(host.getConfig().legacyQqConnectionEnabled, false)
  assert.equal(legacy.connected(), 0)
})

test('旧版 QQ 从停用启动，验号后重新绑定到消息中枢', async (t) => {
  const { host, fake, legacy, ownerQQ } = await startHost(t, { legacyQqEnabled: true, config: { legacyQqConnectionEnabled: false } })
  assert.equal(host.onebot, null)
  const off = (await fake.call('/platforms')).json().instances.find(row => row.legacy)
  assert.equal(off.enabled, false)
  assert.equal(off.state, 'stopped')
  assert.equal((await fake.call('/platforms/legacy-qq/toggle', { enabled: true })).json().ok, true)
  await waitFor(() => host.onebot !== null && legacy.connected() === 1, '重新启用后未验号')
  await host.hub.sendText(`private:${ownerQQ}`, '重新启用后可发送')
  assert.equal(legacy.sent('send_private_msg').length, 1)
  assert.equal((await fake.call('/save', { enabled: false })).json().ok, true)
  const stopped = (await fake.call('/platforms')).json().instances.find(row => row.legacy)
  assert.equal(stopped.enabled, true)
  assert.equal(stopped.state, 'stopped')
  assert.equal(host.getConfig().legacyQqConnectionEnabled, true)
})

test('热切换事务核对 revision，提交时一次写入托管和实例，反向切换恢复直连', async (t) => {
  const { host, fake, legacy, managed, ownerQQ, platform, dataDir } = await startHost(t, { legacyQqEnabled: true })
  assert.equal((await fake.call('/onebot/reconnect')).json().ok, true)
  assert.equal((await fake.call('/save', { enabled: false })).json().ok, true)
  const card = (await fake.call('/platforms')).json().instances.find((entry) => entry.instance === 'qq')
  assert.equal(card.legacy, true)
  assert.equal(card.state, 'stopped')
  assert.match(card.detail, /总开关关闭/)
  assert.equal((await fake.call('/save', { enabled: true })).json().ok, true)
  assert.equal((await fake.call('/onebot/reconnect')).json().ok, true)

  const begin = (txnId, legacyQqEnabled) => {
    const options = { txnId, legacyQqEnabled, expectedRevision: host.qqOwnership.status().revision, platform }
    return { transition: host.qqOwnership.begin(options), options }
  }
  assert.throws(() => host.qqOwnership.begin({ txnId: 'stale', expectedRevision: -1, legacyQqEnabled: false, platform }), /revision/)
  const abandoned = begin('abort-before-commit', false)
  await abandoned.transition.prepare()
  assert.throws(() => abandoned.transition.commit({ ...abandoned.options, txnId: 'wrong' }), /revision/)
  assert.throws(() => abandoned.transition.commit({ ...abandoned.options, expectedRevision: -1 }), /revision/)
  assert.equal((await fake.call('/save', { enabled: false })).json().ok, false)
  assert.equal((await fake.call('/save', { ownerName: '同时保存的称呼' })).json().ok, true)
  assert.equal(legacy.connected(), 0)
  await assert.rejects(host.gateway.send({ chatId: 'qq:private:10000001', parts: [{ type: 'text', text: '挂起时不能发' }] }), /迁移期间/)
  await abandoned.transition.abort()
  assert.equal(host.qqOwnership.status().legacyQqEnabled, true)
  await waitFor(() => managed.connected() === 0, '撤销后网关 QQ 未退出')
  await waitFor(() => legacy.connected() === 1, '撤销后旧版 QQ 未恢复')
  assert.equal((await fake.call('/onebot/reconnect')).json().ok, true)

  const forward = begin('cutover', false)
  await forward.transition.prepare()
  forward.transition.commit(forward.options)
  const persisted = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'))
  assert.equal(persisted.legacyQqEnabled, false)
  assert.deepEqual(persisted.platforms.qq, platform)
  assert.equal(persisted.ownerName, '同时保存的称呼')
  assert.equal(host.onebot, null)
  await forward.transition.finish()
  await host.hub.sendText(`private:${ownerQQ}`, '切换后的网关消息')
  assert.equal(legacy.connected(), 0)
  assert.equal(managed.sent('send_private_msg').length, 1)
  await assert.rejects(forward.transition.abort(), /状态已失效/)

  const reverse = begin('reverse', true)
  await reverse.transition.prepare()
  await waitFor(() => managed.connected() === 0, '回切时网关 QQ 未退出')
  reverse.transition.commit(reverse.options)
  await reverse.transition.finish()
  assert.equal(host.getConfig().legacyQqEnabled, true)
  assert.equal(host.getConfig().platforms.qq.enabled, false)
  assert.ok(host.onebot)
  await waitFor(() => legacy.connected() === 1, '反向切换后旧版 QQ 未恢复')
  await host.hub.sendText(`private:${ownerQQ}`, '回切后的直连消息')
  assert.equal(legacy.sent('send_private_msg').length, 1)
})
