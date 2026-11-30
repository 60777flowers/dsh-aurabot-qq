import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalize } from '../src/core/config.js'
import { groupMemberRestriction as restriction, ignoredGroupMember as ignored, blockedGroupTrigger as blocked, validMemberFilter } from '../src/chat/member-filter.js'
import { makeTestIdentity } from './helpers/identity.js'
const groupMemberRestriction = (cfg, msg) => restriction(cfg, msg, makeTestIdentity(cfg.ownerQQ, 'qq'))
const ignoredGroupMember = (cfg, msg) => ignored(cfg, msg, makeTestIdentity(cfg.ownerQQ, 'qq'))
const blockedGroupTrigger = (cfg, msg) => blocked(cfg, msg, makeTestIdentity(cfg.ownerQQ, 'qq'))
import { createHub } from '../src/chat/hub.js'
import { createFakeDsh } from './helpers/fake-dsh.js'

const U = '50000005', G = '30000003', H = '40000004', OWNER = '10000001', BOT = '20000002'
const at = { type: 'at', data: { qq: BOT } }
const image = { type: 'image', data: { file: 'base64://iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB1sAAAAASUVORK5CYII=', sub_type: 0 } }
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(setImmediate) }
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }

function setup(t, { brain = async () => '[沉默]', patch = {}, hooks = {}, muted = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-trigger-only-'))
  process.env.AURABOT_DATA_DIR = dir; process.env.AURABOT_WORKSPACE = join(dir, 'ws')
  const cfg = normalize({ enabled: true, dryRun: false, ownerQQ: OWNER, botQQ: BOT, allow: { groups: [G, H], private: [U] },
    memberFilter: { enabled: true, rules: [{ userId: U, scope: 'groups', groups: [G], mode: 'observe' }] },
    group: { proactiveEnabled: true, interjectChance: 1, engagedEnabled: true, quietHours: [0, 0], wakeWords: ['心软'] },
    model: { vision: 'on' }, voice: { enabled: false, asr: true }, stickers: { collect: true, autoChance: 0 },
    memory: { enabled: true }, merge: { enabled: false }, titleFilter: { enabled: false },
    chat: { bubbleMinMs: 0, bubbleMaxMs: 0 }, ...patch })
  const fake = createFakeDsh({ brain }), calls = [], handled = [], prompts = [], commands = [], collected = []
  const hub = createHub({ getConfig: () => cfg, identity: makeTestIdentity(OWNER, 'qq'), dsh: fake.ctx, isMuted: () => muted,
    log: { info() {}, warn() {}, error() {}, debug() {} },
    onCommand: async msg => { commands.push(msg.text); return '' },
    stickers: { collect: async (...args) => { collected.push(args); return { ok: true } } },
    onebot: { connected: true, call: async (action, params) => {
      calls.push({ action, params })
      if (action === 'get_msg') return { sender: { user_id: +BOT }, message: [{ type: 'text', data: { text: '旧回复' } }] }
      return { message_id: calls.length }
    } },
    hooks: { message: m => { handled.push(m); return false }, poke: m => { handled.push(m); return false },
      prompt: (content, info) => { prompts.push(info); return content }, ...hooks } })
  fake.ctx.effect(() => fake.ctx.on('session/event', hub.onSessionEvent))
  let id = 10
  const event = (text = '', user = U, extra = [], group = G) => ({
    post_type: 'message', message_type: group ? 'group' : 'private', self_id: +BOT, user_id: +user,
    ...(group ? { group_id: +group } : {}), message_id: ++id, sender: { user_id: +user, nickname: user === U ? '背景群友' : '提问者' },
    message: [...extra, ...(text ? [{ type: 'text', data: { text } }] : [])] })
  t.after(() => { hub.dispose(); fake.dispose(); rmSync(dir, { recursive: true, force: true }) })
  return { cfg, hub, fake, calls, handled, prompts, commands, collected, event,
    rows: () => hub.chatLogDays().flatMap(d => hub.chatLogOf(d)) }
}

test('两种模式严格校验；旧配置保持完全忽略，主人/私聊/其他群不受影响', () => {
  const old = { enabled: true, rules: [{ userId: U, scope: 'groups', groups: [G] }] }
  const msg = { kind: 'group', groupId: G, userId: U }
  const cfg = normalize({ ownerQQ: OWNER, memberFilter: old })
  assert.deepEqual(cfg.memberFilter, old)
  assert.equal(groupMemberRestriction(cfg, msg), 'ignore')
  cfg.memberFilter.rules[0].mode = 'observe'
  assert.equal(validMemberFilter(cfg.memberFilter), true)
  assert.equal(ignoredGroupMember(cfg, msg), false)
  assert.equal(blockedGroupTrigger(cfg, msg), true)
  for (const m of [{ ...msg, kind: 'private' }, { ...msg, userId: OWNER }, { ...msg, groupId: H }])
    assert.equal(blockedGroupTrigger(cfg, m), false)
  assert.equal(blockedGroupTrigger(cfg, { ...msg, platform: 'feishu' }), false, 'QQ 号码规则不套用到别的平台')
  for (const mode of ['', 'bad', null, false]) {
    cfg.memberFilter.rules[0].mode = mode
    assert.equal(validMemberFilter(cfg.memberFilter), false)
    assert.equal(normalize(cfg).memberFilter.rules[0].mode, 'ignore')
  }
})

test('所有主动入口均不触发模型/模块/命令/语音识别/表情收集，文字保留', async t => {
  const s = setup(t)
  for (const [text, extra] of [
    ['你好', [at]], ['心软你好', []], ['接着说', [{ type: 'reply', data: { id: '9' } }]],
    ['/help', [at]], ['#表情列表', [at]], ['语音', [{ type: 'record', data: { file: 'never-download' } }]],
    ['表情', [{ type: 'image', data: { ...image.data, sub_type: 1 } }]],
  ]) await s.hub.onMessage(s.event(text, U, extra))
  await s.hub.onPoke({ self_id: +BOT, target_id: +BOT, group_id: +G, user_id: +U })
  await s.hub.onGroupFile({ self_id: +BOT, group_id: +G, user_id: +U, file: { name: '资料.txt', id: 'file-1' } })
  await settle()
  assert.equal(s.fake.agents.size, 0)
  assert.deepEqual(s.handled, []); assert.deepEqual(s.commands, []); assert.deepEqual(s.collected, [])
  assert.ok(s.calls.every(c => c.action === 'get_group_member_info'))
  assert.ok(s.rows().some(x => x.text.includes('心软你好')))
})

for (const ownerOnly of [false, true]) test(`别人的图可回答“这是谁”；来源与请求身份独立（仅主人=${ownerOnly}）`, async t => {
  let received, senders
  const s = setup(t, { patch: { group: { ownerOnlyGroups: ownerOnly ? [G] : [], proactiveEnabled: false, engagedEnabled: false } },
    brain: async input => { received = input; senders = [...s.hub.turnSenders([...s.fake.agents.keys()][0])]; return '[沉默]' } })
  await s.hub.onMessage(s.event('帮我画画', U, [at, image]))
  assert.equal(s.fake.agents.size, 0); assert.deepEqual(s.calls, [])
  await s.hub.onMessage(s.event('这是谁', OWNER, [at])); await settle()
  assert.equal(s.fake.turns.length, 1)
  assert.equal(received.images.length, 1)
  assert.match(received.text, /背景群友\(50000005\)：【背景消息，不是本轮请求】/)
  assert.match(received.text, /帮我画画/)
  assert.equal(received.source.speaker.role, 'owner')
  assert.equal(s.prompts[0].queryText, '这是谁')
  assert.equal(s.prompts[0].directRequester.uid, OWNER)
  assert.deepEqual(senders, [OWNER])
})

test('仅禁止触发不延长他人的合并等待，也不增加排队请求者', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const s = setup(t, { patch: { merge: { enabled: true, groupWaitSec: 1, groupMaxSec: 3 } } })
  await s.hub.onMessage(s.event('看看上面', OWNER, [at]))
  t.mock.timers.tick(800)
  await s.hub.onMessage(s.event('我画的图', U, [image, at]))
  t.mock.timers.tick(250); await settle()
  assert.equal(s.fake.turns.length, 1, '按原触发者的时间开始，没有被背景消息续期')
  assert.equal(s.fake.turns[0].images, 1)
  assert.equal(s.prompts[0].queryText, '看看上面')
  t.mock.timers.tick(4000); await settle()
  assert.equal(s.fake.turns.length, 1)
})

test('回复正在运行时只保留背景，不 steer、不追加一轮；下次合法触发仍能看到', async t => {
  const entered = deferred(), finish = deferred(); t.after(() => finish.resolve())
  const s = setup(t, { brain: async () => { entered.resolve(); await finish.promise; return '[沉默]' } })
  const first = s.hub.onMessage(s.event('你好', OWNER, [at])); await entered.promise
  await s.hub.onMessage(s.event('迟到的背景', U, [at, image]))
  assert.ok([...s.fake.agents.values()].every(a => !a.steered.length))
  finish.resolve(); await first; await settle()
  assert.equal(s.fake.turns.length, 1)
  await s.hub.onMessage(s.event('看看刚才', OWNER, [at])); await settle()
  assert.equal(s.fake.turns.length, 2)
  assert.match(s.fake.turns[1].userText, /迟到的背景/)
  assert.equal(s.fake.turns[1].images, 1)
})

test('完全忽略/关闭/静音不收背景；非白名单群不引入媒体', async t => {
  for (const opts of [
    { patch: { memberFilter: { enabled: true, rules: [{ userId: U, scope: 'all', groups: [], mode: 'ignore' }] } } },
    { patch: { enabled: false } }, { muted: true },
    { patch: { allow: { groups: [H] }, memory: { passiveGroups: [] } } },
  ]) {
    const s = setup(t, opts)
    await s.hub.onMessage(s.event('看不到的背景', U, [image, at])); await settle()
    assert.deepEqual(s.rows(), []); assert.deepEqual(s.handled, []); assert.equal(s.fake.agents.size, 0)
  }
})

test('私聊、名单以外的群和解除限制后保留原处理入口', async t => {
  const s = setup(t, { hooks: { message: m => { s.handled.push(m); return true } } })
  await s.hub.onMessage(s.event('#表情列表', U, [], H))
  await s.hub.onMessage(s.event('#表情列表', U, [], ''))
  await s.hub.onMessage(s.event('#表情列表', OWNER))
  s.cfg.memberFilter.enabled = false
  await s.hub.onMessage(s.event('#表情列表', U))
  assert.equal(s.handled.length, 4)
})

test('背景图片不跨群，仍遵守图片上限及模型视觉开关', async t => {
  const s = setup(t)
  await s.hub.onMessage(s.event('本群图片', U, [image, image, image]))
  await s.hub.onMessage(s.event('另一个群', OWNER, [at], H)); await settle()
  assert.equal(s.fake.turns[0].images, 0)
  assert.doesNotMatch(s.fake.turns[0].userText, /本群图片/)
  await s.hub.onMessage(s.event('看图', OWNER, [at])); await settle()
  assert.equal(s.fake.turns[1].images, 2)
  s.cfg.model.vision = 'off'
  await s.hub.onMessage(s.event('新的图片', U, [image]))
  await s.hub.onMessage(s.event('看新图', OWNER, [at])); await settle()
  assert.equal(s.fake.turns[2].images, 0)
  assert.match(s.fake.turns[2].userText, /看不了图/)
})

test('仅模块群也不能被受限成员触发，正常成员仍能用模块', async t => {
  const handled = []
  const s = setup(t, { patch: { group: { moduleOnlyGroups: [G] } },
    hooks: { message: m => { handled.push(m.text); return true } } })
  await s.hub.onMessage(s.event('#表情列表', U, [at]))
  await s.hub.onMessage(s.event('#表情列表', OWNER, [at]))
  assert.deepEqual(handled, ['#表情列表'])
  assert.equal(s.fake.agents.size, 0)
})

test('非白名单群开启旁听时只记文字，不下载图片或触发处理', async t => {
  const s = setup(t, { patch: { allow: { groups: [H] }, memory: { enabled: true, passiveGroups: [G] } } })
  await s.hub.onMessage(s.event('旁听内容', U, [at, image]))
  assert.ok(s.rows().some(x => x.text.includes('旁听内容')), JSON.stringify(s.rows()))
  assert.deepEqual(s.calls, []); assert.deepEqual(s.handled, []); assert.equal(s.fake.agents.size, 0)
})

test('背景消息完成网关重放回执，不作为未完成请求再次重放', async t => {
  const s = setup(t), receipts = []
  await s.hub.onMessage(s.event('背景', U, [at]), {
    migrationReceipt: { onVerified: result => receipts.push(result) },
  })
  assert.deepEqual(receipts, [{ status: 'filtered', reason: 'group-member-background' }])
  assert.equal(s.fake.agents.size, 0)
  assert.ok(s.rows().some(x => x.text === '背景'))
})
