import { test } from 'node:test'
import assert from 'node:assert/strict'
import mod, { memberPage, pickParams, refusal } from '../src/modules/qq-api/index.js'

const group = { kind: 'group', groupId: '9', chatId: 'group:9' }
const cfg = { enabled: true, dryRun: false, allow: { groups: ['9'] } }

test('member query preserves current-group and owner access boundaries', () => {
  const check = (chat, owner, params = { group_id: 9 }) => refusal({ action: 'get_group_member_list', params, cfg, owner, chat })
  assert.equal(check(group, false), '')
  assert.match(check(group, false, { group_id: 10 }), /当前这个群/)
  assert.match(check({ kind: 'private' }, false), /当前这个群/)
  assert.equal(check({ kind: 'private' }, true), '')
  assert.match(check(group, true, {}), /缺参数/)
  assert.deepEqual(pickParams('get_group_member_list', { group_id: 9, no_cache: true, offset: 2, evil: 1 }), { group_id: 9, no_cache: true })
})

test('large lists are complete paginated JSON, expose only necessary fields', () => {
  const rows = Array.from({ length: 2000 }, (_, i) => ({ user_id: i + 10000, nickname: '昵称'.repeat(100), card: '群名片'.repeat(100), role: 'member', nickname_status: 'loading', helper_wxid: 'private-id', age: 30 }))
  let offset = 0
  const ids = []
  do {
    const text = memberPage(rows, offset)
    assert.ok(text.length <= 3000)
    const page = JSON.parse(text)
    assert.equal(page.total, 2000)
    assert.ok(page.members.length)
    assert.ok(page.members.every(m => !('helper_wxid' in m) && !('age' in m)))
    assert.ok(page.members.every(m => m.nickname_status === 'loading'))
    ids.push(...page.members.map(m => m.user_id))
    offset = page.next_offset
  } while (offset !== null)
  assert.deepEqual(ids, rows.map(m => String(m.user_id)))
  assert.deepEqual(JSON.parse(memberPage([], 0)), { total: 0, offset: 0, next_offset: null, members: [] })
  assert.equal(JSON.parse(memberPage(rows, 3000)).next_offset, null)
  assert.throws(() => memberPage({}), /未返回列表/)
})

test('member nickname readiness survives compaction without inventing QQ fields', () => {
  const statuses = ['ready', 'loading', 'missing', 'unavailable']
  const rows = statuses.map((nickname_status, i) => ({
    user_id: 100 + i, nickname: 'account-id', card: '', nickname_status,
  }))
  rows.push({ user_id: 200, nickname: 'QQ昵称', card: 'QQ群名片' })
  rows.push({ user_id: 201, nickname: '未知', nickname_status: 'unsupported' })
  const members = JSON.parse(memberPage(rows)).members
  assert.deepEqual(members.slice(0, 4).map(m => m.nickname_status), statuses)
  assert.equal(members[0].nickname, 'account-id', 'do not rewrite member identities or names')
  assert.ok(!('nickname_status' in members[4]), 'standard QQ gateway response stays unchanged')
  assert.ok(!('nickname_status' in members[5]))
})

test('scheduled owner session can discover and call list; bad offsets never reach gateway', async () => {
  let build
  const calls = []
  mod.setup({
    core: { hub: {}, onebot: { call: async (a,p) => { calls.push([a,p]); return [{ user_id: 42, nickname: '成员', role: 'member' }] } } },
    config: () => cfg, tool: fn => { build = fn }, rule() {}, log: { info() {} },
  })
  const [find, call] = build({ chat: { kind: 'private', chatId: 'private:1' }, level: 'full', sessionId: 'scheduled' })
  assert.match((await find.execute({ keyword: '群成员列表' })).message, /get_group_member_list/)
  assert.match((await find.execute({ keyword: 'member' })).message, /get_group_member_list/)
  const result = await call.execute({ action: 'get_group_member_list', param: '{"group_id":9}' })
  assert.equal(result.ok, true)
  assert.equal(JSON.parse(result.message).members[0].user_id, '42')
  for (const offset of [-1, 1.5, '0', null]) {
    assert.equal((await call.execute({ action: 'get_group_member_list', param: JSON.stringify({ group_id: 9, offset }) })).ok, false)
  }
  assert.deepEqual(calls, [['get_group_member_list', { group_id: 9 }]])
})
