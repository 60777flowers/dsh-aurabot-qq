import { test } from 'node:test'
import assert from 'node:assert/strict'
import { historyMessageTool, readHistoryMessage, historyReferences } from '../src/features/qq-history-message.js'
import qqTools from '../src/modules/qq-tools/index.js'
import chatTools from '../src/modules/chat-tools/index.js'

const group = { chatId: 'qq:group:9', kind: 'group', groupId: '9' }
const picture = { type: 'image', data: { file: 'old.png', url: 'https://example.org/old.png' } }
const png = Buffer.from('89504e470d0a1a0a0000000d', 'hex')
const old = { message_id: -17, group_id: 9, message_type: 'group', user_id: 2, time: 1700000000, sender: { nickname: '群友', user_id: 2 }, message: [picture, { type: 'text', data: { text: '昨晚原图' } }] }
function fixture({ message = old, chat = group, history = [], send, visible = true, canSee = true, download, preview } = {}) {
  const calls = [], sent = [], downloads = []
  const onebot = { async call(action, params) {
    calls.push({ action, params })
    if (action === 'get_msg') { if (message instanceof Error) throw message; return message }
    return { messages: history }
  } }
  const hub = {
    filterHistory: (_, list) => visible ? list : [], canSeeImages: async () => canSee,
    cleanOutbound: (_, text) => text.replace('[内部]', ''),
    async sendSegments(...args) { sent.push(args); return send ? send(...args) : { message_id: 55 } },
  }
  const api = { config: () => ({ botQQ: '1' }), dsh: {} }
  const tool = historyMessageTool({ api, hub, gateway: onebot, chat,
    download: async (...args) => { downloads.push(args); return download ? download(...args) : png },
    preview: preview || (async () => ({ type: 'image', attachment: { attachmentId: 'preview' } })),
  })
  return { tool, calls, sent, downloads, onebot }
}
const run = (f, args = {}) => f.tool.execute({ message_id: '-17', action: 'read', ...args })

test('读取真实旧消息并给出可重用的 ID、图片序号和日期；不自动下载图片', async () => {
  const f = fixture(); const r = await run(f)
  assert.equal(r.ok, true); assert.match(r.message, /msg:-17:1/); assert.match(r.message, /2023/)
  assert.match(r.message, /群友：\[图片\]昨晚原图/); assert.equal(f.downloads.length, 0)
  assert.equal(f.sent.length, 0)
})
test('旧图片按原消息取回并发送，不读取附件文件、不走 send_file', async () => {
  const f = fixture(); const r = await run(f, { action: 'resend_image' })
  assert.equal(r.ok, true); assert.equal(f.sent.length, 1)
  assert.equal(f.sent[0][0], group.chatId); assert.equal(f.sent[0][1][0].data.file, 'base64://' + png.toString('base64'))
  assert.deepEqual(f.downloads[0][2], { maxBytes: 10 * 1024 * 1024, allowLocal: false })
})
test('显式第 2 张不会错发第 1 张；表情参与原始图片序号', async () => {
  const second = { type: 'mface', data: { url: 'https://example.org/sticker.png' } }
  const f = fixture({ message: { ...old, message: [picture, second] } })
  assert.equal((await run(f, { action: 'resend_image', image_index: 2 })).ok, true)
  assert.equal(f.downloads[0][0], second)
  assert.equal((await run(f, { action: 'resend_image', image_index: 3 })).ok, false)
  assert.equal(f.sent.length, 1)
})
test('引用历史真实 ID；正文经现有清洗；不改本轮 reply 编号解析', async () => {
  const f = fixture(); const r = await run(f, { action: 'reply', text: '[内部]就是这条' })
  assert.equal(r.ok, true)
  assert.deepEqual(f.sent[0][1], [{ type: 'reply', data: { id: '-17' } }, { type: 'text', data: { text: '就是这条' } }])
  assert.equal(f.downloads.length, 0)
})
test('不同群或私聊的消息一律不读、不发；没有白名单路径放宽', async () => {
  for (const message of [{ ...old, group_id: 10 }, { ...old, group_id: undefined, message_type: 'private', user_id: 3, sender: { user_id: 3 } }]) {
    const f = fixture({ message, chat: { kind: 'private', userId: '2', chatId: 'qq:private:2' } })
    for (const action of ['read', 'reply', 'resend_image']) assert.equal((await run(f, { action, text: 'hello' })).ok, false)
    assert.equal(f.sent.length, 0); assert.equal(f.downloads.length, 0)
  }
  assert.equal((await run(fixture({ message: { ...old, group_id: 10 } }))).ok, false)
})
test('get_msg 缺会话标识或失败时，必须从当前聊天历史确认同一 ID', async () => {
  for (const message of [{ ...old, group_id: undefined }, new Error('unavailable')]) {
    const f = fixture({ message, history: [old] }); assert.equal((await run(f)).ok, true)
    assert.equal(f.calls[1].params.group_id, 9)
  }
  const f = fixture({ message: { ...old, group_id: undefined }, history: [{ ...old, message_id: 18 }] })
  assert.equal((await run(f)).ok, false); assert.equal(f.sent.length, 0)
})
test('私聊中自己发出的旧消息，需要目标账号或当前私聊历史确认', async () => {
  const chat = { kind: 'private', userId: '2', chatId: 'private:2' }
  const message = { ...old, group_id: undefined, message_type: 'private', user_id: 1, sender: { user_id: 1 } }
  for (const target_id of ['2', '3', undefined]) {
    const f = fixture({ message: { ...message, target_id }, chat })
    assert.equal((await run(f)).ok, target_id === '2')
  }
  assert.equal((await run(fixture({ message, chat, history: [message] }))).ok, true)
})
test('私聊收到的消息可以引用；撤回或已遗忘消息不可用', async () => {
  const message = { ...old, group_id: undefined, message_type: 'private' }
  assert.equal((await run(fixture({ message, chat: { kind: 'private', userId: '2', chatId: 'private:2' } }))).ok, true)
  assert.equal((await run(fixture({ message: new Error('deleted') }))).ok, false)
  assert.equal((await run(fixture({ visible: false }), { action: 'resend_image' })).ok, false)
})
test('主动看图返回登记过的附件，非视觉模型和预览失败不假装看到了', async () => {
  const f = fixture(); const r = await run(f, { image_index: 1 })
  assert.equal(r.ok, true); assert.equal(f.tool.output.render({}, r)[1].attachment.attachmentId, 'preview')
  assert.equal((await run(fixture({ canSee: false }), { image_index: 1 })).ok, false)
  assert.equal((await run(fixture({ preview: async () => null }), { image_index: 1 })).ok, false)
})
test('下载过期或返回非图片，不发错内容或自动替换成最近图片', async () => {
  for (const download of [async () => { throw new Error('HTTP 404') }, async () => Buffer.from('<html>not image</html>')]) {
    const f = fixture({ download }); assert.equal((await run(f, { action: 'resend_image' })).ok, false)
    assert.equal(f.sent.length, 0)
  }
})
test('发送未确认不重试；关闭发送和排队状态不误报已经发出', async () => {
  for (const send of [async () => { throw new Error('timeout') }, async () => null]) {
    const f = fixture({ send }); assert.equal((await run(f, { action: 'resend_image' })).ok, false)
    assert.equal(f.sent.length, 1)
  }
  const r = await run(fixture({ send: async () => ({ queued: true }) }), { action: 'reply', text: '看这条' })
  assert.match(r.message, /尚未确认/)
})
test('参数和空引用正文检查', async () => {
  const f = fixture()
  for (const message_id of ['0', 'NaN', '/tmp/a.png', 'msg:17:1', '9007199254740992']) assert.equal((await run(f, { message_id })).ok, false)
  assert.equal(f.calls.length, 0)
  for (const image_index of [0, -1, 1.2]) assert.equal((await run(f, { image_index })).ok, false)
  assert.equal((await run(f, { action: 'reply', text: ' ' })).ok, false)
  assert.equal((await run(f, { action: 'reply', text: '[内部]' })).ok, false)
  assert.equal(f.sent.length, 0)
  assert.equal(historyReferences('17', 2), '消息 ID：17；图片：msg:17:1、msg:17:2')
})
test('QQ 多连接按当前实例读取，不能误用另一个账号连接', async () => {
  let build
  const calls = []
  qqTools.setup({ config: () => ({ botQQ: '1' }), tool: fn => { build = fn }, core: {
    hub: {}, onebot: { call: () => { throw new Error('wrong legacy instance') } },
    gateway: { caps: () => ({}), native: async (instance, action) => { calls.push([instance, action]); return old } },
  } })
  const tool = build({ chat: { chatId: 'qq#2:group:9', kind: 'group' } }).find(t => t.name === 'qq_history_message')
  assert.equal((await tool.execute({ message_id: '-17', action: 'read' })).ok, true)
  assert.deepEqual(calls, [['qq#2', 'get_msg']])
})

test('默认 QQ 直连共存时不误用 api.native 选中的另一个实例', async () => {
  let build
  qqTools.setup({ config: () => ({ botQQ: '1' }), tool: fn => { build = fn },
    native: () => { throw new Error('wrong connection') },
    core: { hub: {}, onebot: { call: async () => old }, gateway: { caps: () => null } },
  })
  const tool = build({ chat: group }).find(t => t.name === 'qq_history_message')
  assert.equal((await tool.execute({ message_id: '-17', action: 'read' })).ok, true)
})

for (const normalized of [true, false]) test(`历史列表给每条 QQ 消息提供真实 ID 和图片序号（normalized=${normalized}）`, async () => {
  let build
  const hub = normalized ? { fetchHistory: async () => ({ messages: [{ messageId: '-17', at: 1700000000000,
    sender: { account: '2', name: '群友' }, parts: [{ type: 'image', media: { id: 'file' } }, { type: 'sticker', media: { id: 'sticker' } }],
  }] }) } : {}
  chatTools.setup({ core: { hub, onebot: { call: async () => ({ messages: [old] }) } },
    config: () => ({ botQQ: '1' }), tool: fn => { build = fn },
  })
  const tool = build({ chat: group }).find(t => t.name === 'chat_history')
  const r = await tool.execute({})
  assert.equal(r.ok, true); assert.match(r.message, /消息 ID：-17；图片：msg:-17:1/)
  assert.match(r.message, /2023/)
  if (normalized) assert.match(r.message, /msg:-17:2/)
})
