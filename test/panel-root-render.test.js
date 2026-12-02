// AurabotPage 整树渲染回归（2026-11-16 dev 线白屏事故固化）
//
// 事故：draftBaseRef 声明在移植 dev 线时丢失，白屏——但各页组件级单测全绿，
// 因为它们只渲染页组件、从不挂载根组件 AurabotPage、不走 ready 分支。
// 本文件用「vm 跑真 client.js + 假 React 直接实调 AurabotPage()」把根组件两帧都盖住：
//   ① 首帧（!ready 骨架）：不抛异常、返回元素树；
//   ② 灌入 st/draft/boot 并把 ready 槽位置真后复渲染：整树无 ReferenceError/TypeError
//     （抓「声明/引用丢失但单测全绿」的根组件级回归）；
//   ③ 关键页签逐个切一遍（概览/语音/记忆/内容平台/管理功能），防页面级挂载回归。
//
// hook 槽位说明：假 React 的 state 数组与 hook 声明顺序一一对应，AurabotPage 的
// st=0、err=1、draft=2、tab=3、…、boot=9、bootErr=10、ready=11（persona-panel 旧用例
// 用 state[3] 断言 tab 也印证这个顺序）。用例里先做槽位哨兵校验，结构变了会明确报错。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Script } from 'node:vm'
import { webcrypto } from 'node:crypto'

const CLIENT = () => readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')

// ---- 假 React：state 跨渲染保留（驱动 ready 用），hook 序号每次渲染归零 ----
function makeReact() {
  let hook = 0
  let miscHook = 0
  const state = []
  const slots = []
  const sameDeps = (before, after) => before && after && before.length === after.length
    && before.every((value, i) => Object.is(value, after[i]))
  return {
    state,
    reset() { hook = 0; miscHook = 0 },
    unmount() {
      for (const slot of slots) slot?.cleanup?.()
      slots.length = 0
      state.length = 0
    },
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: 'fragment',
    Component: class {},
    useState(initial) {
      const i = hook++
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial
      return [state[i], (value) => { state[i] = typeof value === 'function' ? value(state[i]) : value }]
    },
    useEffect(fn, deps) {
      const i = miscHook++
      const prev = slots[i]
      if (sameDeps(prev?.deps, deps)) return
      try { prev?.cleanup?.(); slots[i] = { deps, cleanup: fn() } } catch (e) {}
    },
    useRef(v) { return slots[miscHook++] ||= { current: v === undefined ? null : v } },
    useCallback(fn, deps) {
      const i = miscHook++
      if (!sameDeps(slots[i]?.deps, deps)) slots[i] = { fn, deps }
      return slots[i].fn
    },
    useMemo: (fn) => fn(),
  }
}

// ---- 加载 client.js：stub fetch/localStorage/document/AbortController 等 ----
function loadPanel() {
  const source = CLIENT()
  const marker = '    exports.apply = apply'
  assert.ok(source.includes(marker), 'client.js 的导出锚点变了，测试要跟着改')
  const inject = '    exports.panelTest = { AurabotPage, Overview, MoreSettings, RecentLogs, TABS, pollPanel, ReplyDraftStatus, DisconnectNotice, Connect, Platforms, Wizard }\n' + marker
  const script = new Script(source.replace(marker, inject), { filename: 'client/client.js' })
  const store = new Map()
  const calls = []
  const consoleEntries = []
  const intervals = []
  const timeouts = new Map()
  let nextTimeout = 0
  let elapsed = 0
  const startedAt = Date.UTC(2026, 10, 28, 17)
  const visibilityListeners = new Set()
  const keydownListeners = new Set()
  const React = makeReact()
  const env = {
    console: { info: (...args) => consoleEntries.push(args) },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    fetch: async (url, opts = {}) => {
      calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null })
      return { json: async () => ({ ok: true }) }
    },
    window: {
      __ModuleLoader__: { load(value) { env.loader = value } },
      addEventListener(event, fn) { if (event === 'keydown') keydownListeners.add(fn) },
      removeEventListener(event, fn) { if (event === 'keydown') keydownListeners.delete(fn) },
    },
    document: {
      visibilityState: 'visible',
      addEventListener(event, fn) { if (event === 'visibilitychange') visibilityListeners.add(fn) },
      removeEventListener(event, fn) { if (event === 'visibilitychange') visibilityListeners.delete(fn) },
      createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }), body: { appendChild() {} },
    },
    AbortController,
    crypto: webcrypto,
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [startedAt + elapsed])) }
      static now() { return startedAt + elapsed }
    },
    performance: { now: () => elapsed },
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length },
    clearInterval: () => {},
    setTimeout: (fn, delay) => { timeouts.set(++nextTimeout, { fn, delay, due: elapsed + delay }); return nextTimeout },
    clearTimeout: id => timeouts.delete(id),
    requestAnimationFrame: () => 0,
    confirm: () => true,
  }
  script.runInNewContext(env)
  assert.ok(env.loader, 'client.js 没有走 ModuleLoader.load')
  const { panelTest } = env.loader.factory(() => React)
  // 展开函数组件（React 语义：children 在 props.children 里）
  const expand = (node, depth = 0) => {
    if (node == null || typeof node !== 'object' || depth > 24) return node
    if (Array.isArray(node)) return node.map((n) => expand(n, depth))
    if (typeof node.type === 'function') {
      // class 组件（DSH 的 TabBoundary 等）不展开：无法用 hooks 模拟实例化，浅保留即可
      if (/^\s*class\s/.test(String(node.type))) return node
      const kids = [].concat(node.children ?? []).filter((c) => c !== undefined)
      const merged = Object.assign({}, node.props, kids.length || !node.props.children ? { children: kids.length ? kids : node.props.children } : {})
      return expand(node.type(merged), depth + 1)
    }
    return { type: node.type, props: node.props, children: expand(node.children, depth) }
  }
  const render = (comp, props, { shallow = false } = {}) => {
    React.reset()
    calls.length = 0
    const raw = comp ? panelTest[comp](props || {}) : panelTest.AurabotPage()
    return { raw, tree: shallow ? raw : expand(raw) }
  }
  return {
    panelTest, React, state: React.state, render, expand, calls, store, intervals, env, consoleEntries,
    elapsed: () => elapsed,
    elapseWithoutTimers(ms) { elapsed += ms },
    refreshVisible() { for (const fn of visibilityListeners) fn() },
    keydown(event) { for (const fn of keydownListeners) fn({ ...event, preventDefault() {} }) },
    async advance(ms) {
      const target = elapsed + ms
      let count = 0
      for (;;) {
        const next = [...timeouts].filter(([, timer]) => timer.due <= target).sort(([, a], [, b]) => a.due - b.due)[0]
        if (!next) break
        const [id, timer] = next
        timeouts.delete(id)
        elapsed = Math.max(elapsed, timer.due)
        timer.fn()
        await new Promise(setImmediate)
        assert.ok(++count < 100, '计时器应在受控时钟范围内结束')
      }
      elapsed = target
      await new Promise(setImmediate)
    },
    tickTimeout(delay) {
      const timers = [...timeouts].filter(([, timer]) => timer.delay === delay)
      for (const [id, timer] of timers) {
        if (!timeouts.delete(id)) continue
        elapsed = Math.max(elapsed, timer.due)
        timer.fn()
      }
      return timers.length
    },
  }
}

const text = (node) => (node == null || node === false || node === true ? '' : typeof node !== 'object' ? String(node) : Array.isArray(node) ? node.map(text).join('') : text(node.children))
const findMatchingNode = (node, pred) => {
  if (node == null || typeof node !== 'object') return null
  if (Array.isArray(node)) { for (const n of node) { const hit = findMatchingNode(n, pred); if (hit) return hit } return null }
  if (pred(node)) return node
  return findMatchingNode(node.children, pred)
}

// ---- ready 分支要用的最小状态 ----
const PERSONAS = [{ id: 'dafeiyu', name: '大肥鱼', tags: [] }]
const minimalSt = {
  ok: true,
  config: {
    enabled: true, dryRun: true, debug: false, safeMode: false, setupDone: true,
    persona: { current: 'dafeiyu' }, personas: PERSONAS,
    allow: { private: [], groups: [] },
    voice: { enabled: true, engine: 'windows' }, stickers: { enabled: true }, imageGen: { enabled: false },
    memory: {}, snowluma: {}, security: {}, modules: {}, song: {}, diary: {}, speakUp: {}, group: {},
  },
  onebot: { state: 'unconfigured', login: { uin: '20000002', nickname: '大肥鱼' } },
  personas: PERSONAS,
  persona: { current: 'dafeiyu', dataOwner: 'dafeiyu' },
  modules: [
    { id: 'memory', name: '记忆', running: 'builtin', enabled: true, availability: 'ready', platforms: [] },
    { id: 'voice', name: '语音', running: 'builtin', enabled: true, availability: 'ready', platforms: [] },
    { id: 'bili', name: 'B站', running: 'builtin', enabled: true, availability: 'ready', platforms: ['qq'] },
    { id: 'douyin', name: '抖音', running: 'user', enabled: true, availability: 'ready', platforms: [] },
    { id: 'heybox', name: '小黑盒', running: null, enabled: false, availability: 'disabled', platforms: [] },
  ],
  voice: { edgeInstalled: false },
  mood: { label: '开心' },
  snowluma: { installed: false, running: false },
  bridge: { http: false }, backup: {}, browser: {}, usage: {}, approvals: { list: [] }, tasks: [],
  chats: [], channels: [],
  stats: {},
}
const minimalDraft = {
  persona: { current: 'dafeiyu' },
  voice: { enabled: true, engine: 'windows', asr: false, asrApi: {} },
  memory: {}, stickers: {}, imageGen: {}, snowluma: {}, security: {}, modules: {},
  song: {}, diary: {}, speakUp: {}, group: {}, bili: {}, douyin: {}, heybox: {}, video: {}, local: {},
}
const minimalBoot = {
  ok: true, bootId: '00000000-0000-4000-8000-000000000000', version: 'test',
  configRevision: 1, navigationRevision: 1, setupDone: true, modulesReady: true, overviewSummary: true,
  controls: { enabled: true, dryRun: true, debug: false, safeMode: false },
  connections: [{ platform: 'qq', instanceId: 'onebot', enabled: true, stage: 'unconfigured', verified: false, reason: 'gateway_unconfigured', login: null, warmupSeconds: 0 }],
  modules: minimalSt.modules,
}
const combinedBoot = { ...minimalBoot, config: minimalSt.config }
const startupPath = '/aurabot/api/panel/bootstrap?config=1'
const isStartupRequest = url => url === startupPath || url.startsWith(startupPath + '&')

test('AurabotPage 首帧（!ready 骨架）：不抛异常、返回元素树、渲染加载占位', () => {
  const p = loadPanel()
  const { tree } = p.render()
  assert.ok(tree && typeof tree === 'object' && tree.type, '首帧要返回元素树')
  assert.match(text(tree), /正在读取面板/, '骨架帧要有加载占位文案')
})

// 槽位哨兵：st=0/err=1/draft=2/tab=3/…/boot=9/bootErr=10/ready=11。
// 结构变了这里会先炸，别硬灌错槽位（那会把「白屏级」bug 变成「断言位置」噪音）。
function assertHookLayout(p) {
  const s = p.state
  assert.equal(s.length >= 13, true, `hook 槽位数量变了（现在 ${s.length} 个），测试的灌状态索引要跟着改`)
  assert.equal(typeof s[3], 'string', 'state[3] 应是 tab（字符串）；hook 顺序变了要更新本文件的槽位索引')
  assert.equal(s[9], null, 'state[9] 应是 boot（初始 null）')
  assert.equal(s[10], null, 'state[10] 应是 bootErr（初始 null）')
  assert.equal(s[11], false, 'state[11] 应是 ready（初始 false）')
}

function driveReady(p) {
  assertHookLayout(p)
  p.state[0] = minimalSt   // st
  p.state[2] = minimalDraft // draft
  p.state[9] = minimalBoot  // boot
  p.state[11] = true        // ready
}

test('AurabotPage ready 帧：整树渲染无 ReferenceError/TypeError（抓 draftBaseRef 类根组件回归）', () => {
  const p = loadPanel()
  p.render() // 首帧骨架
  driveReady(p)
  // 关键路径：ready 分支整树展开（含当前页组件），draftBaseRef 丢失时这里精确复现 ReferenceError
  const { tree } = p.render()
  assert.ok(tree && typeof tree === 'object' && tree.type, 'ready 帧要返回元素树')
  const t = text(tree)
  assert.ok(!t.includes('正在读取面板'), 'ready 帧不该还是骨架占位')
  assert.match(t, /大肥鱼/, 'ready 帧要渲染出面板主体（人格名）')
  assert.match(t, /总开关/, 'ready 帧要渲染出概览开关区')
})

test('AurabotPage 关键页签逐个渲染：概览/连接/人格/聊天/模型/语音/记忆/内容平台/管理功能不炸', () => {
  const p = loadPanel()
  p.render()
  driveReady(p)
  for (const tab of ['overview', 'connect', 'character', 'access', 'group', 'model', 'voice', 'memory', 'content', 'manage']) {
    p.state[3] = tab
    const { tree } = p.render()
    assert.ok(tree && typeof tree === 'object' && tree.type, `页签 ${tab} 渲染要返回元素树`)
    assert.ok(text(tree).length > 0, `页签 ${tab} 渲染结果为空，疑似页面级挂载回归`)
  }
})

test('断联通知页：连接状态卡片有入口，页面渲染渠道 Tab 和断联字段', () => {
  const p = loadPanel()
  assert.match(CLIENT(), /断联通知渠道/, '连接状态卡片应有打开断联通知页的按钮')
  const { tree } = p.render('DisconnectNotice', {
    draft: { ...minimalDraft, qqDisconnectNotice: { enabled: true, template: '', channels: {} } },
    setDraft: () => {},
  })
  const t = text(tree)
  assert.match(t, /断联通知/)
  assert.match(t, /Telegram Bot/)
  assert.match(t, /Webhook/)
  assert.match(t, /QQ 官方 Bot（QQ 开放平台）/)
  assert.match(t, /心跳探测/)
})

test('断联通知配置页：按渠道 Tab 只渲染当前渠道，默认首个已启用', () => {
  const p = loadPanel()
  const makeDraft = (channels) => ({ ...minimalDraft, qqDisconnectNotice: { channels } })
  let page = p.render('DisconnectNotice', {
    draft: makeDraft({ telegram: { enabled: false }, webhook: { enabled: true }, qqbot: { enabled: false } }),
    setDraft: () => {},
    saveChannel: () => {},
  })
  let t = text(page.tree)
  assert.match(t, /Webhook URL/, '默认应选中首个已启用渠道 Webhook')
  assert.doesNotMatch(t, /Bot Token/, '未选中 Telegram 时不应平铺 Telegram 字段')
  assert.doesNotMatch(t, /AppID/, '未选中 QQ 官方 Bot 时不应平铺它的字段')

  const p2 = loadPanel()
  page = p2.render('DisconnectNotice', {
    draft: makeDraft({ telegram: { enabled: false }, webhook: { enabled: false }, qqbot: { enabled: false } }),
    setDraft: () => {},
    saveChannel: () => {},
  })
  t = text(page.tree)
  assert.match(t, /Bot Token/, '没有已启用渠道时应默认选首个 Telegram')
  assert.doesNotMatch(t, /Webhook URL/, '未选中 Webhook 时不应平铺 Webhook 字段')
})

test('断联通知配置页：点 Tab 切换到目标渠道，且切换不丢草稿', () => {
  const p = loadPanel()
  const draft = { ...minimalDraft, qqDisconnectNotice: { channels: { telegram: { enabled: false, botToken: 'keep-telegram' }, webhook: { enabled: false, url: 'https://keep.example/hook' }, qqbot: { enabled: false } } } }
  const props = { draft, setDraft: () => {}, saveChannel: () => {} }
  let page = p.render('DisconnectNotice', props)
  assert.match(text(page.tree), /Bot Token/, '初始默认 Telegram')
  const tab = findMatchingNode(page.tree, (n) => n.type === 'button' && text(n) === 'Webhook')
  assert.ok(tab, '找不到 Webhook Tab')
  tab.props.onClick()
  page = p.render('DisconnectNotice', props)
  const switched = text(page.tree)
  assert.match(switched, /Webhook URL/, '切换后应显示 Webhook 字段')
  assert.match(switched, /Body 自定义配置（JSON）/, 'Webhook 应提供 JSON body 配置')
  assert.match(switched, /\$\{message\}/, 'Webhook body 预览应使用实际变量')
  assert.match(switched, /"text":"\$\{message\}"/, '默认 body 提示应与预览一致')
  assert.match(switched, /下方灰色预览即默认结构/, '提示应说明灰色预览就是默认结构')
  assert.doesNotMatch(switched, /Aurabot 可用变量/, '变量说明应移到文档，不占用面板空间')
  assert.doesNotMatch(switched, /Bot Token/, '切换后不应显示 Telegram 字段')
  assert.equal(draft.qqDisconnectNotice.channels.telegram.botToken, 'keep-telegram', '切换 Tab 不应改动草稿')
  assert.equal(draft.qqDisconnectNotice.channels.webhook.url, 'https://keep.example/hook', '切换 Tab 不应丢掉目标渠道草稿')
})

test('断联通知配置页：发送测试按钮把当前渠道交给测试回调', async () => {
  const p = loadPanel()
  const tested = []
  const page = p.render('DisconnectNotice', {
    draft: { ...minimalDraft, qqDisconnectNotice: { channels: { telegram: { enabled: true }, webhook: { enabled: false }, qqbot: { enabled: false } } } },
    setDraft: () => {},
    saveChannel: () => {},
    testChannel: async (name) => { tested.push(name); return { ok: true } },
  })
  const btn = findMatchingNode(page.tree, (n) => n.type === 'button' && text(n) === '发送测试')
  assert.ok(btn, '找不到发送测试按钮')
  await btn.props.onClick()
  assert.deepEqual(tested, ['telegram'])
})

test('断联通知 QQ Bot 页：提供绑定用户和绑定群 OpenID 按钮', () => {
  const p = loadPanel()
  const page = p.render('DisconnectNotice', {
    draft: { ...minimalDraft, qqDisconnectNotice: { channels: { qqbot: { enabled: true } } } },
    setDraft: () => {},
    saveChannel: () => {},
  })
  const t = text(page.tree)
  assert.match(t, /绑定用户 OpenID/, 'QQ Bot 页应有绑定用户 OpenID 按钮')
  assert.match(t, /绑定群 OpenID/, 'QQ Bot 页应有绑定群 OpenID 按钮')
})

test('断联通知配置页：保存按钮只保存当前渠道', async () => {
  const p = loadPanel()
  const saved = []
  const page = p.render('DisconnectNotice', {
    draft: { ...minimalDraft, qqDisconnectNotice: { channels: { telegram: { enabled: true }, webhook: { enabled: false }, qqbot: { enabled: false } } } },
    setDraft: () => {},
    saveChannel: async (name) => { saved.push(name); return true },
  })
  const btn = findMatchingNode(page.tree, (n) => n.type === 'button' && text(n) === '保存本渠道')
  assert.ok(btn, '找不到保存本渠道按钮')
  await btn.props.onClick()
  assert.deepEqual(saved, ['telegram'])
})

test('TABS 每个 id 都在 body 映射里有落点（防「映射到不存在组件」回归）', () => {
  const src = CLIENT()
  const p = loadPanel()
  const m = src.match(/const body = curTab\.ext \? ExtPage : \{[\s\S]*?\n *\}\[curTab\.id\]/)
  assert.ok(m, 'body 映射对象结构变了，测试要跟着改')
  const mapBody = m[0]
  for (const t of p.panelTest.TABS) {
    assert.match(mapBody, new RegExp(`(?:\\b${t.id}|'${t.id}'): [A-Za-z]+`), `TABS 里的 ${t.id} 在 body 映射里没有落点`)
  }
})

function findNode(node, type) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = findNode(child, type)
      if (match) return match
    }
  } else if (node && typeof node === 'object') {
    if (node.type === type) return node
    return findNode(node.children, type)
  }
}

async function panelWithPendingDetails(setupDone = true, overviewSummary = true, snowluma) {
  const p = loadPanel()
  const details = Promise.withResolvers()
  const summary = Promise.withResolvers()
  const requests = []
  p.env.fetch = async url => {
    requests.push(url)
    if (isStartupRequest(url)) {
      const snapshot = { ...minimalBoot, setupDone, overviewSummary, snowluma }
      return reply(overviewSummary ? { ...snapshot, config: { ...minimalSt.config, setupDone } } : snapshot)
    }
    if (url.endsWith('/panel/config')) return { ok: true, json: async () => ({
      ok: true, bootId: minimalBoot.bootId, configRevision: 1, config: { ...minimalSt.config, setupDone },
    }) }
    if (url.endsWith('/state')) return details.promise
    if (url.includes('/panel/overview?')) return summary.promise
    return { ok: true, json: async () => ({ ok: true }) }
  }
  p.render()
  await new Promise(setImmediate)
  assert.equal(p.state[11], true)
  assert.equal(p.state[0].partial, true)
  assert.equal(p.state[2].persona.current, 'dafeiyu')
  assert.deepEqual(requests, overviewSummary ? [startupPath] : [startupPath, '/aurabot/api/panel/config'])
  return {
    p, requests,
    finishDetails: () => details.resolve({ ok: true, json: async () => ({ ...minimalSt, config: { ...minimalSt.config, setupDone } }) }),
    finishSummary: (value = {}) => summary.resolve({ ok: true, json: async () => ({
      ok: true, bootId: minimalBoot.bootId, configRevision: 1,
      stats: { received: 19, sent: 0 }, mood: { label: '放松', value: 72 }, stickers: { count: 7 }, sessionCount: 5,
      personas: PERSONAS, ...value,
    }) }),
  }
}

test('兼容旧首屏响应：只有一次快照，概览数字随摘要显示', async t => {
  const { p, requests, finishDetails, finishSummary } = await panelWithPendingDetails()
  // 页签边界不展开类组件，用单独的 hook 槽挂载概览及其子组件。
  const overview = loadPanel()
  overview.env.fetch = (...args) => p.env.fetch(...args)
  overview.store.set('aurabot.seenVersion', 'old-version')
  t.after(() => { p.React.unmount(); overview.React.unmount(); finishDetails(); finishSummary() })
  const secondary = ['/usage', '/update/check', '/changelog']
  const readSecondary = () => requests.filter(url => secondary.includes(url.split('?')[0].replace('/aurabot/api', '')))
  const readOverview = ({ shallow = true } = {}) => {
    const view = findNode(p.render().raw, p.panelTest.Overview)
    assert.ok(view, '默认概览不会被详情等待占位替换')
    return overview.render('Overview', view.props, { shallow }).tree
  }
  const firstTree = readOverview()
  const first = text(firstTree)
  assert.match(first, /给主人发一条自测/)
  assert.match(first, /正在读取概览数据/)
  assert.match(first, /—今天收到/)
  assert.doesNotMatch(first, /0今天收到|NaN/)
  assert.ok(requests.some(url => url.includes('/panel/overview?')))
  await new Promise(setImmediate)
  assert.equal(findNode(firstTree, overview.panelTest.RecentLogs)?.props.active, false)
  assert.ok(!requests.some(url => url.includes('/logs?limit=8')), '首帧尚未就绪时不读取最近日志')
  assert.ok(!requests.some(url => url.endsWith('/state')))
  assert.deepEqual(readSecondary(), [], '首屏概览请求悬挂时，不发用量和更新请求')

  finishSummary()
  await new Promise(setImmediate)
  const hydrated = text(readOverview())
  assert.match(hydrated, /19今天收到/)
  assert.match(hydrated, /0今天发出/)
  assert.match(hydrated, /放松72 \/ 100/)
  assert.match(hydrated, /7 张/)
  assert.ok(!requests.some(url => url.endsWith('/state')))
  await overview.advance(0)
  readOverview({ shallow: false })
  await flush()
  assert.deepEqual(readSecondary().map(url => url.split('?')[0]).sort(), secondary.map(path => '/aurabot/api' + path).sort())

  p.state[3] = 'access'
  assert.match(text(p.render().tree), /详情状态/)
  assert.equal(requests.filter(url => url.endsWith('/state')).length, 1)
})

const reply = data => ({ ok: true, json: async () => data })
const flush = () => new Promise(setImmediate)
const startupStats = { received: 31, sent: 0, voice: 4, stickers: 7 }

test('合并首屏填充主统计，无需等待概览明细，明细失败后可重新读取', async t => {
  const p = loadPanel()
  const child = loadPanel()
  child.env.fetch = (...args) => p.env.fetch(...args)
  t.after(() => { p.React.unmount(); child.React.unmount() })
  const bootstrap = Promise.withResolvers()
  const details = Promise.withResolvers()
  const requests = []
  let detailReads = 0
  p.env.fetch = async url => {
    requests.push(url)
    if (isStartupRequest(url)) return bootstrap.promise
    if (url.includes('/panel/overview?')) return ++detailReads === 1 ? details.promise : reply({
      ...minimalBoot, stats: { ...startupStats, received: 34 }, sessionCount: 5,
    })
    return reply({})
  }
  const renderOverview = ({ shallow = true } = {}) => {
    const view = findNode(p.render().raw, p.panelTest.Overview)
    assert.ok(view)
    const { tree } = child.render('Overview', view.props, { shallow })
    return { view, tree, content: text(tree) }
  }
  const isSupplementalRequest = url => /\/(usage|update\/check|logs)(?:\?|$)/.test(url)

  assert.doesNotMatch(text(p.render().tree), /31今天收到|0今天发出/)
  bootstrap.resolve(reply({ ...combinedBoot, overviewStats: startupStats }))
  await flush()
  assert.equal(p.state[11], true)
  const { content, tree } = renderOverview()
  assert.match(content, /31今天收到.*0今天发出.*4语音条.*7表情包/)
  assert.match(content, /正在读取概览数据/)
  assert.equal(detailReads, 1)
  assert.equal(requests.filter(isStartupRequest).length, 1)
  assert.ok(!requests.some(url => /\/(?:panel\/config|state)$/.test(url)))
  assert.equal(findNode(tree, child.panelTest.RecentLogs)?.props.active, false)
  assert.ok(!requests.some(isSupplementalRequest), '主统计首帧没有派发辅助请求')

  await child.advance(0)
  renderOverview({ shallow: false })
  await flush()
  assert.equal(detailReads, 1, '明细未完成时不会再次请求概览')
  assert.deepEqual(requests.filter(isSupplementalRequest).map(url => url.split('?')[0]).sort(),
    ['/aurabot/api/logs', '/aurabot/api/update/check', '/aurabot/api/usage'])

  await p.advance(2999)
  assert.match(renderOverview().content, /31今天收到.*0今天发出/)
  assert.equal(detailReads, 1)

  details.resolve(reply({ ok: false, message: '概览明细暂不可用' }))
  await flush()
  const failed = renderOverview()
  assert.match(failed.content, /概览明细暂不可用/)
  assert.match(failed.content, /31今天收到.*0今天发出/)
  await failed.view.props.retryOverview()
  const recovered = renderOverview().content
  assert.match(recovered, /34今天收到/)
  assert.doesNotMatch(recovered, /概览明细暂不可用|正在读取概览数据/)
  assert.equal(detailReads, 2)
})

test('启动后的首个 pulse 让概览先读，待概览结算或等待上限到达再发送', async t => {
  for (const resolveOverview of [true, false]) {
    await t.test(resolveOverview ? '概览先完成' : '概览持续等待', async t => {
      const { p, requests, finishSummary } = await panelWithPendingDetails()
      t.after(() => { p.React.unmount(); finishSummary() })
      const countPulse = () => requests.filter(url => url.endsWith('/panel/pulse')).length
      p.render()
      assert.ok(requests.some(url => url.includes('/panel/overview?')))
      assert.equal(countPulse(), 0)
      await p.advance(200)
      if (resolveOverview) {
        finishSummary()
        await flush()
      } else {
        await p.advance(299)
        assert.equal(countPulse(), 0)
        await p.advance(1)
      }
      assert.equal(countPulse(), 1)
      p.React.unmount()
      await p.advance(15_000)
      assert.equal(countPulse(), 1, '卸载后不再派发轮询')
    })
  }
})

test('最近动态只在卡片进入视区后轮询，离开视区和卸载会取消读取', async t => {
  const p = loadPanel()
  t.after(() => p.React.unmount())
  const requests = []
  let observer
  p.env.IntersectionObserver = class {
    constructor(callback) { this.callback = callback; observer = this }
    observe(target) { this.target = target }
    disconnect() { this.disconnected = true }
    visible(isIntersecting) { this.callback([{ isIntersecting }]) }
  }
  p.env.fetch = async (url, { signal }) => {
    assert.match(url, /\/logs\?limit=8/)
    requests.push(signal)
    return new Promise(() => {})
  }
  const go = () => {}
  const target = {}
  const { raw } = p.render('RecentLogs', { go, active: false })
  raw.props.ref.current = target
  assert.equal(observer, undefined)
  p.render('RecentLogs', { go, active: true })
  assert.equal(observer.target, target)
  observer.visible(false)
  await flush()
  assert.equal(requests.length, 0)

  observer.visible(true)
  observer.visible(true)
  await flush()
  assert.equal(requests.length, 1, '同一次进入视区只启动一个轮询')
  observer.visible(false)
  assert.equal(requests[0].aborted, true)
  observer.visible(true)
  await flush()
  assert.equal(requests.length, 2)

  p.React.unmount()
  assert.equal(requests[1].aborted, true)
  assert.equal(observer.disconnected, true)
  observer.visible(true)
  await flush()
  assert.equal(requests.length, 2, '卸载后的迟到观察回调不再读取')
})

test('概览头像在版本元数据到齐前只显示占位', async t => {
  for (const at of [0, 1795933646671]) {
    await t.test(at ? '自定义头像' : '默认头像', async t => {
      const { p, finishSummary } = await panelWithPendingDetails()
      t.after(() => { p.React.unmount(); finishSummary() })
      const image = () => findNode(p.render().raw, 'img')
      assert.equal(image(), undefined, '未收到版本时不请求默认 URL')
      finishSummary({ avatar: { custom: Boolean(at), at } })
      await flush()
      assert.equal(image()?.props.src, '/aurabot/api/avatar?v=' + at)
    })
  }
})

function pendingStartup(p = loadPanel()) {
  const requests = []
  const boot = []
  const config = []
  p.env.fetch = async (url, opts = {}) => {
    const path = url.split('?')[0].replace('/aurabot/api', '')
    requests.push({ path, method: opts.method || 'GET' })
    const reads = isStartupRequest(url) ? boot : path === '/panel/config' ? config : null
    if (!reads) return reply({})
    const response = Promise.withResolvers()
    reads.push({ ...response, at: p.elapsed(), signal: opts.signal })
    return response.promise
  }
  return { p, boot, config, requests }
}

function findButton(node, label) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const button = findButton(child, label)
      if (button) return button
    }
  } else if (node && typeof node === 'object') {
    if (node.type === 'button' && text(node) === label) return node
    return findButton(node.children, label)
  }
}

test('断联渠道只提交当前渠道，回执保留期间编辑和其他密钥', async t => {
  const { p, boot } = pendingStartup()
  t.after(() => p.React.unmount())
  const notice = { enabled: false, channels: { telegram: { chatId: 'old' }, qqbot: { clientSecret: '', clientSecretSet: false } } }
  const config = { ...combinedBoot.config, qqDisconnectNotice: notice }
  p.render()
  boot[0].resolve(reply({ ...combinedBoot, config }))
  await flush()
  p.state[3] = 'connect'
  p.state[0] = { ...minimalSt, config }
  p.state[2] = { ...p.state[2], ownerName: '未保存', qqDisconnectNotice: {
    enabled: true, channels: { telegram: { chatId: 'submitted' }, qqbot: { clientSecret: 'other-draft', clientSecretSet: false } },
  } }
  const page = findNode(p.render(undefined, undefined, { shallow: true }).raw, p.panelTest.Connect)
  assert.ok(page)
  const original = p.env.fetch
  const sent = Promise.withResolvers()
  const response = Promise.withResolvers()
  p.env.fetch = (url, opts) => {
    if (!url.endsWith('/save')) return original(url, opts)
    sent.resolve(JSON.parse(opts.body))
    return response.promise
  }
  const saving = page.props.saveChannel('telegram')
  const payload = await sent.promise
  p.state[2].qqDisconnectNotice.channels.telegram = { chatId: 'edited-again' }
  response.resolve(reply({ ok: true, bootId: combinedBoot.bootId, configRevision: 2,
    committedPaths: ['/qqDisconnectNotice/channels/telegram/chatId'],
    config: { ...config, qqDisconnectNotice: { ...notice, channels: { ...notice.channels, telegram: { chatId: 'submitted' } } } },
  }))
  assert.equal(await saving, true)
  assert.deepEqual(payload, { qqDisconnectNotice: { channels: { telegram: { chatId: 'submitted' } } } })
  assert.equal(p.state[2].qqDisconnectNotice.channels.telegram.chatId, 'edited-again')
  assert.equal(p.state[2].qqDisconnectNotice.channels.qqbot.clientSecret, 'other-draft')
  assert.equal(p.state[2].qqDisconnectNotice.enabled, true)
  assert.equal(p.state[2].ownerName, '未保存')
})

test('QQ 绑定迟到结果只交给最新保存回调；取消在途轮询不保存', async t => {
  for (const cancel of [false, true]) await t.test(cancel ? '取消' : '更新', async () => {
    const p = loadPanel()
    const response = Promise.withResolvers()
    const saves = []
    let reads = 0
    let id
    p.env.fetch = (url, opts) => {
      if (url.endsWith('/start')) {
        id = JSON.parse(opts.body).id
        return Promise.resolve(reply({ ok: true, id, binding: { status: 'waiting' } }))
      }
      if (url.includes('/status?')) { reads++; return response.promise }
      return Promise.resolve(reply({ ok: true }))
    }
    const draft = { qqDisconnectNotice: { channels: { qqbot: { enabled: true, appId: 'app', openId: '', template: '' } } } }
    const render = (props) => p.render('DisconnectNotice', props).tree
    const props = { draft, setDraft: () => saves.push('whole-draft'), saveChannel: async () => saves.push('stale') }
    findButton(render(props), '绑定用户 OpenID').props.onClick()
    await p.advance(0)
    await p.advance(1000)
    assert.equal(reads, 1)
    await p.advance(2000)
    assert.equal(reads, 1, '同一个状态请求未结束时不再轮询')
    const latest = { ...props, draft: { qqDisconnectNotice: { channels: { qqbot: { ...draft.qqDisconnectNotice.channels.qqbot, template: 'still drafting' } } } },
      saveChannel: async (...args) => { saves.push(args.slice(0, 3)); return true },
    }
    const tree = render(latest)
    if (cancel) await findButton(tree, '取消绑定').props.onClick()
    response.resolve(reply({ ok: true, binding: { status: 'success', openId: 'confirmed' } }))
    await flush()
    assert.deepEqual(JSON.parse(JSON.stringify(saves)), cancel ? [] : [['qqbot', { openId: 'confirmed' }, { id, type: 'user' }]])
    p.React.unmount()
  })
})

test('QQ 绑定 start 回执未到也能用预分配 ID 取消', async t => {
  const p = loadPanel()
  t.after(() => p.React.unmount())
  const start = Promise.withResolvers()
  const requests = []
  p.env.fetch = (url, opts) => {
    requests.push({ url, body: JSON.parse(opts.body) })
    if (url.endsWith('/start')) return start.promise
    return Promise.resolve(reply({ ok: true }))
  }
  const props = { draft: { qqDisconnectNotice: { channels: { qqbot: { enabled: true, appId: 'app' } } } } }
  const render = () => p.render('DisconnectNotice', props).tree
  const pending = findButton(render(), '绑定用户 OpenID').props.onClick()
  const id = requests[0].body.id
  assert.match(id || '', /^[a-f0-9]{32}$/)
  await p.advance(0)
  const tree = render()
  const cancel = findButton(tree, '取消绑定')
  assert.ok(cancel, text(tree))
  cancel.props.onClick()
  assert.ok(requests[1].url.endsWith('/cancel'))
  assert.equal(requests[1].body.id, id)
  start.resolve(reply({ ok: true, id }))
  await pending
  await p.advance(1000)
  assert.equal(requests.length, 2)
})

test('诊断开关启用后按请求记录发起、响应头和正文完成的耗时', async () => {
  const p = loadPanel()
  p.store.set('aurabot.panel-timing', '1')
  const response = Promise.withResolvers()
  const body = Promise.withResolvers()
  const urls = []
  p.env.fetch = async url => {
    urls.push(url)
    if (isStartupRequest(url)) return response.promise
    return reply({})
  }
  p.render()
  const bootstrap = new URL(urls[0], 'http://localhost')
  const id = bootstrap.searchParams.get('trace')
  assert.match(id, /^[a-z0-9]{12,32}$/)
  assert.equal(bootstrap.searchParams.get('config'), '1')
  const requestTiming = () => p.consoleEntries.filter(([label]) => label === '[aurabot:panel-timing]')
  const timing = () => requestTiming().map(([label, record]) => [label, record.path, record.event, record.elapsedMs])
  const timingEvent = (event, elapsedMs) => ['[aurabot:panel-timing]', '/panel/bootstrap', event, elapsedMs]
  assert.deepEqual(timing(), [timingEvent('dispatch', 0)])

  await p.advance(125)
  response.resolve({
    ok: true, status: 200,
    headers: { get: name => name === 'X-Aurabot-Trace-Id' ? id : null },
    json: () => body.promise,
  })
  await flush()
  assert.deepEqual(timing(), [timingEvent('dispatch', 0), timingEvent('headers', 125)])
  assert.equal(requestTiming()[1][1].status, 200)
  assert.equal(requestTiming()[1][1].matched, true)
  assert.equal(p.state[11], false)

  await p.advance(35)
  body.resolve(combinedBoot)
  await flush()
  assert.deepEqual(timing(), [timingEvent('dispatch', 0), timingEvent('headers', 125), timingEvent('complete', 160)])
  assert.ok(requestTiming().every(([, record]) => record.traceId === id))
  assert.equal(p.state[11], true)
  p.React.unmount()
})

test('诊断区分响应头前超时和重试的正文超时', async () => {
  const { p, boot, config } = pendingStartup()
  p.store.set('aurabot.panel-timing', '1')
  p.render()
  await p.advance(3250)
  boot[1].resolve({ ok: true, status: 200, json: () => new Promise(() => {}) })
  await flush()
  await p.advance(2250)
  const timeouts = p.consoleEntries.filter(([label, entry]) => label === '[aurabot:panel-timing]' && entry.event === 'timeout')
    .map(([, entry]) => entry)
  assert.equal(timeouts.length, 2)
  assert.deepEqual(timeouts.map(({ stage, elapsedMs }) => [stage, elapsedMs]), [['response', 3000], ['body', 2000]])
  assert.notEqual(timeouts[0].traceId, timeouts[1].traceId)
  assert.equal(config.length, 0)
  p.React.unmount()
})

test('12 次快速打开共用原始超时，忽略取消的传输也能短重试恢复', async () => {
  const { p, boot, config, requests } = pendingStartup()
  p.store.set('aurabot.panel-timing', '1')
  p.render()
  for (let i = 1; i < 12; i++) {
    await p.advance(100)
    p.React.unmount()
    await p.advance(100)
    p.render()
  }
  await p.advance(799)
  assert.equal(p.elapsed(), 2999)
  assert.equal(boot.length, 1)
  assert.equal(boot[0].signal.aborted, false)
  assert.equal(config.length, 0)

  await p.advance(1)
  assert.equal(boot[0].signal.aborted, true, '挂载次数不会延后最初的 3 秒期限')
  assert.equal(p.state[11], false)
  await p.advance(249)
  assert.equal(boot.length, 1)
  await p.advance(1)
  assert.equal(boot.length, 2, '超时后的短重试只能发出一次')
  assert.equal(boot[1].at, 3250)

  boot[0].resolve(reply({ ...combinedBoot, configRevision: 99, overviewStats: { ...startupStats, received: 999 } }))
  await flush()
  assert.equal(config.length, 0, '取消后仍返回的旧请求不能继续请求配置')
  assert.equal(p.state[11], false)
  boot[1].resolve(reply({ ...combinedBoot, overviewStats: startupStats }))
  await flush()
  assert.equal(config.length, 0, '短重试拿到合并响应时不应再读配置')
  assert.equal(p.state[11], true)
  const view = findNode(p.render().raw, p.panelTest.Overview)
  assert.ok(view)
  const overview = text(p.expand(view))
  assert.match(overview, /快捷操作/)
  assert.match(overview, /31今天收到/)
  assert.doesNotMatch(overview, /999今天收到/)
  assert.ok(!requests.some(({ path }) => path === '/state'))
  const lifecycle = p.consoleEntries.filter(([label]) => label === '[aurabot:panel-startup]').map(([, entry]) => entry)
  const mounts = lifecycle.filter(({ event }) => event === 'mount' || event === 'handoff')
  assert.equal(mounts.length, 12)
  assert.equal(mounts.filter(({ event }) => event === 'handoff').length, 11)
  const cycle = mounts[0].startupCycle
  assert.ok(lifecycle.every(({ startupCycle }) => startupCycle === cycle))
  assert.deepEqual(lifecycle.filter(({ event }) => event === 'attempt').map(({ retry }) => retry), [false, true])
  assert.equal(lifecycle.find(({ event }) => event === 'hydrated')?.hasOverviewStats, true)
  const dispatches = p.consoleEntries.filter(([label, entry]) => label === '[aurabot:panel-timing]'
    && entry.path === '/panel/bootstrap' && entry.event === 'dispatch').map(([, entry]) => entry)
  assert.equal(new Set(dispatches.map(({ traceId }) => traceId)).size, 2)
  assert.ok(dispatches.every(({ startupCycle }) => startupCycle === cycle))
  p.React.unmount()
})

test('前台两次读取超时后，可见面板在 7 秒自动恢复而无需手动重试', async () => {
  const { p, boot, config, requests } = pendingStartup()
  p.store.set('aurabot.panel-timing', '1')
  p.render()
  await p.advance(3250)
  const staleBody = Promise.withResolvers()
  boot[1].resolve({ ok: true, status: 200, json: () => staleBody.promise })
  await flush()
  await p.advance(2250)
  assert.deepEqual(boot.map(({ at }) => at), [0, 3250])
  assert.ok(boot.every(({ signal }) => signal.aborted))
  assert.equal(p.state[11], false)
  const shell = p.render().tree
  assert.match(text(shell), /面板会自动恢复/)
  assert.ok(findButton(shell, '重试'), '恢复期间仍可手动重试')

  await p.advance(1499)
  assert.equal(boot.length, 2)
  await p.advance(1)
  assert.deepEqual(boot.map(({ at }) => at), [0, 3250, 7000])
  staleBody.resolve({ ...combinedBoot, overviewStats: { ...startupStats, received: 999 } })
  await flush()
  assert.equal(p.state[11], false, '超时后完成的旧正文不能完成本轮初始化')
  boot[2].resolve(reply({ ...combinedBoot, overviewStats: startupStats }))
  await flush()
  assert.equal(config.length, 0)
  assert.equal(p.state[11], true)
  const view = findNode(p.render().raw, p.panelTest.Overview)
  assert.ok(view)
  const overview = text(p.expand(view))
  assert.match(overview, /快捷操作/)
  assert.match(overview, /31今天收到/)
  assert.doesNotMatch(overview, /999今天收到/)
  assert.ok(!requests.some(({ path }) => path === '/state'))
  const lifecycle = p.consoleEntries.filter(([label]) => label === '[aurabot:panel-startup]').map(([, entry]) => entry)
  assert.equal(lifecycle.filter(({ event }) => event === 'recovery-wait').length, 1)
  assert.equal(lifecycle.filter(({ event, recovering }) => event === 'attempt' && recovering).length, 1)
  p.React.unmount()
})

test('快切接手已结束的前台周期，手动重试连点不会与自动恢复叠加', async () => {
  const { p, boot, config, requests } = pendingStartup()
  p.render()
  await p.advance(5500)
  assert.deepEqual(boot.map(({ at }) => at), [0, 3250])
  assert.ok(boot.every(({ signal }) => signal.aborted))
  assert.equal(p.state[11], false)
  assert.match(text(p.render().tree), /面板会自动恢复/)

  p.React.unmount()
  await p.advance(100)
  p.render()
  await flush()
  assert.match(text(p.render().tree), /面板会自动恢复/, '快速重开接手已经耗尽的前台预算')
  await p.advance(1399)
  assert.deepEqual(boot.map(({ at }) => at), [0, 3250])
  const retry = findButton(p.render().tree, '重试')
  assert.ok(retry && !retry.props.disabled, '等待自动恢复时保留可操作的重试入口')
  retry.props.onClick()
  retry.props.onClick()
  await p.advance(1)
  assert.deepEqual(boot.map(({ at }) => at), [0, 3250, 6999], '已提前重试，不能再在原定时间加发一条')
  assert.equal(boot[2].signal.aborted, false)
  boot[2].resolve(reply(minimalBoot))
  await flush()
  assert.equal(config.length, 1)
  config[0].resolve(reply({ ...minimalBoot, config: minimalSt.config }))
  await flush()
  assert.equal(p.state[11], true)
  assert.ok(!requests.some(({ path }) => path === '/state'))
  p.React.unmount()
})

test('自动恢复只续读超时的配置，不重复已成功的 bootstrap', async () => {
  const { p, boot, config } = pendingStartup()
  p.render()
  boot[0].resolve(reply(minimalBoot))
  await flush()
  await p.advance(7000)
  assert.deepEqual(boot.map(({ at }) => at), [0])
  assert.deepEqual(config.map(({ at }) => at), [0, 3250, 7000])
  assert.equal(config[0].signal.aborted, true)
  assert.equal(config[1].signal.aborted, true)

  config[1].resolve(reply({ ...minimalBoot, config: { ...minimalSt.config, ownerName: '迟到的配置' } }))
  await flush()
  assert.equal(p.state[11], false)
  config[2].resolve(reply({ ...minimalBoot, config: { ...minimalSt.config, ownerName: '恢复时的配置' } }))
  await flush()
  assert.equal(p.state[11], true)
  assert.equal(p.state[2].ownerName, '恢复时的配置')
  p.React.unmount()
})

test('bootstrap 已就绪时，读配置超时只重试配置且忽略旧配置', async () => {
  const { p, boot, config } = pendingStartup()
  p.render()
  boot[0].resolve(reply(minimalBoot))
  await flush()
  assert.equal(config.length, 1)

  await p.advance(3250)
  assert.equal(boot.length, 1)
  assert.deepEqual(config.map(({ at }) => at), [0, 3250])
  assert.equal(config[0].signal.aborted, true)
  config[0].resolve(reply({ ...minimalBoot, config: { ...minimalSt.config, ownerName: '迟到的配置' } }))
  await flush()
  assert.equal(p.state[11], false)

  config[1].resolve(reply({ ...minimalBoot, config: { ...minimalSt.config, ownerName: '本轮配置' } }))
  await flush()
  assert.equal(p.state[11], true)
  assert.equal(p.state[2].ownerName, '本轮配置')
  p.React.unmount()
})

test('响应体超时和随后配置读取均受同一个 5.5 秒首屏期限限制', async () => {
  const { p, boot, config } = pendingStartup()
  p.render()
  const stalledBody = Promise.withResolvers()
  boot[0].resolve({ ok: true, json: () => stalledBody.promise })
  await p.advance(3250)
  assert.equal(boot.length, 2)
  assert.equal(boot[0].signal.aborted, true, '已收到响应头也不能让未结束的 JSON 读取挂住')
  boot[1].resolve(reply(minimalBoot))
  await flush()
  assert.equal(config.length, 1)
  assert.equal(config[0].at, 3250)

  await p.advance(2249)
  assert.equal(config[0].signal.aborted, false)
  await p.advance(1)
  assert.equal(config[0].signal.aborted, true, '配置不能在 bootstrap 重试后另获 3 秒')
  assert.ok(findButton(p.render().tree, '重试'))
  stalledBody.resolve({ ...minimalBoot, configRevision: 99 })
  await flush()
  assert.equal(p.state[11], false)
  assert.equal(config.length, 1)
  p.React.unmount()
})

test('计时器尚未派发时，超过首次请求截止的响应不能继续初始化', async () => {
  const { p, boot, config } = pendingStartup()
  p.render()
  p.elapseWithoutTimers(3001)
  boot[0].resolve(reply(minimalBoot))
  await flush()
  assert.equal(config.length, 0, '迟到的成功响应不能抢在排队中的超时回调前生效')
  assert.equal(p.state[11], false)
  await p.advance(250)
  assert.equal(boot.length, 2)
  assert.equal(boot[0].signal.aborted, true)
  p.React.unmount()
})

test('切走期间不派发短重试或自动恢复，在接手窗口内重开沿用原计划', async () => {
  const { p, boot, config } = pendingStartup()
  p.render()
  await p.advance(3000)
  p.React.unmount()
  await p.advance(300)
  assert.equal(boot.length, 1, '没有读者时，不执行到点的短重试')
  p.render()
  await flush()
  assert.deepEqual(boot.map(({ at }) => at), [0, 3300], '窗口内重开接手原有重试')
  await p.advance(2000)
  assert.equal(boot[1].signal.aborted, true)
  assert.equal(config.length, 0)
  await p.advance(1600)
  p.React.unmount()
  await p.advance(150)
  assert.deepEqual(boot.map(({ at }) => at), [0, 3300], '没有读者时，不执行到点的自动恢复')
  p.render()
  await flush()
  assert.deepEqual(boot.map(({ at }) => at), [0, 3300, 7050], '重新挂载接手自动恢复，不赠送新的前台重试额度')
  p.React.unmount()
  await p.advance(30_000)
  assert.equal(boot[2].signal.aborted, true, '无人接手时取消已在途的恢复请求')
  assert.equal(boot.length, 3)
})

test('面板隐藏时暂停短重试和自动恢复，重新可见时只发起一次恢复请求', async () => {
  const { p, boot } = pendingStartup()
  p.render()
  await p.advance(3000)
  p.env.document.visibilityState = 'hidden'
  p.refreshVisible()
  await p.advance(2600)
  p.env.document.visibilityState = 'visible'
  p.refreshVisible()
  await flush()
  assert.equal(boot.length, 1)
  assert.equal(boot[0].signal.aborted, true)
  assert.equal(p.state[11], false)
  assert.match(text(p.render().tree), /面板会自动恢复/)
  p.env.document.visibilityState = 'hidden'
  p.refreshVisible()
  await p.advance(30_000)
  assert.equal(boot.length, 1)
  p.env.document.visibilityState = 'visible'
  p.refreshVisible()
  p.refreshVisible()
  await flush()
  assert.deepEqual(boot.map(({ at }) => at), [0, 35600], '重新可见时不补发隐藏期间的请求')
  p.React.unmount()
})

test('后台恢复一轮超时后至少等待 15 秒再派发下一轮', async () => {
  const { p, boot, config, requests } = pendingStartup()
  p.render()
  await p.advance(7000)
  assert.deepEqual(boot.map(({ at }) => at), [0, 3250, 7000])
  await p.advance(2999)
  assert.equal(boot[2].signal.aborted, false)
  await p.advance(1)
  assert.equal(boot[2].signal.aborted, true)
  assert.match(text(p.render().tree), /面板会自动恢复/)
  await p.advance(14_999)
  assert.equal(boot.length, 3)
  await p.advance(1)
  assert.deepEqual(boot.map(({ at }) => at), [0, 3250, 7000, 25000])
  assert.equal(config.length, 0)
  assert.ok(!requests.some(({ path }) => path === '/state'))
  p.React.unmount()
})

test('自动恢复收到权限拒绝时结束重试并取消所有后续读取', async () => {
  const { p, boot, config } = pendingStartup()
  p.render()
  await p.advance(7000)
  assert.equal(boot.length, 3)
  boot[2].resolve({ ok: false, status: 403, json: async () => ({}) })
  await flush()
  const denied = p.render().tree
  assert.match(text(denied), /权限受限/)
  assert.doesNotMatch(text(denied), /面板会自动恢复|快捷操作/)
  assert.equal(findButton(denied, '重试'), undefined)
  await p.advance(90_000)
  assert.equal(p.state[11], false)
  assert.equal(boot.length, 3)
  assert.equal(config.length, 0)
  p.React.unmount()
})

test('连续十次快速重挂载沿用同一条 bootstrap，不重设超时或接收卸载实例的后续请求', async () => {
  const p = loadPanel()
  const response = Promise.withResolvers()
  const signals = []
  let configReads = 0
  p.env.fetch = async (url, { signal }) => {
    if (isStartupRequest(url)) { signals.push(signal); return response.promise }
    if (url.endsWith('/panel/config')) {
      configReads++
      return reply({ ...minimalBoot, config: minimalSt.config })
    }
    return reply({})
  }
  for (let i = 0; i < 10; i++) {
    p.render()
    p.React.unmount()
  }
  p.render()
  assert.equal(signals.length, 1)
  assert.equal(signals[0].aborted, false)
  assert.equal(p.tickTimeout(800), 0, '重新挂载会取消空闲中止计时')
  assert.equal(configReads, 0)
  response.resolve(reply(minimalBoot))
  await flush()
  assert.equal(configReads, 1)
  assert.equal(p.state[11], true)

  p.React.unmount()
  p.render()
  assert.equal(signals.length, 2, '已完成的 bootstrap 不供后续挂载复用')
  assert.notEqual(signals[0], signals[1])
  await flush()
})

test('最后一个面板离开后取消旧 bootstrap，迟到响应不会解锁新面板', async () => {
  const p = loadPanel()
  const requests = []
  let configReads = 0
  p.env.fetch = async (url, { signal }) => {
    if (isStartupRequest(url)) {
      const fixture = Promise.withResolvers()
      requests.push({ signal, ...fixture })
      return fixture.promise
    }
    if (url.endsWith('/panel/config')) configReads++
    return reply({ ...minimalBoot, config: minimalSt.config })
  }
  p.render()
  p.React.unmount()
  assert.equal(p.tickTimeout(800), 1)
  assert.equal(requests[0].signal.aborted, true)
  p.render()
  requests[0].resolve(reply(minimalBoot))
  await flush()
  assert.equal(p.state[11], false)
  assert.equal(configReads, 0)
  assert.equal(requests[1].signal.aborted, false)
  requests[1].resolve(reply(minimalBoot))
  await flush()
  assert.equal(p.state[11], true)
  assert.equal(configReads, 1)
})

test('无面板挂载时到达的合并响应不能授权下一次打开', async () => {
  const { p, boot, config } = pendingStartup()
  p.render()
  await p.advance(200)
  p.React.unmount()
  boot[0].resolve(reply(combinedBoot))
  await flush()
  p.render()

  assert.equal(boot.length, 2, '接手窗口内重开也要取得新的合并响应')
  assert.equal(config.length, 0)
  assert.equal(p.state[11], false)
  boot[1].resolve(reply(combinedBoot))
  await flush()
  assert.equal(p.state[11], true)
  assert.equal(config.length, 0)
  p.React.unmount()
})

async function reopenWithOverviewPreview() {
  const { p, finishSummary } = await panelWithPendingDetails()
  p.render()
  finishSummary({ sessionTitles: { 'private:10001': { title: '不进入预览的会话名' } } })
  await flush()
  assert.equal(p.state[0].overviewReady, true)
  p.React.unmount()
  const bootstrap = Promise.withResolvers()
  const config = Promise.withResolvers()
  const overview = Promise.withResolvers()
  const calls = []
  p.env.fetch = async (url, options = {}) => {
    const path = url.split('?')[0].replace('/aurabot/api', '')
    calls.push({ path, signal: options.signal })
    if (isStartupRequest(url)) return bootstrap.promise
    if (path === '/panel/config') return config.promise
    if (path === '/panel/overview') return overview.promise
    return reply({})
  }
  return { p, bootstrap, config, overview, calls }
}

test('快速重开只在合并首屏核验成功后显示上次概览数字', async () => {
  const { p, bootstrap, overview, calls } = await reopenWithOverviewPreview()
  const opening = p.render().tree
  assert.match(text(opening), /正在读取面板/)
  assert.doesNotMatch(text(opening), /19今天收到/)
  assert.deepEqual(calls.map(({ path }) => path), ['/panel/bootstrap'])

  bootstrap.resolve(reply(combinedBoot))
  await flush()
  assert.equal(p.state[11], true)
  const readOverview = () => {
    const view = findNode(p.render().raw, p.panelTest.Overview)
    assert.ok(view)
    return text(p.panelTest.Overview(view.props))
  }
  const preview = readOverview()
  assert.match(preview, /显示上次概览，正在同步.*19今天收到/)
  assert.doesNotMatch(preview, /不进入预览的会话名/)
  assert.equal(calls.filter(({ path }) => path === '/panel/config').length, 0)

  overview.resolve(reply({ ...minimalBoot, stats: { received: 31 } }))
  await flush()
  assert.match(readOverview(), /31今天收到/)
  p.React.unmount()
})

test('有上次概览缓存时合并首屏超时，只重试合并请求', async () => {
  const { p } = await reopenWithOverviewPreview()
  const { boot, config } = pendingStartup(p)
  p.render()
  assert.equal(boot.length, 1)
  assert.equal(config.length, 0)
  await p.advance(3250)
  assert.equal(boot.length, 2)
  assert.equal(boot[0].signal.aborted, true)
  assert.equal(config.length, 0)
  assert.doesNotMatch(text(p.render().tree), /19今天收到/)

  boot[1].resolve(reply(combinedBoot))
  await flush()
  assert.equal(p.state[11], true)
  assert.equal(config.length, 0)
  p.React.unmount()
})

test('核验后显示的旧概览数字在摘要未返回时照常过期', async () => {
  const { p, bootstrap } = await reopenWithOverviewPreview()
  p.render()
  bootstrap.resolve(reply(combinedBoot))
  await flush()
  p.render()
  assert.equal(p.state[0].overviewPreview.stats.received, 19)
  await p.advance(15_000)
  assert.equal(p.state[0].overviewPreview, null)
  p.React.unmount()
})

const emptyForbidden = {
  ok: false,
  status: 403,
  json: async () => { throw new SyntaxError('empty') },
}

test('合并首屏权限失败不展示旧概览，也不降级读取旧配置', async () => {
  const { p, bootstrap, calls } = await reopenWithOverviewPreview()
  p.render()
  bootstrap.resolve(emptyForbidden)
  await flush()
  const denied = p.render().tree
  assert.match(text(denied), /权限受限/)
  assert.doesNotMatch(text(denied), /19今天收到|快捷操作/)
  assert.equal(findButton(denied, '重试'), undefined)
  await p.advance(7000)
  assert.deepEqual(calls.map(({ path }) => path), ['/panel/bootstrap'])
  p.React.unmount()
})

test('旧宿主依次校验 bootstrap 和配置，配置权限失败后重开重新核验', async () => {
  const { p, bootstrap, config, calls } = await reopenWithOverviewPreview()
  p.render()
  assert.deepEqual(calls.map(({ path }) => path), ['/panel/bootstrap'])
  bootstrap.resolve(reply(minimalBoot))
  await flush()
  assert.equal(p.state[11], false)
  assert.deepEqual(calls.map(({ path }) => path), ['/panel/bootstrap', '/panel/config'])
  config.resolve(emptyForbidden)
  await flush()
  assert.match(text(p.render().tree), /权限受限/)
  assert.doesNotMatch(text(p.render().tree), /19今天收到|快捷操作/)
  await p.advance(7000)
  assert.equal(calls.length, 2)

  p.React.unmount()
  const next = pendingStartup(p)
  p.render()
  assert.equal(next.boot.length, 1)
  assert.equal(next.config.length, 0)
  assert.notEqual(next.boot[0].signal, calls[0].signal)
  next.boot[0].resolve(reply(combinedBoot))
  await flush()
  assert.equal(p.state[11], true)
  assert.equal(next.config.length, 0)
  p.React.unmount()
})

test('合并首屏的较新配置版本不采用旧概览', async () => {
  const { p, bootstrap, calls } = await reopenWithOverviewPreview()
  p.render()
  bootstrap.resolve(reply({
    ...combinedBoot,
    configRevision: 2,
    config: { ...minimalSt.config, ownerName: '新配置' },
  }))
  await flush()
  assert.equal(p.state[11], true)
  assert.equal(p.state[2].ownerName, '新配置')
  assert.doesNotMatch(text(p.render().tree), /19今天收到/)
  assert.equal(calls.filter(({ path }) => path === '/panel/config').length, 0)
  p.React.unmount()
})

test('合并首屏的配置字段无效时保持未就绪，且不回退旧配置端点', async t => {
  for (const [label, config] of [
    ['空值', null],
    ['数组', []],
    ['缺少安装状态', {}],
    ['安装状态不一致', { ...minimalSt.config, setupDone: false }],
  ]) {
    await t.test(label, async () => {
      const startup = pendingStartup()
      const { p, boot } = startup
      p.render()
      boot[0].resolve(reply({ ...minimalBoot, config }))
      await flush()
      assert.equal(p.state[11], false)
      assert.ok(findButton(p.render().tree, '重试'))
      await p.advance(7000)
      assert.equal(boot.length, 1)
      assert.equal(startup.config.length, 0)
      p.React.unmount()
    })
  }
})

test('概览发现更新的配置版本时只用配置端点对齐，保留本地草稿', async t => {
  const { p, requests, finishSummary } = await panelWithPendingDetails()
  t.after(finishSummary)
  const fetch = p.env.fetch
  p.env.fetch = async (url, opts) => {
    if (url.endsWith('/panel/config')) {
      requests.push(url)
      return reply({ ok: true, bootId: minimalBoot.bootId, configRevision: 2, config: { ...minimalSt.config, ownerName: '外部配置' } })
    }
    if (url.endsWith('/panel/overview?revision=2')) {
      requests.push(url)
      return reply({ ok: true, bootId: minimalBoot.bootId, configRevision: 2, stats: { received: 25 } })
    }
    return fetch(url, opts)
  }
  p.state[2] = { ...p.state[2], ownerName: '本地草稿' }
  p.render()
  finishSummary({ configRevision: 2, stats: { received: 99 }, config: { ownerName: '摘要不负责配置' } })
  await new Promise(setImmediate)
  assert.equal(p.state[0].config.ownerName, '外部配置')
  assert.equal(p.state[2].ownerName, '本地草稿')
  assert.equal(p.state[0].overviewReady, undefined)
  assert.equal(requests.filter(url => url.endsWith('/panel/config')).length, 1)

  p.render()
  await new Promise(setImmediate)
  const view = findNode(p.render().raw, p.panelTest.Overview)
  const rendered = text(p.expand(view))
  assert.match(rendered, /25今天收到/)
  assert.doesNotMatch(rendered, /99今天收到|正在读取概览数据/)
  assert.ok(!requests.some(url => url.endsWith('/state')))
})

test('连续的概览版本错位只自动核对一次并显示重试', async t => {
  const { p, requests, finishSummary } = await panelWithPendingDetails()
  t.after(finishSummary)
  const fetch = p.env.fetch
  p.env.fetch = async (url, opts) => {
    if (url.endsWith('/panel/config')) {
      requests.push(url)
      return reply({ ok: true, bootId: minimalBoot.bootId, configRevision: 2, config: minimalSt.config })
    }
    if (url.endsWith('/panel/overview?revision=2')) {
      requests.push(url)
      return reply({ ok: true, bootId: minimalBoot.bootId, configRevision: 3 })
    }
    return fetch(url, opts)
  }
  p.render()
  finishSummary({ configRevision: 2 })
  await new Promise(setImmediate)
  p.render()
  await new Promise(setImmediate)
  const view = findNode(p.render().raw, p.panelTest.Overview)
  assert.match(text(p.expand(view)), /配置与概览的数据版本未对齐.*重试/)
  assert.equal(requests.filter(url => url.endsWith('/panel/config')).length, 1)
  assert.equal(requests.filter(url => url.includes('/panel/overview?')).length, 2)
})

test('概览刷新失败保留已有摘要，提示重试并可重新读取', async t => {
  const { p, requests, finishSummary } = await panelWithPendingDetails()
  t.after(finishSummary)
  p.render()
  finishSummary()
  await new Promise(setImmediate)
  assert.equal(p.state[0].overviewReady, true)

  const fetch = p.env.fetch
  let refreshed = 0
  p.env.fetch = async (url, opts) => {
    if (url.endsWith('/panel/pulse')) {
      requests.push(url)
      return reply({ ok: true, bootId: minimalBoot.bootId, configRevision: 2, navigationRevision: 1 })
    }
    if (url.endsWith('/panel/config')) {
      requests.push(url)
      return reply({ ok: true, bootId: minimalBoot.bootId, configRevision: 2, config: minimalSt.config })
    }
    if (url.endsWith('/panel/overview?revision=2')) {
      requests.push(url)
      return reply(++refreshed === 1
        ? { ok: false, message: '摘要暂不可用' }
        : { ok: true, bootId: minimalBoot.bootId, configRevision: 2, stats: { received: 46 } })
    }
    return fetch(url, opts)
  }
  p.refreshVisible()
  await new Promise(setImmediate)
  p.render()
  await new Promise(setImmediate)
  const stale = findNode(p.render().raw, p.panelTest.Overview)
  assert.match(text(p.panelTest.Overview(stale.props)), /概览刷新失败，仍显示上次数据。摘要暂不可用.*重试.*19今天收到/)
  await stale.props.retryOverview()
  const hydrated = findNode(p.render().raw, p.panelTest.Overview)
  const rendered = text(p.panelTest.Overview(hydrated.props))
  assert.match(rendered, /46今天收到/)
  assert.doesNotMatch(rendered, /概览刷新失败|摘要暂不可用/)
  assert.ok(!requests.some(url => url.endsWith('/state')))
})

test('概览发现宿主已重启时重新初始化并忽略旧摘要', async t => {
  const { p, requests, finishSummary } = await panelWithPendingDetails()
  t.after(finishSummary)
  const bootId = '00000000-0000-4000-8000-000000000001'
  const fetch = p.env.fetch
  p.env.fetch = async (url, opts) => {
    if (isStartupRequest(url)) {
      requests.push(url)
      return reply({ ...minimalBoot, bootId })
    }
    if (url.endsWith('/panel/config')) {
      requests.push(url)
      return reply({ ok: true, bootId, configRevision: 1, config: minimalSt.config })
    }
    return fetch(url, opts)
  }
  p.render()
  finishSummary({ bootId, configRevision: 1 })
  await new Promise(setImmediate)
  assert.equal(p.state[9].bootId, bootId)
  assert.equal(p.state[11], true)
  assert.equal(p.state[0].overviewReady, undefined)
  assert.equal(requests.filter(url => isStartupRequest(url)).length, 2)
})

test('概览触发宿主重启恢复后，已返回的旧 pulse 不会顶掉新宿主的配置版本', async () => {
  const p = loadPanel()
  const previousPulse = Promise.withResolvers()
  const overview = Promise.withResolvers()
  const nextBootstrap = Promise.withResolvers()
  const nextBoot = { ...minimalBoot, bootId: '00000000-0000-4000-8000-000000000001', configRevision: 0 }
  let oldHost = true
  let pulseStarted = false
  p.env.fetch = async (url) => {
    if (url.endsWith('/panel/pulse')) {
      pulseStarted = true
      return { ok: true, json: () => previousPulse.promise }
    }
    if (url.includes('/panel/overview?')) return { ok: true, json: () => overview.promise }
    if (isStartupRequest(url)) return oldHost ? reply(minimalBoot) : nextBootstrap.promise
    if (url.endsWith('/panel/config')) return reply(oldHost ? { ...minimalBoot, config: minimalSt.config }
      : { ...nextBoot, config: { ...minimalSt.config, ownerName: '新宿主配置' } })
    return reply({})
  }
  p.render()
  await flush()
  assert.equal(p.state[11], true)
  p.render()
  await p.advance(500)
  assert.equal(pulseStarted, true, '先让补充轮询开始读取旧宿主响应')

  // 两个已读到头部的响应一起结束读体，旧 pulse 可能绕过请求取消抵达界面。
  oldHost = false
  overview.resolve(nextBoot)
  previousPulse.resolve({ ...minimalBoot, configRevision: 99 })
  await flush()
  assert.equal(p.state[11], false)
  nextBootstrap.resolve(reply(nextBoot))
  await flush()
  assert.equal(p.state[11], true)
  assert.equal(p.state[2].ownerName, '新宿主配置')
  p.React.unmount()
})

test('宿主切换时保留脏草稿，旧保存按钮和 Ctrl 或 Cmd 加 S 都不能发出写请求', async () => {
  const { p, finishSummary } = await panelWithPendingDetails()
  const nextBootstrap = Promise.withResolvers()
  const originalFetch = p.env.fetch
  const writes = []
  p.env.fetch = async (url, opts = {}) => {
    if (opts.method === 'POST') writes.push(url)
    if (isStartupRequest(url)) return nextBootstrap.promise
    return originalFetch(url, opts)
  }
  p.state[2] = { ...p.state[2], ownerName: '未保存的名字' }
  const save = findButton(p.render().tree, '保存设置')
  assert.ok(save, '当前已完成初始化并有可保存草稿')
  finishSummary({ bootId: '00000000-0000-4000-8000-000000000001' })
  await flush()
  assert.equal(p.state[11], false)

  p.keydown({ ctrlKey: true, key: 's' })
  p.keydown({ metaKey: true, key: 's' })
  await save.props.onClick()
  await flush()
  assert.equal(writes.length, 0, '同步撤销授权，不依赖 React 已经卸下旧按钮')
  assert.equal(p.state[2].ownerName, '未保存的名字')
  assert.ok(!findButton(p.render().tree, '保存设置'))
  p.React.unmount()
})

test('旧浏览器和外置工具的页签记忆迁到更多设置', t => {
  for (const saved of ['browser', 'tools', 'overview']) {
    const p = loadPanel()
    t.after(() => p.React.unmount())
    p.store.set('aurabot.tab', saved)
    p.store.set('aurabot.navlast', JSON.stringify({ home: 'overview', system: saved === 'browser' ? 'tools' : 'browser' }))
    const expected = saved === 'overview' ? saved : 'more-settings'
    p.render()
    assert.equal(p.state[3], expected)
    assert.equal(p.store.get('aurabot.tab'), expected)
    assert.deepEqual(JSON.parse(p.store.get('aurabot.navlast')), { home: 'overview', system: 'more-settings' })
  }
})

test('更多设置按顺序显示四个入口，工作区路径和浏览器开关走面板统一保存', async t => {
  const { p, finishDetails } = await panelWithPendingDetails()
  const page = loadPanel()
  t.after(() => { p.React.unmount(); page.React.unmount() })
  p.state[3] = 'more-settings'
  assert.match(text(p.render().tree), /正在读取详情/)
  finishDetails()
  await flush()
  const getPage = () => findNode(p.render().raw, p.panelTest.MoreSettings)
  assert.ok(getPage(), '系统导航应挂载更多设置')
  assert.equal(findButton(p.render().tree, '浏览器'), undefined)
  assert.equal(findButton(p.render().tree, '外置工具'), undefined)
  const renderPage = () => page.render('MoreSettings', getPage().props).tree
  const view = renderPage()
  const content = text(view)
  let previous = -1
  for (const label of ['Aurabot 会话放在哪', '使用 DSH 侧边浏览器', '远端桌宠直连（可选）', '外置工具']) {
    const heading = findMatchingNode(view, n => n.type === 'h3' && text(n) === label)
    assert.ok(heading, label + '卡片应显示')
    const index = content.indexOf(label)
    assert.ok(index > previous, label + '卡片顺序不正确')
    previous = index
  }
  await flush()
  assert.ok(page.calls.some(call => call.url.endsWith('/tools')), '外置工具应读取检测结果')

  const workspaceDir = '/isolated/aurabot-test'
  findMatchingNode(view, n => n.type === 'input' && n.props.name === 'workspaceDir').props.onChange({ target: { value: workspaceDir } })
  const edited = p.render().tree
  const tab = findButton(edited, '更多设置')
  assert.ok(findMatchingNode(tab, n => n.props?.title === '有没保存的改动'))
  findMatchingNode(renderPage(), n => n.props?.role === 'switch').props.onClick()

  const writes = []
  const fetch = p.env.fetch
  p.env.fetch = async (url, opts) => {
    if (opts?.method !== 'POST') return fetch(url, opts)
    const body = JSON.parse(opts.body)
    writes.push({ url, body })
    return reply({ ok: true, bootId: minimalBoot.bootId, configRevision: 2,
      committedPaths: ['/workspaceDir', '/browser/useDshSidebar'], config: { ...minimalSt.config, ...body } })
  }
  await findButton(p.render().tree, '保存设置').props.onClick()
  assert.deepEqual(writes, [{ url: '/aurabot/api/save', body: { workspaceDir, browser: { useDshSidebar: true } } }])
  assert.equal(page.calls.some(call => call.method === 'POST'), false, '改路径和开关时不发起搬迁或其它写操作')
  assert.equal(findButton(p.render().tree, '保存设置'), undefined)
})

test('其它轻量页签无需读取完整状态或概览摘要', async () => {
  const { p, requests } = await panelWithPendingDetails()
  for (const tab of ['manage', 'platforms', 'group', 'model', 'logs', 'market']) {
    p.state[3] = tab
    assert.doesNotMatch(text(p.render().tree), /正在读取详情/)
  }
  assert.ok(!requests.some(url => url.endsWith('/state') || url.includes('/panel/overview?')))
})

test('同一会话的稿件状态合并读取、忽略普通会话并在卸载时取消旧请求', async () => {
  const p = loadPanel()
  const requests = []
  p.env.fetch = async (url, { signal }) => {
    const response = Promise.withResolvers()
    requests.push({ url, signal, ...response })
    return response.promise
  }
  function tail(sessionId, index, source = 'aurabot') {
    return {
      sessionId,
      turn: { turn: index, start: { seq: index * 10 }, end: { seq: index * 10 + 9 } },
      useChat: select => select({
        locations: { getTurn: () => [index] },
        nodes: new Map([[index, { data: { source: { kind: source } } }]]),
      }),
    }
  }
  const render = tails => {
    p.React.reset()
    return text(tails.map(props => p.expand(p.panelTest.ReplyDraftStatus(props))))
  }
  assert.equal(render([tail('ordinary', 1, 'user'), { ...tail('legacy', 1), useChat: undefined }]), '')
  assert.equal(p.tickTimeout(16), 0)

  const tails = Array.from({ length: 40 }, (_, index) => tail('aurabot-session', index))
  assert.equal(render(tails), '')
  assert.equal(p.tickTimeout(16), 1)
  assert.deepEqual(requests.map(({ url }) => url), ['/aurabot/api/reply-status?sessionId=aurabot-session'])
  const row = { seq: 15, state: 'edited', reason: 'edited', before: 100, after: 50 }
  requests[0].resolve(reply({ ok: true, statuses: [row] }))
  await flush()
  assert.match(render(tails), /精简稿.*100 → 50 字符/)
  assert.equal(p.tickTimeout(16), 0)

  render([...tails, tail('aurabot-session', 40)])
  assert.equal(p.tickTimeout(16), 1)
  p.React.unmount()
  assert.equal(requests[1].signal.aborted, true)
  assert.equal(render([tail('aurabot-session', 1)]), '')
  assert.equal(p.tickTimeout(16), 1)
  requests[1].resolve(reply({ ok: true, statuses: [row] }))
  await flush()
  assert.equal(render([tail('aurabot-session', 1)]), '')
  assert.equal(requests[2].signal.aborted, false)
  requests[2].resolve(reply({ ok: true, statuses: [{ ...row, state: 'original', reason: 'timeout' }] }))
  await flush()
  assert.match(render([tail('aurabot-session', 1)]), /原稿.*精简等待超时/)
  p.React.unmount()
})

test('轻量页签显示已知 SnowLuma 缓存状态，缓存失效时隐藏', async () => {
  const { p, requests } = await panelWithPendingDetails(true, true, { installed: true, running: true })
  p.state[3] = 'logs'
  assert.match(text(p.render().tree), /SnowLuma 运行中/)
  await new Promise(setImmediate)
  const fetch = p.env.fetch
  p.env.fetch = async (url, opts) => url.endsWith('/panel/pulse')
    ? reply({ ...minimalBoot, snowluma: null })
    : fetch(url, opts)
  p.refreshVisible()
  await new Promise(setImmediate)
  assert.doesNotMatch(text(p.render().tree), /SnowLuma (运行中|未安装|没启动)/)
  assert.ok(!requests.some(url => url.endsWith('/state')))
})

test('外部平台上线且旧版停用时，迟到的旧快照不能恢复 QQ 提示', async t => {
  const snow = { installed: true, running: true, compat: { status: 'outdated', message: '旧版状态' } }
  const { p } = await panelWithPendingDetails(true, true, snow)
  t.after(() => p.React.unmount())
  p.state[3] = 'logs'
  assert.match(text(p.render().tree), /SnowLuma 运行中/)
  await flush()
  const fetch = p.env.fetch
  let pulse = {
    ...minimalBoot, configRevision: 2, snowluma: null,
    legacyQq: { owned: true, enabled: false, userEnabled: false, active: false, stage: 'stopped' },
    connections: [{ platform: 'feishu', instanceId: 'feishu', enabled: true, stage: 'connected', verified: true }],
  }
  p.env.fetch = async (url, opts) => url.endsWith('/panel/pulse') ? reply(pulse) : fetch(url, opts)
  p.refreshVisible()
  await flush()
  assert.equal(p.state[0].onebot.state, 'stopped')
  pulse = { ...minimalBoot, snowluma: snow }
  p.refreshVisible()
  await flush()
  const display = text(p.render().tree)
  assert.match(display, /在线 · 试运行/)
  assert.doesNotMatch(display, /SnowLuma (运行中|未安装|没启动)|建议升级 SnowLuma|QQ 没连上/)
})

test('通讯页按根面板的版本拒绝旧实例快照，也接受新宿主较小的版本号', async t => {
  const p = loadPanel()
  t.after(() => p.React.unmount())
  const bootId = minimalBoot.bootId
  const nextBootId = '00000000-0000-4000-8000-000000000001'
  const base = { ...minimalSt, bootId, configRevision: 1 }
  const legacyQq = { owned: true, configured: true, userEnabled: true }
  const instance = { instance: 'qq', platform: 'qq', legacy: true, enabled: true, state: 'connected', name: '旧实例快照' }
  let view = { ok: true, bootId, configRevision: 1, legacyQq, instances: [instance] }
  p.env.fetch = async (url) => reply(url.endsWith('/platforms') ? view : {})
  const render = (st) => text(p.render('Platforms', { st, draft: minimalDraft, setDraft() {}, reload() {}, go() {} }).tree)
  render(base)
  await flush()
  assert.match(render(base), /旧实例快照/)

  const stopped = { ...base, configRevision: 2, legacyQq: { ...legacyQq, userEnabled: false } }
  assert.doesNotMatch(render(stopped), /旧实例快照/)
  await flush()
  assert.doesNotMatch(render(stopped), /旧实例快照/)

  view = { ...view, bootId: nextBootId, configRevision: 0, instances: [{ ...instance, name: '新宿主实例' }] }
  const restarted = { ...base, bootId: nextBootId, configRevision: 0 }
  render(restarted)
  await flush()
  assert.match(render(restarted), /新宿主实例/)
})

test('网关迁移成功但完成请求失败，重试只提交严格的网关完成请求', async t => {
  const p = loadPanel()
  t.after(() => p.React.unmount())
  p.store.set('aurabot.wiz.mode', 'qq-gateway')
  p.store.set('aurabot.wiz.v2', '1')
  p.store.set('aurabot.wiz', '5')
  const posts = []
  let ownerMode = 'legacy'
  let finishCount = 0
  let closed = 0
  p.env.fetch = async (url, opts = {}) => {
    const endpoint = url.replace('/aurabot/api', '')
    if (opts.method === 'POST') posts.push([endpoint, JSON.parse(opts.body)])
    if (endpoint === '/platforms/qq-migration') return reply({ ok: true, ownerMode, phase: 'idle' })
    if (endpoint === '/platforms/qq-migration/start') {
      ownerMode = 'gateway'
      return reply({ ok: true, platforms: { qqMigration: { ownerMode } } })
    }
    if (endpoint === '/setup/done') return reply({ ok: ++finishCount > 1 })
    if (endpoint === '/backup/state') return reply({ ok: true, list: [] })
    return reply({ ok: true })
  }
  const props = { st: { ...minimalSt, backup: { list: [] }, config: { ...minimalSt.config, setupDone: false } },
    draft: { ...minimalDraft, botQQ: '20000002', gateway: 'onebot', snowluma: { wsUrl: 'ws://127.0.0.1:3001' } },
    setDraft() {}, save: async () => true, toast() {}, reload() {}, onClose: () => closed++ }
  const render = () => p.render('Wizard', props).tree
  await findButton(render(), '完成并切换到网关托管').props.onClick()
  assert.equal(closed, 0)
  await findButton(render(), '完成设置').props.onClick()
  assert.equal(closed, 1)
  assert.deepEqual(posts.map(([path]) => path), ['/platforms/qq-migration/preflight', '/platforms/qq-migration/start', '/setup/done', '/setup/done'])
  assert.deepEqual(posts.at(-1)[1], { platformOnly: true, completion: 'qq-gateway', platform: 'qq', instance: 'qq' })
})

test('首次安装从中性骨架经合并首屏进入向导，期间不显示概览统计卡', async t => {
  const p = loadPanel()
  const bootstrap = Promise.withResolvers()
  const details = Promise.withResolvers()
  const requests = []
  const current = { ...minimalSt.config, setupDone: false }
  t.after(() => details.resolve(reply({ ...minimalSt, config: current })))
  p.env.fetch = async (url) => {
    requests.push(url)
    if (isStartupRequest(url)) return bootstrap.promise
    if (url.endsWith('/state')) return details.promise
    return reply({})
  }
  const opening = text(p.render().tree)
  assert.match(opening, /正在读取面板/)
  assert.doesNotMatch(opening, /今天收到|今天发出/)
  assert.deepEqual(requests, [startupPath])

  bootstrap.resolve(reply({ ...minimalBoot, setupDone: false, config: current }))
  await flush()
  const tree = text(p.render().tree)
  assert.match(tree, /设置向导.*正在读取向导所需状态/)
  assert.doesNotMatch(tree, /关闭向导|今天收到|今天发出/)
  assert.ok(!requests.some(url => url.endsWith('/panel/config')))
  assert.equal(requests.filter(url => url.endsWith('/state')).length, 1)
})

test('旧宿主没有概览摘要时，继续在后台读取 /state', async t => {
  const { p, requests, finishDetails } = await panelWithPendingDetails(true, false)
  t.after(finishDetails)
  assert.ok(findNode(p.render().raw, p.panelTest.Overview))
  assert.equal(requests.filter(url => url.endsWith('/state')).length, 1)
  assert.ok(!requests.some(url => url.includes('/panel/overview?')))
})

test('子页轮询在同步异常后继续，避免并发并取消卸载时的请求', async () => {
  const p = loadPanel()
  let calls = 0
  let signal
  let finish
  const stop = p.panelTest.pollPanel(current => {
    if (++calls === 1) throw new Error('同步失败')
    signal = current
    return new Promise(resolve => { finish = resolve })
  }, 5000)
  try {
    const [{ fn: tick }] = p.intervals
    await new Promise(setImmediate)
    assert.equal(calls, 1)
    tick()
    tick()
    await new Promise(setImmediate)
    assert.equal(calls, 2)
    tick()
    await new Promise(setImmediate)
    assert.equal(calls, 2, '上一个请求未返回时不能启动下一个')
    stop()
    assert.equal(signal.aborted, true)
    finish()
    await new Promise(setImmediate)
    tick()
    await new Promise(setImmediate)
    assert.equal(calls, 2, '卸载后不能继续轮询')
  } finally {
    stop()
    finish?.()
  }
})
