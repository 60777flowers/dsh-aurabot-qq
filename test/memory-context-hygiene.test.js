// 上下文卫生与记忆按需注入回归：
// 1. contextVia 回归：DSH 常驻 aurabot-context 不含「你最近做过的事」，非 DSH 渠道显式保留且不重复；
// 2. recentEvents 增量带入 + 稳定时间标签 + compaction/end 重置；
// 3. onCommitted 幂等提交时机（含普通会话与共享私聊 steer 准入/未接纳）与延迟 touch/recallLog.shown；
// 4. prompt 指纹自动登记锁：增量带入的「你最近做过的事」自动进入 sources.memory 并被出站指纹拦截；
// 5. shortHint 门限：同会话连续聊（即使后台刷新）不重复注入，跨平台 noteVia / 老格式兜底 / 规范化 / compaction/end 精确放行；
// 6. recallHint / recallHintAsync 会话内滑窗去重、预算感知不提前消费、recallCount=0 与 reassignPerson 保真。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFakeDsh } from './helpers/fake-dsh.js'
import { makeTestIdentity } from './helpers/identity.js'
import { normalize } from '../src/core/config.js'
import { createHub } from '../src/chat/hub.js'
import { createGateway } from '../src/gateway/index.js'
import { createIdentity } from '../src/gateway/identity.js'
import { fixedSharedPrimary } from '../src/gateway/shared-private-route.js'
import { makeFakeAdapter } from './helpers/fake-adapter.js'
import { createMemoryStore } from '../src/features/memory.js'
import { readMemoryState, writeMemoryState } from './helpers/memory-state.js'
import memoryModule from '../src/modules/memory/index.js'

const OWNER = '10000001'
const BOT = '20000002'
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(setImmediate) }

function isolateEnv(t, root) {
  const prev = {
    AURABOT_DATA_DIR: process.env.AURABOT_DATA_DIR,
    DSH_HOME: process.env.DSH_HOME,
    AURABOT_WORKSPACE: process.env.AURABOT_WORKSPACE,
  }
  process.env.AURABOT_DATA_DIR = join(root, 'data')
  process.env.DSH_HOME = join(root, 'dsh-home')
  process.env.AURABOT_WORKSPACE = join(root, 'workspace')
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })
}

function setupHubWithMemory(t, { replies = [], replyMarker = false, conversationContext = false, promptFilter = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aurabot-hygiene-'))
  isolateEnv(t, root)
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
    memory: {
      enabled: true,
      dailyConsolidate: false,
      keepChatlogDays: -1,
      gistEnabled: false,
      shortTerm: true,
      shortTermIdleMinutes: 0,
      recallCount: 2,
      recallTotal: 2,
    },
  })
  const identity = makeTestIdentity(OWNER)
  const calls = []
  const log = Object.fromEntries(['info', 'warn', 'error', 'debug'].map((k) => [k, (...v) => fake.logs.push(`[${k}] ${v.join(' ')}`)]))
  const contextFns = []
  const promptFns = []
  const disposers = []

  const hub = createHub({
    dsh: fake.ctx,
    getConfig: () => cfg,
    identity,
    routeOwner: identity.routeOwner,
    defaultPlatform: 'qq',
    log,
    contextProviders: [(args) => contextFns.map((fn) => fn(args)).filter(Boolean).join('\n\n')],
    hooks: {
      prompt: async (content, info) => {
        if (promptFilter && promptFilter(content, info) === null) return null
        let cur = content
        for (const fn of promptFns) {
          const next = await fn(cur, info)
          if (next === null) return null
          if (Array.isArray(next)) cur = next
        }
        return cur
      },
    },
    onebot: {
      connected: true,
      async call(action, params) {
        calls.push({ action, params })
        return { message_id: calls.length }
      },
    },
  })
  const memory = memoryModule.setup({
    dsh: fake.ctx,
    config: () => cfg,
    setConfig: () => {},
    log,
    core: { hub, http: { route() {} }, identity, routeOwner: identity.routeOwner, resolveOwnerRoute: () => null },
    context: (fn) => contextFns.push(fn),
    on: (ev, fn) => { if (ev === 'prompt') promptFns.push(fn) },
    every: () => {},
    tool: () => {},
    route: () => {},
    command: () => {},
    onDispose: (fn) => disposers.push(fn),
  })
  fake.ctx.effect(() => fake.ctx.on('session/event', hub.onSessionEvent))
  t.after(() => {
    for (const fn of disposers) try { fn() } catch {}
    hub.dispose()
    fake.dispose()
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

  return { root, fake, cfg, hub, memory, msg, calls, sentTexts, pokes }
}

test('contextVia 回归 + DSH 常驻快照解耦：DSH aurabot-context 不含易变经历，非 DSH 渠道显式保留且不重复', async (t) => {
  const s = setupHubWithMemory(t, { replies: ['好的', '嗯嗯'] })
  s.memory.addEvent({ text: '刚在空间发了测试日记', about: OWNER, tags: ['日记'] })

  // 非 DSH 渠道 contextVia 必须继续包含「你最近做过的事」，且带 query 时也不重复
  const viaPlain = s.memory.contextVia({ qq: OWNER })
  assert.match(viaPlain, /你最近做过的事：.*刚在空间发了测试日记/)
  const viaQuery = s.memory.contextVia({ qq: OWNER, query: '今天空间写了什么' })
  assert.equal((viaQuery.match(/你最近做过的事：/g) || []).length, 1, 'contextVia 带 query 时不得重复拼两段经历')

  // DSH 会话：第 1 轮在 user prompt 增量带入（带稳定时间戳），而常驻 aurabot-context 不含「你最近做过的事」
  await s.hub.onMessage(s.msg('早'))
  await settle()
  assert.equal(s.fake.turns.length, 1)
  assert.doesNotMatch(s.fake.turns[0].ctxText, /你最近做过的事/, 'DSH 常驻快照不得再带易变经历')
  assert.match(s.fake.turns[0].userText, /你最近做过的事：\[今天 \d{2}:\d{2}\].*刚在空间发了测试日记/)

  // 第 2 轮无新事件：0 字节追加
  await s.hub.onMessage(s.msg('午好'))
  await settle()
  assert.equal(s.fake.turns.length, 2)
  assert.doesNotMatch(s.fake.turns[1].userText, /你最近做过的事/, '没有新经历时后续轮次不再重复注入')

  // 新增 1 条经历：只增量带入新那一条，不重复旧条
  s.memory.addEvent({ text: '刚看完一部测试短片', about: OWNER, tags: ['B站'] })
  await s.hub.onMessage(s.msg('在干嘛'))
  await settle()
  assert.equal(s.fake.turns.length, 3)
  assert.match(s.fake.turns[2].userText, /刚看完一部测试短片/)
  assert.doesNotMatch(s.fake.turns[2].userText, /刚在空间发了测试日记/, '已注入过的旧经历不再复读')

  // compaction/end 后自动重置去重状态，下一轮重新带入最近 24h 经历
  const agent = [...s.fake.agents.values()][0]
  s.fake.emit('session/event', agent.session, { type: 'compaction/end', data: { turn: 3 } })
  await s.hub.onMessage(s.msg('压缩后再聊'))
  await settle()
  assert.equal(s.fake.turns.length, 4)
  assert.match(s.fake.turns[3].userText, /你最近做过的事：.*刚看完一部测试短片/)
})

test('onCommitted 幂等提交时机：prompt 被过滤或 followup 抛错时绝不提前消费事件与短期印象', async (t) => {
  let blockFirst = true
  const s = setupHubWithMemory(t, {
    replies: ['第一次成功', '第二次成功'],
    promptFilter: () => (blockFirst ? null : undefined),
  })
  s.memory.addEvent({ text: '不能被丢失的新经历', about: OWNER, tags: ['日记'] })
  const addedMem = s.memory.add({ text: '测试用户喜欢在周六下午去海边散步', about: OWNER, importance: 0.8, source: 'tool', chatId: `private:${OWNER}` })

  // 1) prompt hook 返回 null（被过滤）：事件、touch 统计与 recallLog.shown 绝不能提前消费
  await s.hub.onMessage(s.msg('周六下午去海边散步被过滤的一句'))
  await settle()
  assert.equal(s.fake.turns.length, 0)
  assert.equal(s.memory.list().find((m) => m.id === addedMem.id)?.lastHit || 0, 0, '被过滤轮次不得提前 touch 记忆')
  assert.equal(s.memory.recalls()[0]?.shown, undefined, '被过滤轮次不得提前写入 recallLog.shown')

  // 2) 放开过滤但模拟 agent.followup 抛错：事件依然不能被消费
  blockFirst = false
  let failOnce = true
  const agent = [...s.fake.agents.values()][0]
  assert.ok(agent, '第 1 步过滤前会话应已建好')
  const origFollowup = agent.followup.bind(agent)
  agent.followup = (m) => {
    if (failOnce) { failOnce = false; return Promise.reject(new Error('simulated followup error')) }
    return origFollowup(m)
  }
  await s.hub.onMessage(s.msg('周六下午去海边散步发送失败的一句'))
  await settle()
  assert.equal(s.fake.turns.length, 0)
  assert.equal(s.memory.list().find((m) => m.id === addedMem.id)?.lastHit || 0, 0, 'followup 失败轮次不得提前 touch 记忆')

  // 3) 真正成功的这一轮：必须完整收到未消费的经历，且此时才落 touch / recallLog.shown
  await s.hub.onMessage(s.msg('周六下午去海边散步真正成功的一句'))
  await settle()
  assert.equal(s.fake.turns.length, 1)
  assert.match(s.fake.turns[0].userText, /不能被丢失的新经历/, '前两次未送达的轮次绝不能提前消费事件')
  assert.ok((s.memory.list().find((m) => m.id === addedMem.id)?.lastHit || 0) > 0, '真正送达后应记录 touch')
  assert.ok((s.memory.recalls()[0]?.shown || []).includes(addedMem.id), '真正送达后应写入 recallLog.shown')

  await s.hub.onMessage(s.msg('随后一句'))
  await settle()
  assert.equal(s.fake.turns.length, 2)
  assert.doesNotMatch(s.fake.turns[1].userText, /不能被丢失的新经历/, '成功提交后才进入去重')
})

test('prompt 指纹登记锁：增量带入的「你最近做过的事」自动进入 sources.memory 并被出站指纹拦截', async (t) => {
  const secretEvent = '刚测试完一条超长且独特的经历记录文本，用来验证提示词指纹自动登记保护生效'
  // 模型裸吐出事件正文（不带「（你最近做过的事：」外壳，注入壳规则认不出它）：
  // 只有 hub.js 的 memoryPromptRanges 把新增量块真正登记进 sources.memory，出站指纹才能整条拦截为沉默！
  const s = setupHubWithMemory(t, {
    replies: [secretEvent],
  })
  s.memory.addEvent({ text: secretEvent, about: OWNER, tags: ['日记'] })

  await s.hub.onMessage(s.msg('早'))
  await settle()
  assert.equal(s.fake.turns.length, 1)
  assert.match(s.fake.turns[0].userText, new RegExp(secretEvent))
  assert.deepEqual(s.sentTexts(), [], '裸复述新增量经历正文时，必须因已登记进 sources.memory 指纹而被整条拦截')
})

test('shortHint 门限：同会话连续聊（即使后台刷新）不重复注入，跨平台更新 / 老格式兜底 / 压缩后精确放行', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'short-gate-'))
  const prevDir = process.env.AURABOT_DATA_DIR
  process.env.AURABOT_DATA_DIR = dir
  const cfg = normalize({
    ownerQQ: OWNER,
    model: { provider: 'p', model: 'm' },
    memory: { enabled: true, dailyConsolidate: false, keepChatlogDays: -1, gistEnabled: false, shortTerm: true, shortTermIdleMinutes: 0 },
  })
  let summary = '刚聊到周末爬山计划'
  const dsh = {
    get: () => null,
    llm: {
      async *stream() {
        yield { type: 'text-delta', text: summary }
        yield { type: 'finish', reason: { kind: 'completed' } }
      },
    },
  }
  const log = { info() {}, warn() {}, debug() {} }
  const hub = createHub({ dsh, getConfig: () => cfg, log, onebot: {}, stickers: {}, tts: {} })
  const memory = createMemoryStore({ dsh, getConfig: () => cfg, hub, log })
  t.after(() => {
    hub.dispose()
    if (prevDir === undefined) delete process.env.AURABOT_DATA_DIR
    else process.env.AURABOT_DATA_DIR = prevDir
    rmSync(dir, { recursive: true, force: true })
  })

  const chat = { kind: 'private', chatId: `private:${OWNER}`, userId: OWNER }
  const sid = 'session-test-short'
  const now = Date.now()

  // 1) 老格式兜底（无 chatId/via/channelLatest）：首轮放行 1 次，下一轮去重
  const legacyState = readMemoryState(dir)
  legacyState.shortTerm = { [OWNER]: { text: '老版本短期摘要', at: now - 30_000, through: now - 30_000 } }
  writeMemoryState(dir, legacyState)
  assert.match(memory.recallHint(chat, '早', '', sid), /老版本短期摘要/)
  assert.doesNotMatch(memory.recallHint(chat, '早', '', sid), /老版本短期摘要/, '老格式兜底只注入一次')

  // 2) 同会话 QQ 刷新 shortTerm：仍在当前活跃会话内，即使摘要更新也绝不重复注入
  hub.logChat(`private:${OWNER}`, '主人', '今天改去海边吧', OWNER, { at: now - 20_000 })
  await memory.tick()
  const st1 = readMemoryState(dir).shortTerm[OWNER]
  assert.equal(st1.chatId, `qq:private:${OWNER}`, '新格式应写入规范 chatId 与 channelLatest')
  assert.doesNotMatch(memory.recallHint(chat, '海边怎么样', '', sid), /刚才聊到的/, '同会话连续聊天不重复贴短期摘要')

  // 3) 跨平台 noteVia（抖音）带来新对话：立刻放行 1 次，随后再次跳过
  summary = '刚在抖音聊完新电影'
  memory.noteVia({ via: 'douyin', qq: OWNER, who: 'user', text: '刚刷到新电影预告', at: now - 10_000 })
  await memory.tick()
  assert.match(memory.recallHint(chat, '回来了', '', sid), /刚在抖音聊完新电影/, '跨平台新消息必须放行一次')
  assert.doesNotMatch(memory.recallHint(chat, '然后呢', '', sid), /刚在抖音聊完新电影/, '同一份跨平台摘要不重复贴')

  // 4) 同会话 QQ 继续刷新（旧抖音记录仍在 2h 窗口内，但无更新的外部时间）：不得误判为新外部消息
  summary = 'QQ 里继续聊晚饭'
  hub.logChat(`private:${OWNER}`, '主人', '晚饭吃面吧', OWNER, { at: now - 2_000 })
  await memory.tick()
  assert.doesNotMatch(memory.recallHint(chat, '面条加蛋', '', sid), /刚才聊到的/, '旧外部记录不得在后续 QQ 刷新时反复触发注入')

  // 5) compaction/end 重置后：下一轮立刻重新带入一次
  memory.resetSessionHints(sid)
  assert.match(memory.recallHint(chat, '压缩后第一句', '', sid), /QQ 里继续聊晚饭/)
})

test('recallHint 会话内滑窗去重：跳过近期已注入记忆并把预算让给新记忆，compaction 后重置', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'recall-dedup-'))
  const prevDir = process.env.AURABOT_DATA_DIR
  process.env.AURABOT_DATA_DIR = dir
  const cfg = normalize({
    ownerQQ: OWNER,
    model: { provider: 'p', model: 'm' },
    memory: { enabled: true, dailyConsolidate: false, keepChatlogDays: -1, gistEnabled: false, shortTerm: false, recallCount: 2, recallTotal: 2 },
  })
  const dsh = { get: () => null }
  const log = { info() {}, warn() {}, debug() {} }
  const hub = createHub({ dsh, getConfig: () => cfg, log, onebot: {}, stickers: {}, tts: {} })
  const memory = createMemoryStore({ dsh, getConfig: () => cfg, hub, log })
  t.after(() => {
    hub.dispose()
    if (prevDir === undefined) delete process.env.AURABOT_DATA_DIR
    else process.env.AURABOT_DATA_DIR = prevDir
    rmSync(dir, { recursive: true, force: true })
  })

  for (let i = 1; i <= 4; i++) {
    memory.add({ text: `测试用户准备机器学习面试的第 ${i} 条复习要点`, about: OWNER, importance: 0.9 - i * 0.05, source: 'tool', chatId: `private:${OWNER}` })
  }
  const chat = { kind: 'private', chatId: `private:${OWNER}`, userId: OWNER }
  const sid = 'session-test-recall'

  // 第 1 轮拿到 Top 2（第 1、2 条）
  const h1 = memory.recallHint(chat, '聊聊机器学习面试复习要点', '', sid)
  assert.match(h1, /第 1 条复习要点/)
  assert.match(h1, /第 2 条复习要点/)

  // 第 2 轮紧接着再问：第 1、2 条跳过，预算让给第 3、4 条！
  const h2 = memory.recallHint(chat, '还有什么机器学习面试复习要点', '', sid)
  assert.doesNotMatch(h2, /第 1 条复习要点/)
  assert.doesNotMatch(h2, /第 2 条复习要点/)
  assert.match(h2, /第 3 条复习要点/)
  assert.match(h2, /第 4 条复习要点/)

  // 第 3 轮：4 条全在滑窗内，不再复读
  const h3 = memory.recallHint(chat, '机器学习面试复习要点', '', sid)
  assert.doesNotMatch(h3, /你记得这些事/)

  // compaction/end 后清空滑窗：立即允许重新召回
  memory.resetSessionHints(sid)
  const h4 = memory.recallHint(chat, '机器学习面试复习要点', '', sid)
  assert.match(h4, /第 1 条复习要点/)
})

test('共享私聊 onCommitted 时序：主消息准入即提交不让 steer 重复，未接纳的 steer 绝不提前消费事件', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'shared-steer-commit-'))
  isolateEnv(t, dir)
  const log = { info() {}, debug() {}, warn() {}, error() {}, child() { return this } }
  const id = createIdentity({ dataDir: join(dir, 'identity'), log })
  const ownerId = id.claimOwner('qq', OWNER)
  const cfg = normalize({
    enabled: true,
    dryRun: false,
    ownerLevel: 'social',
    ownerPersonId: ownerId,
    ownerQQ: OWNER,
    workspaceDir: join(dir, 'workspace'),
    ownerAuthorization: { owner: ownerId, revision: '11111111-2222-4333-8444-555555555555' },
    multiPlatformPrivateSession: true,
    ownerPrimary: { mode: 'fixed', platform: 'qq', instance: 'qq', account: OWNER },
    platforms: { qq: { enabled: true } },
    voice: { enabled: false },
    stickers: { enabled: false },
    merge: { enabled: false },
    chat: { thinkingGuard: { enabled: false } },
    memory: { enabled: true, dailyConsolidate: false, keepChatlogDays: -1, gistEnabled: false, shortTerm: false },
  })
  const gateway = createGateway({ config: cfg, dataDir: (...p) => join(dir, ...p), identity: id, log })
  const qq = makeFakeAdapter({ id: 'qq', self: { account: BOT }, caps: { text: true, proactive: 'free' } })
  gateway.register(() => qq)
  await gateway.sync()

  const listeners = new Map()
  const emit = (n, ...a) => { for (const f of listeners.get(n) || []) f(...a) }
  const agents = new Map()
  let seqCounter = 0
  const turn1Gate = Promise.withResolvers()
  const receivedMsgs = []

  function makeAgent(sid) {
    let dshTurn = 0
    let idleChain = Promise.resolve()
    const session = { id: sid, seq: 0, inheritedEventCount: 0, events: [], isOwnSeq: () => true, eventAt: (i) => session.events[i] }
    const inbox = {
      nextTurn: [],
      nextStep: [],
      remove(mid) {
        for (const arr of [inbox.nextTurn, inbox.nextStep]) {
          const i = arr.findIndex((x) => x.id === mid)
          if (i >= 0) { arr.splice(i, 1); return true }
        }
        return false
      },
    }
    const agent = {
      id: sid,
      session,
      inbox,
      cancel() {},
      ctx: { tools: { register: () => () => {}, restrict: () => () => {} }, systemPrompt: { context: () => () => {} } },
      whenIdle: () => idleChain,
      steer(msg) {
        inbox.nextStep.push(msg)
        receivedMsgs.push({ kind: 'steer', text: msg.content.map((c) => c.text).join('\n') })
      },
      followup(msg) {
        receivedMsgs.push({ kind: 'followup', text: msg.content.map((c) => c.text).join('\n') })
        idleChain = idleChain.then(async () => {
          dshTurn++
          const myTurn = dshTurn
          emit('agent/inbox/claimed', { agent, message: msg, turn: myTurn })
          const s = seqCounter++
          session.seq = s + 1
          session.events[s] = { type: 'agent/inbox/spliced', seq: s, data: { inserted: [{ id: msg.id }] } }
          emit('session/event', session, session.events[s])
          for (const fn of listeners.get('agent/pre-step') || []) {
            await fn({ agent, messages: [msg], turn: myTurn, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'allow', messages: [msg] }))
          }
          if (myTurn === 1) await turn1Gate.promise
          const e = seqCounter++
          session.seq = e + 1
          session.events[e] = { type: 'turn/end', seq: e, data: { turn: myTurn, reason: { kind: 'completed' } } }
          emit('session/event', session, { type: 'assistant/message', data: { turn: myTurn, message: { content: [{ type: 'text', text: '收到' }] } } })
          emit('session/event', session, session.events[e])
        })
        return idleChain
      },
    }
    agents.set(sid, agent)
    return agent
  }

  const wsObj = { id: 'workspace', path: join(dir, 'workspace'), title: 'Aurabot', sessionIds: [], async attachSession() {} }
  const dsh = {
    on(n, f) { if (!listeners.has(n)) listeners.set(n, new Set()); listeners.get(n).add(f); return () => listeners.get(n).delete(f) },
    get: (n) => dsh.services?.[n],
    agents: { get: (k) => agents.get(k) },
    sessions: { flush: async () => true },
    attachments: { admitPromptContent: async (c) => c },
    workspaceRegistry: { list: () => [wsObj], get: (k) => (k === wsObj.id ? wsObj : null), create: async () => wsObj, archiveSession: async () => {}, archivedSessionIds: [], unarchiveSession: async () => {} },
    services: {
      sessionProjections: {},
      sessionController: {
        create: async () => { makeAgent('s-shared-1'); return { sessionId: 's-shared-1' } },
        resolveAgent: async (k) => ({ agent: agents.get(k) || makeAgent(k) }),
        fork: async () => ({ sessionId: 'sf' }),
        rename: async () => {},
      },
    },
  }

  let memory
  const hub = createHub({
    dsh,
    getConfig: () => cfg,
    log,
    gateway,
    identity: id,
    resolveSharedPrimary: () => fixedSharedPrimary({ cfg, identity: id, instances: gateway.instances() }),
    hooks: {
      prompt: async (content, info) => {
        const hint = await memory.recallHintAsync(info.chat, info.queryText || '', info.prevText || '', info.sessionId, info.speakers || [], [], true, {
          includeRecent: true,
          onCommit: info.onCommitted,
        })
        return hint ? [{ type: 'text', text: hint }, ...content] : content
      },
    },
  })
  memory = createMemoryStore({ dsh, getConfig: () => cfg, hub, identity: id, log })
  dsh.on('session/event', hub.onSessionEvent)
  t.after(async () => {
    hub.dispose()
    await gateway.stopAll()
    memory.close?.()
    id.close?.()
    rmSync(dir, { recursive: true, force: true })
  })

  memory.addEvent({ text: '刚发了一条唯一的测试日记事件XYZ', about: ownerId, tags: ['日记'] })
  const submitted = []
  gateway.onMessage((m) => submitted.push(hub.onGatewayMessage(m)))

  // Msg 1：进入第 1 轮并完成 agent/pre-step 准入，然后暂停在 turn1Gate
  qq.pushInbound({ messageId: 'm1', chat: { kind: 'private', id: OWNER }, sender: { account: OWNER, name: '主人' }, parts: [{ type: 'text', text: '第一句' }] })
  for (let i = 0; i < 50 && receivedMsgs.length < 1; i++) await new Promise((r) => setTimeout(r, 10))

  // Msg 2：在第 1 轮已准入但未结束时作为 steer 进入 inbox.nextStep（不会被第 1 轮接纳）
  memory.addEvent({ text: '只在Steer里出现的新事件ABC', about: ownerId, tags: ['日记'] })
  qq.pushInbound({ messageId: 'm2', chat: { kind: 'private', id: OWNER }, sender: { account: OWNER, name: '主人' }, parts: [{ type: 'text', text: '补一句' }] })
  for (let i = 0; i < 50 && receivedMsgs.length < 2; i++) await new Promise((r) => setTimeout(r, 10))

  // 结束第 1 轮（Msg 2 未接纳，从 inbox 退回）
  turn1Gate.resolve()
  await Promise.all(submitted)

  // Msg 3：新一轮必须仍能看到未接纳的 ABC，且不重复 XYZ
  qq.pushInbound({ messageId: 'm3', chat: { kind: 'private', id: OWNER }, sender: { account: OWNER, name: '主人' }, parts: [{ type: 'text', text: '第三句' }] })
  for (let i = 0; i < 50 && receivedMsgs.length < 3; i++) await new Promise((r) => setTimeout(r, 10))
  await Promise.all(submitted)

  assert.equal(receivedMsgs.length, 3)
  assert.equal(receivedMsgs[0].kind, 'followup')
  assert.match(receivedMsgs[0].text, /测试日记事件XYZ/)
  assert.doesNotMatch(receivedMsgs[0].text, /新事件ABC/)

  assert.equal(receivedMsgs[1].kind, 'steer')
  assert.doesNotMatch(receivedMsgs[1].text, /测试日记事件XYZ/, '主消息准入后 steer 不得重复注入 XYZ')
  assert.match(receivedMsgs[1].text, /新事件ABC/)

  assert.equal(receivedMsgs[2].kind, 'followup')
  assert.doesNotMatch(receivedMsgs[2].text, /测试日记事件XYZ/)
  assert.match(receivedMsgs[2].text, /新事件ABC/, '未接纳的 steer 不得提前消费 ABC，下一轮必须补带')
})

test('记忆预算与边界修复：预算挤掉不提前消费、recallCount=0 在异步路径生效、老 chatId 规范化与 reassignPerson 保留来源', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-medium-fixes-'))
  isolateEnv(t, dir)
  let recallCount = 2
  const cfg = normalize({
    ownerQQ: OWNER,
    memory: {
      enabled: true,
      dailyConsolidate: false,
      keepChatlogDays: -1,
      gistEnabled: false,
      shortTerm: true,
      recallCount,
      recallTotal: 2,
      recallHintMaxChars: 300,
    },
  })
  const log = { info() {}, warn() {}, debug() {} }
  const memory = createMemoryStore({
    dsh: { get: () => null },
    getConfig: () => ({ ...cfg, memory: { ...cfg.memory, recallCount } }),
    identity: makeTestIdentity(OWNER),
    hub: { chatLogDays: () => [], chatLogOf: () => [] },
    log,
  })
  t.after(() => {
    memory.close?.()
    rmSync(dir, { recursive: true, force: true })
  })

  // 1) 预算仅 300 字时：shortHint + 4 条长 recentEvents 占满第 1 轮，被挤掉的第 4 条事件与 Rust 记忆绝不能被提前消费
  const dataDir = join(dir, 'data')
  const st = readMemoryState(dataDir)
  st.shortTerm = {
    [OWNER]: {
      text: '刚才聊了很长一段关于周末去爬山和吃火锅的计划以及各种装备准备清单细节包括冲锋衣登山杖保暖水壶路线图天气预报集合时间大家都很期待',
      at: Date.now(),
      through: Date.now(),
      chatId: `private:${OWNER}`, // 故意写老格式无 qq: 前缀，同时测规范化
      via: '',
    },
  }
  writeMemoryState(dataDir, st)
  memory.invalidateCache()

  memory.addEvent({ text: '上午去了城东图书馆借阅了一本关于分布式系统一致性协议的精装版教材并做了笔记', about: OWNER, tags: ['读书'] })
  memory.addEvent({ text: '中午在楼下新开的云南米线店尝了酸汤牛肉米线配炸酥肉觉得汤底特别鲜美可口', about: OWNER, tags: ['美食'] })
  memory.addEvent({ text: '下午在公园湖边散步拍了好多夕阳倒影和橘猫打盹的照片发在空间相册里收藏', about: OWNER, tags: ['摄影'] })
  memory.addEvent({ text: '傍晚整理完房间书架还给阳台上的多肉植物浇了水顺便听了一张老爵士黑胶唱片', about: OWNER, tags: ['日常'] })
  memory.add({ text: '测试用户最喜欢的编程语言是Rust和TypeScript', about: OWNER, importance: 0.9, source: 'tool', chatId: `private:${OWNER}` })

  const chat = { kind: 'private', chatId: `qq:private:${OWNER}`, userId: OWNER }
  const sid = 'session-budget-test'

  const t1 = await memory.recallHintAsync(chat, '聊聊我最喜欢的编程语言', '', sid, [], [], true, { includeRecent: true })
  assert.match(t1, /刚才聊到的/)
  assert.doesNotMatch(t1, /Rust和TypeScript/, '第 1 轮预算被占满，Rust 记忆未实际展示')

  // 第 2 轮：老格式 chatId='private:OWNER' 规范化后等于 qq:private:OWNER，不误判为外部渠道重发 shortHint；
  // 同时第 1 轮未展示的剩余事件和 Rust 记忆都在第 2 轮补发！
  const t2 = await memory.recallHintAsync(chat, '再说说我最喜欢的编程语言', '', sid, [], [], true, { includeRecent: true })
  assert.doesNotMatch(t2, /刚才聊到的/, '老格式同聊天 chatId 不得误判为跨渠道重发')
  assert.match(t2, /Rust和TypeScript/, '第 1 轮被预算挤掉的记忆不得提前消费，第 2 轮必须展示')

  // 第 3 轮：Rust 记忆第 2 轮已实际展示，第 3 轮滑窗跳过
  const t3 = await memory.recallHintAsync(chat, '再说说我最喜欢的编程语言', '', sid, [], [], true, { includeRecent: true })
  assert.doesNotMatch(t3, /Rust和TypeScript/, '已实际展示的记忆才进入滑窗去重')

  // 2) recallCount = 0 在 recallHintAsync 下同样生效，不召回长期记忆
  recallCount = 0
  memory.resetSessionHints(sid)
  const tZero = await memory.recallHintAsync(chat, '聊聊我最喜欢的编程语言', '', sid, [], [], true, { includeRecent: false })
  assert.doesNotMatch(tZero, /Rust和TypeScript/, 'recallCount=0 时 recallHintAsync 不应召回长期记忆')

  // 3) reassignPerson 合并 shortTerm 时保留 chatId / via / channelLatest 来源信息
  const st2 = readMemoryState(dataDir)
  const now = Date.now()
  st2.shortTerm = {
    '10000009': { text: '抖音聊的新歌', at: now, through: now, chatId: 'qq:private:10000009', via: 'douyin', channelLatest: { 'via:douyin': now } },
    [OWNER]: { text: 'QQ 聊的晚饭', at: now - 5000, through: now - 5000, chatId: `qq:private:${OWNER}`, via: '', channelLatest: { [`qq:private:${OWNER}`]: now - 5000 } },
  }
  writeMemoryState(dataDir, st2)
  memory.invalidateCache()
  memory.reassignPerson('10000009', OWNER)
  const merged = readMemoryState(dataDir).shortTerm[OWNER]
  assert.equal(merged.via, 'douyin')
  assert.equal(merged.channelLatest['via:douyin'], now)
  assert.equal(merged.channelLatest[`qq:private:${OWNER}`], now - 5000)
})
