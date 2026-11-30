// 人物记忆面板：复用已有画像、事实、群印象和梗概，写入后要立即反映到记忆库。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Script } from 'node:vm'
import { normalize } from '../src/core/config.js'
import { createMemoryStore } from '../src/features/memory.js'
import { makeTestIdentity } from './helpers/identity.js'
import { readMemoryState } from './helpers/memory-state.js'
import { createFakeDsh } from './helpers/fake-dsh.js'
import { createConversationArchive } from '../src/chat/conversation-context.js'
import memoryModule from '../src/modules/memory/index.js'

const OWNER = '10000001'
const ALICE = '30000001'
const BOB = '30000002'
const CHARLIE = '30000003'
const log = { info() {}, warn() {}, debug() {} }

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-persona-panel-'))
  const previous = process.env.AURABOT_DATA_DIR
  process.env.AURABOT_DATA_DIR = dir
  const now = Date.now()
  const file = join(dir, 'memories.json')
  const initial = {
    rev: 7,
    items: [
      { id: 'owner', text: '主人喜欢喝茶', about: OWNER, aboutName: '主人', speaker: OWNER, status: 'fact', tier: 0, at: now - 1000, saidAt: now - 1000 },
      { id: 'alice-fact', text: '阿明喜欢画画', about: ALICE, aboutName: '阿明', speaker: ALICE, status: 'fact', tier: 2, at: now - 300, saidAt: now - 500 },
      { id: 'alice-hearsay', text: '听说阿明喜欢爬山', about: ALICE, speaker: BOB, status: 'hearsay', tier: 1, at: now - 400, saidAt: now - 400 },
      { id: 'alice-old', text: '阿明也许喜欢看球', about: ALICE, status: 'guess', tier: 3, invalidAt: now - 200, at: now - 600 },
      { id: 'bob', text: '阿杰喜欢种花', about: BOB, aboutName: '阿杰', speaker: BOB, at: now - 900 },
      { id: 'unrelated', text: '群里聊了天气', about: '', scope: 'group', chatId: 'group:777', at: now - 100 },
    ],
    profiles: {
      [OWNER]: { text: '主人的小档案', name: '主人', at: now - 100 },
      [ALICE]: { text: '旧档案', name: '明明', alias: '阿明', style: '话很短', persona: '安静', handle: '慢慢聊', at: now - 50, extra: '保留' },
    },
    dirtyProfiles: { [ALICE]: true },
    chats: {
      'group:777': { vibe: '热闹', topics: '画画', impression: '很友好', updatedAt: now - 300, extra: '保留' },
      'group:888': { vibe: '安静', topics: '', impression: '', updatedAt: now - 100 },
      [`private:${ALICE}`]: { vibe: '旧格式私聊', updatedAt: now },
    },
    gists: [
      { id: 'alice-gist', kind: 'gist', chatId: 'group:777', about: ALICE, level: 1, text: '我记得阿明喜欢画画', at: now - 100, saidAt: now - 500 },
      { id: 'owner-impression', kind: 'gist', chatId: `private:${OWNER}`, about: OWNER, level: 2, text: '主人关心我', at: now - 300, saidAt: now - 400 },
      { id: 'group-gist', kind: 'gist', chatId: 'group:777', about: '', scope: 'group', level: 1, text: '寒潮围巾话题热闹', at: now - 500, saidAt: now - 200 },
      { id: 'charlie-gist', kind: 'gist', chatId: `private:${CHARLIE}`, about: CHARLIE, level: 1, text: '我和朋友聊过旅行', at: now - 700, saidAt: now - 600 },
      { id: 'other-kind', kind: 'other', text: '不属于梗概', at: now },
    ],
  }
  writeFileSync(file, JSON.stringify(initial))
  const hub = {
    groupNames: new Map([['777', '绘画群']]),
    chatLogDays: () => ['today'],
    chatLogOf: () => [
      { uid: OWNER, who: '主人', t: now - 2000 },
      { uid: ALICE, who: '阿明', t: now - 100 },
      { uid: ALICE, who: '阿明', t: now - 20, forgottenAt: now - 10 },
      { uid: ALICE, who: 'bot', t: now - 10 },
    ],
  }
  const cfg = normalize({ ownerQQ: OWNER, allow: { private: [ALICE, BOB, '424242'] }, memory: { dailyConsolidate: false } })
  const identity = makeTestIdentity(OWNER, 'qq', { legacyIds: [OWNER, ALICE, BOB, CHARLIE, '424242'] })
  const make = (dsh) => createMemoryStore({ getConfig: () => cfg, hub, log, identity, dsh })
  const state = () => readMemoryState(dir)
  t.after(() => {
    if (previous === undefined) delete process.env.AURABOT_DATA_DIR
    else process.env.AURABOT_DATA_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  })
  return { cfg, hub, identity, make, state, now }
}

test('人物墙包含画像、事实及个人梗概，主人优先，详情按 QQ 精确关联', (t) => {
  const s = setup(t)
  const mem = s.make()
  const people = mem.personaOverview()
  assert.deepEqual(people.map((p) => p.qq), [OWNER, ALICE, BOB, CHARLIE])
  assert.equal(people[0].isOwner, true)
  const alice = people.find((p) => p.qq === ALICE)
  assert.equal(alice.notes, 3, '包括过时的事实')
  assert.equal(alice.lastActive, s.now - 100, '忘记的记录和机器人的话不能算发言')
  assert.equal(alice.style, '话很短')
  assert.equal(people.find((p) => p.qq === BOB).name, '阿杰', '没有画像时用事实里的名字')
  assert.equal(people.find((p) => p.qq === BOB).lastActive, s.now - 400, '关于别人的事实也能记录发言人的活跃时间')
  assert.equal(people.find((p) => p.qq === CHARLIE).notes, 0, '只有梗概的人也会出现')
  assert.deepEqual(mem.personaPerson(CHARLIE).gists.map((g) => g.id), ['charlie-gist'])
  const detail = mem.personaPerson(ALICE)
  assert.equal(detail.person.qq, ALICE)
  assert.deepEqual(new Set(detail.notes.map((m) => m.id)), new Set(['alice-fact', 'alice-hearsay', 'alice-old']))
  assert.deepEqual(detail.gists.map((g) => g.id), ['alice-gist'], '群聊整体的梗概不会冒充个人梗概')
  assert.equal(mem.personaPerson(''), null)
  assert.equal(mem.personaPerson('99999999'), null)
})

test('保存人物印象只修改允许的字段，保留元数据并递增版本', (t) => {
  const s = setup(t)
  const mem = s.make()
  const longStyle = '健谈'.repeat(120)
  assert.equal(mem.savePersonaPerson(ALICE, { alias: ' 小明 ', style: longStyle, persona: '开朗', handle: '直接说', text: '' }).ok, true)
  const state = s.state()
  assert.equal(state.rev, 8)
  assert.equal(state.profiles[ALICE].alias, '小明')
  assert.equal(state.profiles[ALICE].text, '')
  assert.equal(state.profiles[ALICE].style, longStyle, '手工保存不能截断长画像')
  assert.equal(state.profiles[ALICE].persona, '开朗')
  assert.equal(state.profiles[ALICE].handle, '直接说')
  assert.equal(state.profiles[ALICE].name, '明明')
  assert.equal(state.profiles[ALICE].extra, '保留')
  assert.equal(state.dirtyProfiles[ALICE], undefined)
  assert.equal(s.make().personaPerson(ALICE).person.alias, '小明', '重建 store 后仍然可读')
  assert.match(mem.contextFor({ kind: 'private', userId: ALICE }), /称呼：小明/, '保存的画像会进入聊天上下文')
  assert.equal(mem.savePersonaPerson('__proto__', { text: '错误' }).ok, false)
  assert.equal(mem.savePersonaPerson(ALICE, { name: '不允许修改' }).ok, false)
  assert.equal(s.state().rev, 8)
  assert.equal(mem.savePersonaPerson(BOB, { text: '新档案' }).ok, true, '只有事实的人也可以新建画像')
  assert.equal(s.state().rev, 9)
})

test('群印象按更新时间排列，支持部分修改、清空和重启后读取', (t) => {
  const s = setup(t)
  const mem = s.make()
  const chats = mem.chats()
  assert.deepEqual(chats.map((c) => c.chatId), ['group:888', 'group:777'])
  assert.equal(chats[1].name, '绘画群')
  assert.equal(mem.saveChat('group:777', { vibe: '轻松', topics: '音乐' }).ok, true)
  let state = s.state()
  assert.equal(state.rev, 8)
  assert.equal(state.chats['group:777'].vibe, '轻松')
  assert.equal(state.chats['group:777'].impression, '很友好')
  assert.equal(state.chats['group:777'].extra, '保留')
  assert.equal(s.make().chats().find((c) => c.chatId === 'group:777').topics, '音乐')
  const group = { kind: 'group', groupId: '777', chatId: 'group:777' }
  assert.match(mem.contextFor(group), /轻松；音乐；很友好/)
  assert.equal(mem.saveChat('group:777', { vibe: '', topics: '', impression: '' }).ok, true)
  assert.doesNotMatch(mem.contextFor(group), /这个群的印象/)
  state = s.state()
  assert.equal(state.rev, 9)
  assert.equal(state.chats['group:777'].vibe, '')
  assert.equal(state.chats['group:777'].topics, '')
  assert.equal(state.chats['group:777'].impression, '')
  assert.equal(state.chats['group:777'].extra, '保留')
  assert.equal(mem.saveChat('group:777', { vibe: '又热闹了' }).ok, true, '清空后仍能编辑')
  assert.equal(mem.saveChat(`private:${ALICE}`, { vibe: '不允许' }).ok, false)
  assert.equal(mem.saveChat('group:888', { unexpected: '不允许' }).ok, false)
  assert.equal(s.state().rev, 10)
})

test('梗概按发生时间排序，可按聊天、层级和人物筛选；删除会刷新检索索引', (t) => {
  const s = setup(t)
  const mem = s.make()
  assert.deepEqual(mem.gists().map((g) => g.id), ['group-gist', 'owner-impression', 'alice-gist', 'charlie-gist'])
  assert.deepEqual(mem.gists({ chatId: 'group:777', level: '1' }).map((g) => g.id), ['group-gist', 'alice-gist'])
  assert.deepEqual(mem.gists({ about: OWNER, level: 2 }).map((g) => g.id), ['owner-impression'])
  const recall = () => mem.recall('寒潮围巾', { where: 'group:777', groupChatId: 'group:777', shown: false })
  assert.ok(recall().some((hit) => hit.it.id === 'group-gist'))
  assert.equal(mem.deleteGist('group-gist').ok, true)
  assert.equal(s.state().rev, 8)
  assert.ok(!recall().some((hit) => hit.it.id === 'group-gist'), '已删除的梗概不能继续被想起')
  assert.ok(!s.make().gists().some((g) => g.id === 'group-gist'))
  assert.equal(mem.deleteGist('group-gist').ok, false)
  assert.equal(mem.deleteGist('other-kind').ok, false)
  assert.equal(s.state().rev, 8)
})

test('人物和记忆面板路由接到同一份 store', async (t) => {
  const s = setup(t)
  const routes = new Map()
  const api = {
    config: () => s.cfg,
    core: { hub: s.hub, identity: s.identity, routeOwner: s.identity.routeOwner, http: { query: (req) => req.query || {}, body: async (req) => req.body || {} } },
    log, context() {}, on() {}, every() {}, tool() {}, route: (path, handler) => routes.set(path, handler),
  }
  memoryModule.setup(api)
  const call = (path, data = {}) => {
    assert.ok(routes.has(path), `缺少路由 ${path}`)
    return routes.get(path)(data)
  }
  assert.equal((await call('/persona/overview')).list[0].qq, OWNER)
  assert.equal((await call('/persona/person', { query: { qq: ALICE } })).notes.length, 3)
  assert.equal((await call('/persona/person', { query: { qq: '999' } })).ok, false)
  assert.equal((await call('/persona/person/save', { body: { qq: ALICE, alias: '小明' } })).ok, true)
  assert.equal((await call('/profiles')).list.find((p) => p.qq === ALICE).alias, '小明')
  assert.equal((await call('/memory/chats')).list.length, 2)
  assert.equal((await call('/memory/chats/save', { body: { chatId: 'group:777', vibe: '欢快' } })).ok, true)
  assert.equal((await call('/memory/gists', { query: { chatId: 'group:777', level: '1' } })).list.length, 2)
  assert.equal((await call('/memory/gists/delete', { body: { id: 'alice-gist' } })).ok, true)
  assert.deepEqual((await call('/persona/person', { query: { qq: ALICE } })).gists, [])
  assert.equal((await call('/memory/update', { body: { id: 'alice-fact', text: '阿明现在喜欢雕塑' } })).ok, true)
  assert.equal((await call('/persona/person', { query: { qq: ALICE } })).notes.find((m) => m.id === 'alice-fact').text, '阿明现在喜欢雕塑')
  assert.equal((await call('/memory/delete', { body: { id: 'alice-fact' } })).ok, true)
  assert.equal((await call('/persona/person', { query: { qq: ALICE } })).notes.length, 2)
})

test('面板注册人物记忆及四个子页，旧人格页仍可访问', () => {
  const source = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
  const marker = '    exports.apply = apply'
  assert.ok(source.includes(marker))
  const instrumented = source.replace(marker, '    exports.panelTest = { TABS, TAB_MODS, NAV_GROUPS, AurabotPage, PersonaMemory, PersonaFact, GistLine }\n' + marker)
  const script = new Script(instrumented, { filename: 'client/client.js' })
  const storage = new Map()
  const localStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)) }
  let loader
  script.runInNewContext({ localStorage, window: { __ModuleLoader__: { load: (value) => { loader = value } } } })
  let hook = 0
  const state = []
  const React = {
    Component: class {}, Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (initial) => {
      const i = hook++
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial
      return [state[i], (value) => { state[i] = typeof value === 'function' ? value(state[i]) : value }]
    },
    useEffect() {}, useRef: () => ({ current: null }), useCallback: (fn) => fn, useMemo: (fn) => fn(),
  }
  const { panelTest: panel } = loader.factory(() => React)
  const tabs = Array.from(panel.TABS)
  // 【阶段三改版】persona 独立页签已并入「记忆」页（MemoryTab 双视图）：TABS 里不再有 persona
  assert.equal(tabs.filter((tab) => tab.id === 'persona').length, 0)
  assert.equal(tabs.find((tab) => tab.id === 'memory').label, '记忆')
  // 心情与记忆仍是两页：心情(mood) → 记忆(memory)
  assert.equal(tabs.findIndex((tab) => tab.id === 'memory'), tabs.findIndex((tab) => tab.id === 'mood') + 1)
  assert.equal(tabs.find((tab) => tab.id === 'character').label, '人格')
  // 旧 TAB_MODS.persona=['memory'] 删除；persona 模块并进 TAB_MODS.memory
  assert.ok(!panel.TAB_MODS.persona, 'TAB_MODS 不能再有 persona 键')
  assert.ok(Array.from(panel.TAB_MODS.memory).includes('persona'), 'persona 模块归到 memory 页')
  assert.ok(Array.from(panel.TAB_MODS.memory).includes('memory'))
  const self = panel.NAV_GROUPS.find((group) => group.id === 'self')
  assert.ok(!self.tabs.includes('persona'), 'self 组里不能再有 persona')
  assert.match(source, /character: Persona/)
  // 人物画像不再直挂页签：persona: PersonaMemory 映射删除，改由 MemoryTab 在「人物」视图内部挂载
  assert.ok(!/persona: PersonaMemory/.test(source))
  assert.match(source, /memory: MemoryTab/)
  assert.ok(!source.slice(source.indexOf('function Mood('), source.indexOf('const PERSON_FIELDS')).includes('ProfilesCard'))

  const render = () => { hook = 0; return panel.PersonaMemory({ toast() {} }) }
  let tree = render()
  const seg = tree.children[0].children[0]
  assert.deepEqual(Array.from(seg.props.options, (o) => o.label), ['人物墙', '关系星图', '群印象', '时间轴'])
  assert.equal(tree.children[1].type.name, 'MemoryPlatforms')
  assert.equal(tree.children[2].type.name, 'PersonaWall')
  seg.props.onChange('graph')
  assert.equal(render().children[2].type.name, 'PersonaGraph')
  seg.props.onChange('chats')
  assert.equal(render().children[2].type.name, 'PersonaChats')
  seg.props.onChange('timeline')
  assert.equal(render().children[2].type.name, 'PersonaTimeline')

  const text = (node) => (node == null || node === false ? '' : typeof node !== 'object' ? String(node) : Array.isArray(node) ? node.map(text).join('') : text(node.children))
  state.length = 0; hook = 0
  const fact = panel.PersonaFact({ m: { id: '1', text: '一条事实', tier: 1, status: 'hearsay' }, toast() {}, onChanged() {} })
  assert.match(text(fact), /一条事实/)
  assert.match(text(fact), /琐碎/)
  assert.match(text(fact), /听说/)
  const line = panel.GistLine({ list: [{ id: '2', text: '主人爱我', level: 2, chatId: 'private:123', at: 1 }], toast() {}, onChanged() {}, showFrom: true })
  assert.match(text(line), /主人爱我/)
  assert.match(text(line), /私聊 123/)

  // 迁移历史语义（persona-tab-v2 哨兵，阶段三前）：
  // 无 v2 哨兵的更老数据（tab=persona 指旧「人格」页）→ 按历史规则迁到 character
  storage.set('aurabot.tab', 'persona')
  storage.set('aurabot.navlast', JSON.stringify({ self: 'persona' }))
  storage.delete('aurabot.persona-tab-v2')
  storage.delete('aurabot.memory-tab-v1')
  state.length = 0; hook = 0
  panel.AurabotPage()
  assert.equal(state[3], 'character', '无 v2 哨兵的老数据：旧人格页仍按历史规则迁移到 character')
  assert.equal(JSON.parse(storage.get('aurabot.navlast')).self, 'character')
  // 新语义（memory-tab-v1 哨兵，阶段三）：persona 页签迁到 memory + 「人物」子视图
  storage.set('aurabot.tab', 'persona')
  storage.set('aurabot.navlast', JSON.stringify({ self: 'persona' }))
  storage.set('aurabot.persona-tab-v2', '1') // 已是阶段二后用户：v2 块跳过，memory 块接管
  storage.delete('aurabot.memory-tab-v1')
  state.length = 0; hook = 0
  panel.AurabotPage()
  assert.equal(state[3], 'memory', '有 v2 哨兵：persona 页签迁到 memory')
  assert.equal(storage.get('aurabot.memory-view'), 'person', '迁移要顺带选中「人物」子视图')
  assert.equal(JSON.parse(storage.get('aurabot.navlast')).self, 'memory')
  assert.equal(storage.get('aurabot.memory-tab-v1'), '1')
  // 哨兵只生效一次：两哨兵都在时不再动用户的 tab
  storage.set('aurabot.tab', 'persona')
  state.length = 0; hook = 0
  panel.AurabotPage()
  assert.equal(storage.get('aurabot.tab'), 'persona', '哨兵生效后不再迁移')
  assert.equal(storage.get('aurabot.memory-view'), 'person', '哨兵生效后不覆盖子视图选择')
})

test('相处经验归到人物和群下面；只有经验的人和群也列得出来', (t) => {
  const s = setup(t)
  const mem = s.make()
  mem.setInsights('qq:424242', ['别太正经'])
  mem.setStyle('qq:424242', ['爱用叠字'])
  mem.setInsights('group:555', ['这群爱玩梗'])
  assert.ok(mem.personaOverview().some((p) => p.qq === '424242'))
  const detail = mem.personaPerson('424242')
  assert.deepEqual(detail.insights.map((x) => x.text), ['别太正经'])
  assert.deepEqual(detail.styles, ['爱用叠字'])
  const group = mem.chats().find((c) => c.chatId === 'group:555')
  assert.deepEqual(group.insights.map((x) => x.text), ['这群爱玩梗'])
})

test('私聊里有相处经验时画像同名字段不重复；群里的个人画像照带', (t) => {
  const s = setup(t)
  const mem = s.make()
  mem.savePersonaPerson('424242', { text: '老朋友', style: '话少', handle: '慢慢聊', persona: '安静' })
  const chat = { kind: 'private', userId: '424242', chatId: 'private:424242' }
  assert.match(mem.contextFor(chat, 's'), /说话方式：话少/)
  mem.setInsights('qq:424242', ['别太正经'])
  mem.setStyle('qq:424242', ['爱用叠字'])
  const text = mem.contextFor(chat, 's')
  assert.doesNotMatch(text, /怎么相处：|话少/)
  assert.match(text, /别太正经/)
  assert.match(text, /爱用叠字/)
  assert.match(text, /性格：安静/)
})

test('说忘掉时相处经验和说话习惯里的也一起忘', (t) => {
  const s = setup(t)
  const mem = s.make()
  mem.setInsights('qq:424242', ['别提奶茶店', '别太正经'])
  mem.setStyle('qq:424242', ['爱说奶茶店的梗', '爱用叠字'])
  const r = mem.handleCommand({ kind: 'private', userId: '424242', chatId: 'private:424242' }, '忘掉奶茶店')
  assert.equal(r.ok, true)
  assert.deepEqual(mem.personaPerson('424242').insights.map((x) => x.text), ['别太正经'])
  assert.deepEqual(mem.personaPerson('424242').styles, ['爱用叠字'])
})

test('人物关系：只认本人或主人说的，别人传的和规则都不记', async () => {
  const { normalizeRelation } = await import('../src/features/memory.js')
  const names = new Map([['111', '小明'], ['222', '路人'], ['999', '主人']])
  const base = { chatId: 'group:1', names, owner: '999' }
  assert.equal(normalizeRelation({ subj: '小明', pred: '的女朋友是', obj: '阿花', speaker: '111' }, base).subj, '小明')
  assert.deepEqual([normalizeRelation({ subj: '主人', pred: '是', obj: '小明', speaker: '111' }, base).subj, normalizeRelation({ subj: '主人', pred: '是', obj: '小明', speaker: '111' }, base).obj], ['小明', '主人'], '说话人被写成宾语时要翻回主语')
  assert.equal(normalizeRelation({ subj: '小明', pred: '的女朋友是', obj: '阿花', speaker: '222' }, base), null)
  assert.ok(normalizeRelation({ subj: '小明', pred: '的女朋友是', obj: '阿花', speaker: '999' }, base))
  assert.equal(normalizeRelation({ subj: '小明', pred: '的女朋友是', obj: '阿花', speaker: '333' }, base), null, '不在这批发言人里')
  assert.equal(normalizeRelation({ subj: '小明', pred: '', obj: '阿花', speaker: '111' }, base), null)
})

const relation = (over) => ({ id: 'r' + Math.random(), subj: '小明', subjQq: '424242', pred: '的女朋友是', obj: '阿花', objQq: '', chatId: 'group:777', speaker: '424242', at: 1, ...over })

test('人物关系：同一对人只留最新的，别的聊天看不到，主人私聊都看得到', (t) => {
  const s = setup(t)
  const mem = s.make()
  mem.saveRelation(relation())
  mem.saveRelation(relation({ pred: '的前女友是' }))
  assert.deepEqual(mem.personaPerson('424242')?.relations?.map((r) => r.text) ?? [], ['小明 的前女友是 阿花'])
  const owner = { kind: 'private', userId: OWNER, chatId: `private:${OWNER}` }
  const here = { kind: 'group', groupId: '777', chatId: 'group:777' }
  const there = { kind: 'group', groupId: '888', chatId: 'group:888' }
  assert.match(mem.lookupPerson(owner, '424242').message, /前女友/)
  assert.match(mem.lookupPerson(here, '424242', ['424242']).message, /前女友/)
  assert.doesNotMatch(mem.lookupPerson(there, '424242', ['424242']).message, /前女友/)
  const id = mem.personaPerson('424242').relations[0].id
  assert.equal(mem.deleteRelation(id).ok, true)
  assert.equal(mem.deleteRelation(id).ok, false)
})

test('查人物：别人查不到主人，也看不到不在场的人的小档案', (t) => {
  const s = setup(t)
  const mem = s.make()
  mem.savePersonaPerson('424242', { text: '私聊里说过的心事', persona: '安静' })
  const owner = { kind: 'private', userId: OWNER, chatId: `private:${OWNER}` }
  const group = { kind: 'group', groupId: '777', chatId: 'group:777' }
  assert.match(mem.lookupPerson(owner, '424242').message, /心事/)
  assert.match(mem.lookupPerson(group, '424242', ['424242']).message, /心事/, '本人在说话就能看自己的')
  assert.match(mem.lookupPerson(group, '424242', ['1']).message, /没什么印象/, '这个群里没见过的人查不到')
  assert.match(mem.lookupPerson(group, OWNER, ['1']).message, /没什么印象/)
  assert.equal(mem.lookupPerson(group, '', ['1']).ok, false)
})

test('查群印象：群里只看当前群，别人私聊看不了，主人能查任意群', (t) => {
  const s = setup(t)
  const mem = s.make()
  const owner = { kind: 'private', userId: OWNER, chatId: `private:${OWNER}` }
  assert.match(mem.lookupChat({ kind: 'group', groupId: '777', chatId: 'group:777' }, '888').message, /热闹/)
  assert.equal(mem.lookupChat({ kind: 'private', userId: '5', chatId: 'private:5' }).ok, false)
  assert.match(mem.lookupChat(owner, '777').message, /热闹/)
  assert.match(mem.lookupChat(owner).message, /777/)
})

test('人物关系进常驻上下文，说忘掉时一起忘', (t) => {
  const s = setup(t)
  const mem = s.make()
  mem.saveRelation(relation({ chatId: 'private:424242', obj: '奶茶店老板' }))
  const chat = { kind: 'private', userId: '424242', chatId: 'private:424242' }
  assert.match(mem.contextFor(chat, 's'), /人物关系.*奶茶店老板/)
  mem.handleCommand(chat, '忘掉奶茶店')
  assert.doesNotMatch(mem.contextFor(chat, 's'), /奶茶店老板/)
})

test('面板一键清理按 QQ 隔离，旧流水不再读入，下一条私聊走新会话', async (t) => {
  const s = setup(t)
  const dir = process.env.AURABOT_DATA_DIR
  const chatId = `private:${ALICE}`
  const oldSession = 'old-alice-session'
  const debugSession = 'old-alice-debug-session'
  writeFileSync(join(dir, 'sessions.json'), JSON.stringify({ chats: { [chatId]: { sessionId: oldSession, sessions: { live: oldSession, debug: debugSession } } } }))
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ enabled: true, dryRun: true, setupDone: true,
    ownerQQ: OWNER, botQQ: '20000002', allow: { private: [ALICE, BOB] }, workspaceDir: join(dir, 'workspace'),
    snowluma: { autoStart: false, autoAttach: false }, chat: { seedHistory: true }, conversationContext: { enabled: true }, memory: { dailyConsolidate: false } }))
  const fake = createFakeDsh({ brain: async () => '' })
  try {
    const { apply } = await import('../src/host.js')
    const api = apply(fake.ctx)
    await api.ready
    const memory = api.modules.use('memory')
    const archive = createConversationArchive({ directory: join(dir, 'conversation-context'), namespace: api.getConfig().persona.current })
    archive.append(chatId, { role: 'user', speakerId: ALICE, text: '清理前归档的原话', at: s.now - 1000 })
    assert.equal(api.hub.recentMessagesOf(chatId).at(-1).text, '清理前归档的原话')
    memory.setInsights(`qq:${ALICE}`, ['旧的相处经验'])
    memory.setStyle(`qq:${ALICE}`, ['旧的说话方式'])
    memory.setInsights(`qq:${BOB}`, ['其他人的经验'])
    memory.saveRelation({ ...relation({ subjQq: ALICE }), id: 'alice-relation' })
    memory.saveRelation({ ...relation({ subjQq: BOB, obj: '另一个人' }), id: 'bob-relation' })
    api.hub.logChat(chatId, '用户', '清理前的私聊', ALICE, { at: s.now - 1000 })
    api.hub.logChat('group:777', '用户', '清理前的群发言', ALICE, { at: s.now - 1000 })
    api.hub.logChat('group:777', '其他人', '其他人的群发言', BOB, { at: s.now - 1000 })
    const headers = { 'content-type': 'application/json' }
    assert.equal((await fake.call('/persona/person/reset', { qq: ALICE }, { ...headers, host: 'evil.example' })).status, 403)
    assert.equal((await fake.call(`/persona/person/reset?qq=${ALICE}`)).json().ok, false)
    assert.equal((await fake.call('/persona/person/reset', { qq: ALICE }, { ...headers, origin: 'https://evil.example' })).status, 403)
    assert.equal((await fake.call('/persona/person/reset', { qq: ALICE }, { ...headers, 'content-type': 'text/plain' })).json().ok, false)
    assert.ok(memory.personaPerson(ALICE))
    assert.equal((await fake.call('/persona/person/reset', { qq: ALICE }, headers)).json().ok, true)
    assert.equal(memory.personaPerson(ALICE), null)
    assert.deepEqual(api.hub.recentMessagesOf(chatId), [])
    assert.deepEqual(memory.personaPerson(BOB).insights.map((entry) => entry.text), ['其他人的经验'])
    assert.ok(memory.gists().some((entry) => entry.id === 'group-gist'))
    assert.equal(memory.chats().find((entry) => entry.chatId === 'group:777').impression, '很友好')
    assert.deepEqual(api.getConfig().allow.private, [ALICE, BOB])
    assert.equal(api.hub.chatOfSession(oldSession), '')
    assert.deepEqual(fake.ctx.workspaceRegistry.archivedSessionIds, [oldSession, debugSession])
    assert.equal(api.hub.chatOfSession(debugSession), '')
    const day = api.hub.chatLogDays()[0]
    const rows = () => api.hub.chatLogOf(day)
    assert.deepEqual(rows().map((entry) => entry.text), ['', '', '其他人的群发言'])
    assert.ok(rows().slice(0, 2).every((entry) => entry.forgottenAt))
    const cutoff = api.hub.memoryResetAt(ALICE)
    assert.equal(JSON.parse(readFileSync(join(dir, 'sessions.json'), 'utf8')).memoryCutoffs[ALICE], cutoff)
    api.hub.logChat(chatId, '用户', '清理后新消息', ALICE, { at: cutoff + 1000 })
    assert.equal(rows().at(-1).text, '清理后新消息')
    assert.equal(api.hub.logChat(chatId, '用户', '旧消息迟到', ALICE, { at: cutoff - 1 }), false)
    assert.deepEqual(api.hub.filterHistory('group:777', [
      { user_id: ALICE, time: cutoff - 1, message: '旧群消息' },
      { user_id: BOB, time: cutoff - 1, message: '其他人的群消息' },
    ]).map((message) => message.message), ['其他人的群消息'])
    api.setConfig({ ...api.getConfig(), dryRun: false })
    api.onebot.call = async (action) => {
      assert.equal(action, 'get_friend_msg_history')
      return { messages: [
        { time: Math.floor((cutoff - 10000) / 1000), message: 'QQ 历史里的旧消息' },
        { message: 'QQ 历史里没有时间的消息' },
        { time: Math.ceil((cutoff + 1000) / 1000), message: 'QQ 历史里的新消息' },
      ] }
    }
    await api.hub.pushToSession({ chatId, kind: 'private', userId: ALICE }, [{ type: 'text', text: '你好' }], ALICE)
    assert.notEqual(fake.turns.at(-1).sessionId, oldSession)
    assert.match(fake.turns.at(-1).userText, /QQ 历史里的新消息/)
    assert.doesNotMatch(fake.turns.at(-1).userText, /旧消息|没有时间/)
    const tools = api.modules.buildTools({ chat: { chatId, kind: 'private', userId: ALICE }, level: 'social', sessionId: fake.turns.at(-1).sessionId })
    const result = await tools.find((tool) => tool.name === 'chat_history').execute({})
    assert.match(result.message, /QQ 历史里的新消息/)
    assert.doesNotMatch(result.message, /旧消息|没有时间/)
    assert.equal(api.hub.recentMessagesOf(chatId).at(-1).text, '你好')
    memory.setNoMemory(BOB, true)
    assert.equal((await fake.call('/persona/person/reset', { qq: BOB }, headers)).json().ok, true)
    assert.equal(memory.remembers(BOB), false)
    assert.equal((await fake.call('/persona/person/reset', { qq: OWNER }, headers)).json().ok, true)
    assert.equal(api.getConfig().ownerQQ, OWNER)
    assert.equal(memory.remembers(OWNER), true)
  } finally { fake.dispose() }
})

test('待重写的人物小档案仍显示旧正文，不因重写失败变空白（#107）', (t) => {
  const s = setup(t)
  const mem = s.make()
  const detail = mem.personaPerson(ALICE)
  assert.equal(detail.person.text, '旧档案')
  assert.equal(detail.person.stale, true)
})

test('手填字段记成 ownerFields，画像作废重建也不丢（#590）', async (t) => {
  const s = setup(t)
  const mem = s.make()
  assert.equal(mem.savePersonaPerson(ALICE, { style: '说话很轻', persona: '安静', handle: '先问再答' }).ok, true)
  let state = s.state()
  assert.deepEqual(new Set(state.profiles[ALICE].ownerFields), new Set(['style', 'persona', 'handle']))

  // 记忆变动 → 画像作废，手填字段要留下，自动字段被清掉
  mem.update('alice-fact', { text: '阿明开始学油画' })
  state = s.state()
  const after = state.profiles[ALICE]
  assert.equal(after.style, '说话很轻', '手填的说话方式不能被作废丢掉')
  assert.equal(after.persona, '安静')
  assert.equal(after.handle, '先问再答')
  assert.deepEqual(after.ownerFields, state.profiles[ALICE].ownerFields)

  // 面板读到的是手填内容，不是「还不了解」
  const person = s.make().personaPerson(ALICE).person
  assert.equal(person.style, '说话很轻')
  assert.equal(person.persona, '安静')

  // 清空等于交还给自动整理
  assert.equal(mem.savePersonaPerson(ALICE, { style: '' }).ok, true)
  state = s.state()
  assert.equal(state.profiles[ALICE].style, '')
  assert.ok(!(state.profiles[ALICE].ownerFields || []).includes('style'))
  assert.ok((state.profiles[ALICE].ownerFields || []).includes('persona'))
})

test('最后一条事实过期时，自动整理保留手填档案', async (t) => {
  const s = setup(t)
  const mem = s.make()
  const text = '主人写的小档案'
  assert.equal(mem.savePersonaPerson(ALICE, { text }).ok, true)
  assert.equal(mem.update('alice-fact', { validUntil: s.now - 100 }).ok, true)
  assert.equal(s.state().dirtyProfiles[ALICE], true)

  assert.equal(await mem.buildProfile(ALICE), false)
  const state = s.state()
  assert.equal(state.profiles[ALICE].text, text)
  assert.deepEqual(state.profiles[ALICE].ownerFields, ['text'])
  assert.equal(state.dirtyProfiles[ALICE], undefined)
})

test('自动整理在途时保存的手填档案不会被迟到的模型结果覆盖', async (t) => {
  const s = setup(t)
  const { promise: started, resolve: signalStarted } = Promise.withResolvers()
  const { promise: pending, resolve: finish } = Promise.withResolvers()
  const { ctx } = createFakeDsh({ brain: async () => '' })
  ctx.llm.stream = async function* () {
    signalStarted()
    await pending
    yield { type: 'text-delta', text: '自动整理的小档案' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const mem = s.make(ctx)
  const building = mem.buildProfile(ALICE)
  const text = '在面板刚保存的档案'
  try {
    assert.equal(await Promise.race([started.then(() => true), building.then(() => false)]), true)
    assert.equal(mem.savePersonaPerson(ALICE, { text }).ok, true)
  } finally {
    finish()
  }
  assert.equal(await building, false)
  assert.equal(s.state().profiles[ALICE].text, text)
})
