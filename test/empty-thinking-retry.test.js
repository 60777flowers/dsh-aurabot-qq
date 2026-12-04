// #706：DSH 那边「只有 reasoning 没有 text」时 blocks.size === 1，EMPTY_RESPONSE 不抛，
// 插件侧要在整轮无正文时补要一次正文，不能让她白想一轮、QQ 那边什么也收不到。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFakeDsh } from './helpers/fake-dsh.js'
import { normalize } from '../src/core/config.js'
import { makeTestIdentity } from './helpers/identity.js'

const { createHub } = await import('../src/chat/hub.js')
const OWNER = '10000001'
const BOT = '20000002'
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate) }

function setup(t, { rescue = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aurabot-empty-thinking-'))
  process.env.AURABOT_DATA_DIR = join(root, 'data')
  const fake = createFakeDsh({ brain: async () => '' })
  const cfg = normalize({ enabled: true, dryRun: true, setupDone: true, ownerQQ: OWNER, botQQ: BOT, workspaceDir: join(root, 'workspace'),
    allow: { private: [OWNER], groups: [] }, voice: { enabled: false }, merge: { enabled: false }, chat: { rescueFromThinking: rescue } })
  const identity = makeTestIdentity(OWNER)
  const hub = createHub({ dsh: fake.ctx, getConfig: () => cfg, identity, routeOwner: identity.routeOwner, defaultPlatform: 'qq',
    log: Object.fromEntries(['info', 'warn', 'error', 'debug'].map((k) => [k, (...v) => fake.logs.push(v.join(' '))])),
    onebot: { connected: true, async call() { return { message_id: 1 } } } })
  fake.ctx.effect(() => fake.ctx.on('session/event', hub.onSessionEvent))
  t.after(() => { hub.dispose(); fake.dispose(); rmSync(root, { recursive: true, force: true }) })
  const msg = (text = '在吗') => ({
    post_type: 'message', message_type: 'private', sub_type: 'friend',
    self_id: Number(BOT), user_id: Number(OWNER), message_id: 1,
    sender: { user_id: Number(OWNER), nickname: '主人' }, message: [{ type: 'text', data: { text } }],
  })
  const agent = () => [...fake.agents.values()][0]
  // 只发思考、不发正文的一轮（DSH 那边 reason.kind 仍是 completed）
  const thinkingTurnEnd = (turn) => {
    const a = agent()
    fake.emit('session/event', a.session, { type: 'assistant/message', data: { turn, message: { content: [{ type: 'reasoning', text: 'Reply: 在的\nCareful: 再想想' }] } } })
    fake.emit('session/event', a.session, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
  }
  return { fake, hub, msg, agent, thinkingTurnEnd }
}

test('整轮只有思考没有正文：补要一次正文，不把这一轮当沉默吞掉', async (t) => {
  const s = setup(t)
  await s.hub.onMessage(s.msg())
  await settle()
  const seen = []
  s.agent().followup = (m) => { seen.push(m); return Promise.resolve() }
  s.thinkingTurnEnd(1)
  await settle()
  assert.equal(seen.length, 1, '要补一次正文')
  const text = seen[0].content.filter((c) => c.type === 'text').map((c) => c.text).join('')
  assert.match(text, /只输出了思考过程/)
  assert.match(text, /\[沉默\]/, '要给她「确实不回」的出口')
})

test('补要之后还是只有思考：放弃这一轮，不无限重试', async (t) => {
  const s = setup(t)
  await s.hub.onMessage(s.msg())
  await settle()
  const seen = []
  s.agent().followup = (m) => { seen.push(m); return Promise.resolve() }
  s.thinkingTurnEnd(1)
  await settle()
  assert.equal(seen.length, 1)
  // 同一轮再收到一次 turn/end（没有新一轮 reset）：不该再来一次
  s.thinkingTurnEnd(1)
  await settle()
  assert.equal(seen.length, 1, '同一轮只补一次')
})

test('dryRun 之外正常有正文的回合不受影响', async (t) => {
  const s = setup(t)
  const seen = []
  s.fake.setBrain?.(async () => '在的，怎么啦')
  await s.hub.onMessage(s.msg())
  await settle()
  s.agent().followup = (m) => { seen.push(m); return Promise.resolve() }
  assert.equal(seen.length, 0, '有正文就不该补要')
})
