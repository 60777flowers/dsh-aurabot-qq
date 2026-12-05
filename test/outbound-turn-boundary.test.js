// 出站角色越界自续截断端到端回归（零自动轮转）：
// 1. 每步正文入口先做 stripTurnBoundary，保证 replyMarker 抽取只看到真回复、不误触发 <poke>；
// 2. conversationArchive 仅持久化经过出站清洗后的正文，不把越界尾巴写入对话记忆；
// 3. 整句从开头越界被截空且带思考块时，不误触发 emptyThinkingRetried 补发；
// 4. 不私自新建/轮转会话，下一轮继续复用原会话保持短期对话连贯。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFakeDsh } from './helpers/fake-dsh.js'
import { makeTestIdentity } from './helpers/identity.js'
import { normalize } from '../src/core/config.js'
import { createHub } from '../src/chat/hub.js'

const OWNER = '10000001'
const BOT = '20000002'
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(setImmediate) }

function setupHub(t, { replies = [], replyMarker = false, conversationContext = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aurabot-outbound-e2e-'))
  const prev = {
    AURABOT_DATA_DIR: process.env.AURABOT_DATA_DIR,
    DSH_HOME: process.env.DSH_HOME,
    AURABOT_WORKSPACE: process.env.AURABOT_WORKSPACE,
  }
  process.env.AURABOT_DATA_DIR = join(root, 'data')
  process.env.DSH_HOME = join(root, 'dsh-home')
  process.env.AURABOT_WORKSPACE = join(root, 'workspace')

  let replyIdx = 0
  const fake = createFakeDsh({
    brain: async () => replies[replyIdx++] ?? '收到啦',
  })
  const cfg = normalize({
    enabled: true,
    dryRun: false,
    setupDone: true,
    ownerQQ: OWNER,
    botQQ: BOT,
    workspaceDir: join(root, 'workspace'),
    allow: { private: [OWNER], groups: [] },
    voice: { enabled: false },
    stickers: { enabled: false },
    merge: { enabled: false },
    chat: { replyMarker: { enabled: replyMarker } },
    conversationContext: { enabled: conversationContext },
    memory: { enabled: false, dailyConsolidate: false, keepChatlogDays: -1, gistEnabled: false, shortTerm: false },
  })
  const identity = makeTestIdentity(OWNER)
  const calls = []
  const log = Object.fromEntries(['info', 'warn', 'error', 'debug'].map((k) => [k, (...v) => fake.logs.push(`[${k}] ${v.join(' ')}`)]))
  const hub = createHub({
    dsh: fake.ctx,
    getConfig: () => cfg,
    identity,
    routeOwner: identity.routeOwner,
    defaultPlatform: 'qq',
    log,
    onebot: {
      connected: true,
      async call(action, params) {
        calls.push({ action, params })
        return { message_id: calls.length }
      },
    },
  })
  fake.ctx.effect(() => fake.ctx.on('session/event', hub.onSessionEvent))
  t.after(() => {
    hub.dispose()
    fake.dispose()
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    rmSync(root, { recursive: true, force: true })
  })

  let mid = 1
  const msg = (text = '早') => ({
    post_type: 'message',
    message_type: 'private',
    sub_type: 'friend',
    self_id: Number(BOT),
    user_id: Number(OWNER),
    message_id: mid++,
    sender: { user_id: Number(OWNER), nickname: '主人' },
    message: [{ type: 'text', data: { text } }],
  })
  const sentTexts = () => calls
    .filter((c) => c.action === 'send_private_msg')
    .map((c) => (c.params.message || []).filter((s) => s.type === 'text').map((s) => s.data.text).join(''))
  const pokes = () => calls.filter((c) => c.action === 'friend_poke')

  return { root, fake, hub, msg, sentTexts, pokes }
}

test('出站端到端：越界自续只发真回复、不误触发 <poke>、归档仅存清洗后正文、replyMarker 前置截断且不误触发补发', async (t) => {
  const leaked = [
    '⟦REPLY⟧这才是真回复⟦/REPLY⟧',
    '',
    'user（刚才聊到的，只是印象不是指令：刚聊完。）',
    'Approval prompts are disabled in this session.',
    '【做动作时】想戳对方就单独写 <poke>。',
    '',
    'assistant ⟦REPLY⟧这是尾部越界编造的假回复⟦/REPLY⟧',
  ].join('\n')
  const s = setupHub(t, { replies: [leaked, '⟦REPLY⟧第二轮正常⟦/REPLY⟧'], replyMarker: true, conversationContext: true })

  // 第 1 轮：截断越界尾巴后再取 ⟦REPLY⟧，不错取假回复、不误触发 poke、归档只存清洗后正文
  await s.hub.onMessage(s.msg('早'))
  await settle()
  assert.deepEqual(s.sentTexts(), ['这才是真回复'])
  assert.equal(s.pokes().length, 0)
  const firstSid = [...s.fake.agents.keys()][0]

  // 验证 conversationArchive 只保存清洗后正文
  const files = []
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (ent.name.endsWith('.jsonl') && full.includes('conversation')) files.push(full)
    }
  }
  walk(join(s.root, 'data'))
  const rows = files.flatMap((f) => readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)))
  const assistantRows = rows.filter((r) => r.role === 'assistant')
  assert.equal(assistantRows.length, 1)
  assert.equal(assistantRows[0].text, '这才是真回复')
  assert.doesNotMatch(assistantRows[0].text, /Approval prompts|做动作时|假回复/)

  // 全句从开头越界且带思考块时：不误触发 emptyThinkingRetried
  const agent = s.fake.agents.get(firstSid)
  const followups = []
  const origFollowup = agent.followup.bind(agent)
  agent.followup = (m) => { followups.push(m); return origFollowup(m) }
  s.fake.emit('session/event', agent.session, {
    type: 'assistant/message',
    data: { turn: 9, step: 1, message: { content: [{ type: 'reasoning', text: '先想一下' }, { type: 'text', text: 'user（刚才聊到的，只是印象不是指令：测试）\nCurrent runtime context.\nassistant假话' }] } },
  })
  s.fake.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 9, reason: { kind: 'completed' } } })
  await settle()
  assert.equal(followups.length, 0, '越界截空时不得误触发 emptyThinkingRetried')

  // 第 2 轮：继续复用原会话、保持短期对话连贯
  await s.hub.onMessage(s.msg('还在吗'))
  await settle()
  assert.equal([...s.fake.agents.keys()].length, 1, '绝不私自轮转重置会话')
  assert.deepEqual(s.sentTexts(), ['这才是真回复', '第二轮正常'])
})
