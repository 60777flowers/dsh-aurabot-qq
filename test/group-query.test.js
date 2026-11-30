import { test } from 'node:test'
import assert from 'node:assert/strict'
import mod, { groupPage, pickParams, refusal } from '../src/modules/qq-api/index.js'

const cfg = { enabled: true, dryRun: false, allow: { groups: ['9'] } }
const chat = { kind: 'private', chatId: 'private:1' }

test('group discovery keeps all IDs across pages, including duplicate names', () => {
  const rows = Array.from({ length: 1000 }, (_, i) => ({
    group_id: i + 10000, group_name: '同名群'.repeat(60), helper_wxid: 'internal',
  }))
  const ids = []
  let offset = 0
  do {
    const text = groupPage(rows, offset)
    assert.ok(text.length <= 3000)
    const page = JSON.parse(text)
    assert.equal(page.total, rows.length)
    assert.ok(page.groups.length)
    for (const group of page.groups) {
      assert.deepEqual(Object.keys(group), ['group_id', 'group_name'])
      ids.push(group.group_id)
    }
    offset = page.next_offset
  } while (offset !== null)
  assert.deepEqual(ids, rows.map(row => String(row.group_id)))
  assert.deepEqual(JSON.parse(groupPage([])), { total: 0, offset: 0, next_offset: null, groups: [] })
  assert.equal(JSON.parse(groupPage(rows, 2000)).next_offset, null)
  assert.throws(() => groupPage({}), /未返回列表/)
})

test('group list remains owner-only and does not alter sending permissions', () => {
  const check = (owner, targetChat = chat) => refusal({ action: 'get_group_list', params: {}, cfg, owner, chat: targetChat })
  assert.equal(check(true), '')
  assert.match(check(false), /主人/)
  assert.match(check(false, { kind: 'group', groupId: '9' }), /主人/)
  assert.match(refusal({ action: 'group_poke', params: { group_id: 10, user_id: 2 }, cfg, owner: true, chat }), /白名单/)
  assert.deepEqual(pickParams('get_group_list', { offset: 10, no_cache: true, evil: 1 }), { no_cache: true })
})

test('actual find/call path discovers the reported group and strips local pagination', async () => {
  let build
  const calls = []
  mod.setup({
    core: { hub: {}, onebot: { call() { throw new Error('should use native adapter') } } },
    native: async (...args) => {
      calls.push(args)
      return [{ group_id: 10000000005, group_name: 'Bot？bot！', helper_wxid: 'private-id' }]
    },
    config: () => cfg, tool(fn) { build = fn }, log: { info() {} },
  })
  const [find, call] = build({ chat, level: 'full', sessionId: 'owner' })
  for (const keyword of ['群列表', '群名', '群号', 'get_group_list']) {
    assert.match((await find.execute({ keyword })).message, /get_group_list/)
  }
  const result = await call.execute({ action: 'get_group_list', param: '{"offset":0,"no_cache":true}' })
  assert.deepEqual(JSON.parse(result.message).groups, [{ group_id: '10000000005', group_name: 'Bot？bot！' }])
  assert.deepEqual(calls[0].slice(0, 3), ['qq', 'get_group_list', { no_cache: true }])
  for (const offset of [-1, 0.5, '0', null]) {
    assert.equal((await call.execute({ action: 'get_group_list', param: JSON.stringify({ offset }) })).ok, false)
  }
  const [otherFind, otherCall] = build({ chat, level: 'social', sessionId: 'other' })
  assert.equal((await otherFind.execute({ keyword: '群列表' })).matched, false)
  assert.equal((await otherCall.execute({ action: 'get_group_list' })).ok, false)
  assert.equal(calls.length, 1)
})
