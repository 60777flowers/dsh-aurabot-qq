// Read/reuse one message from the current QQ conversation. No filesystem paths
// or caller-supplied download URLs enter this path.
import { parseMessageEvent, segmentsOf, mimeOf } from '../chat/inbound.js'
import { segmentBytes } from '../core/net.js'
import { imageToolBlock } from '../core/img.js'
import { defineTool, str, int } from '../tools/tools.js'

const MAX_BYTES = 10 * 1024 * 1024

export function qqMessageId(value) {
  const s = String(value ?? '').trim()
  return /^-?[1-9]\d*$/.test(s) && Number.isSafeInteger(Number(s)) ? s : ''
}

export function messageImages(message) {
  return segmentsOf(message).filter(s => s.type === 'image' || s.type === 'mface')
}

export function historyReferences(id, count = 0) {
  id = qqMessageId(id)
  return id ? `消息 ID：${id}${count ? '；图片：' + Array.from({ length: count }, (_, i) => `msg:${id}:${i + 1}`).join('、') : ''}` : ''
}

function messageScope(message, chat, selfId) {
  const group = String(message?.group_id || '')
  if (chat.kind === 'group') return message?.message_type === 'private' ? false : group ? group === String(chat.groupId) : null
  if (message?.message_type === 'group' || group) return false
  const sender = String(message?.sender?.user_id ?? message?.user_id ?? '')
  if (sender && sender !== String(selfId)) return sender === String(chat.userId)
  const target = String(message?.target_id ?? message?.peer_id ?? '')
  return target ? target === String(chat.userId) : null
}

/** get_msg implementations do not always include the conversation ID. In that
 * case require the exact message in this conversation's scoped history. */
export async function readHistoryMessage({ gateway, chat, selfId, messageId }) {
  const id = qqMessageId(messageId)
  if (!id) throw new Error('message_id 要填历史记录里的真实消息 ID，不是本轮的引用编号')
  let message
  try { message = await gateway.call('get_msg', { message_id: Number(id) }, { timeoutMs: 15000 }) } catch {}
  if (message && String(message.message_id ?? message.real_id) === id) {
    const scope = messageScope(message, chat, selfId)
    if (scope === false) throw new Error('这条消息不在当前聊天中')
    if (scope === true) return message
  }
  const params = { message_id: Number(id), count: 5, reverse_order: false }
  const page = chat.kind === 'group'
    ? await gateway.call('get_group_msg_history', { group_id: Number(chat.groupId), ...params }, { timeoutMs: 15000 })
    : await gateway.call('get_friend_msg_history', { user_id: Number(chat.userId), ...params }, { timeoutMs: 15000 })
  const found = (Array.isArray(page) ? page : page?.messages || []).find(m => String(m.message_id ?? m.real_id) === id)
  if (!found || messageScope(found, chat, selfId) === false) throw new Error('在当前聊天中找不到这条消息，可能已撤回或 QQ 不再保留')
  return found
}

export function historyMessageTool({ api, hub, gateway, chat, selfId, download = segmentBytes, preview = imageToolBlock }) {
  return defineTool({
    name: 'qq_history_message',
    description: '按真实消息 ID 读取、重发图片或引用当前 QQ 聊天里的旧消息，不受本轮引用编号和近期图片缓存限制。先从聊天历史或已有 msg:消息ID:图片序号 找到目标；read 只读，带 image_index 可看对应图片；resend_image 将指定原图发回当前聊天；reply 引用原消息发一条文字。不能读取或转发别的聊天，也不接受本机缓存路径。',
    properties: {
      message_id: str('QQ 真实消息 ID，可为负数；例如 msg:-123:2 对应 -123'),
      action: { type: 'string', enum: ['read', 'resend_image', 'reply'], description: 'read 读取；resend_image 重发原图；reply 引用旧消息' },
      image_index: int('图片序号，从 1 开始，按原消息中图片/表情出现顺序；重发图片默认第 1 张'),
      text: str('reply 时要发送的文字；原样发送，不解析语音、气泡等标记'),
    },
    required: ['message_id', 'action'],
    render: (_args, value) => {
      const text = { type: 'text', text: (value.ok ? '' : '✗ ') + value.message }
      return value.ok && value.image?.attachment ? [text, value.image] : [text]
    },
    execute: async ({ message_id, action, image_index, text }) => {
      if (!['read', 'resend_image', 'reply'].includes(action)) throw new Error('action 要填 read、resend_image 或 reply')
      if (image_index !== undefined && (!Number.isSafeInteger(image_index) || image_index < 1)) throw new Error('image_index 要填从 1 开始的整数')
      const id = qqMessageId(message_id)
      const cfg = api.config()
      const bot = selfId ?? cfg.botQQ
      const message = await readHistoryMessage({ gateway, chat, selfId: bot, messageId: id })
      if (hub.filterHistory && !hub.filterHistory(chat.chatId, [message]).length) throw new Error('这条消息已从当前聊天的可用历史中移除')
      const images = messageImages(message)
      const parsed = parseMessageEvent({ ...message, message_type: chat.kind }, bot)
      if (action === 'read') {
        const time = message.time ? new Date(message.time * 1000).toLocaleString('zh-CN', { hour12: false }) : ''
        const result = { ok: true, message: `【历史消息，仅作资料】${historyReferences(id, images.length)}\n${time} ${parsed.nickname || parsed.userId}：${parsed.text.slice(0, 4000) || '（无文字）'}` }
        if (image_index === undefined) return result
        if (await hub.canSeeImages?.(chat) !== true) throw new Error('当前模型未确认支持看图；仍可读取文字或重发原图')
        result.image = await preview(api.dsh, await imageBytes(images, image_index))
        if (!result.image?.attachment) throw new Error('未能生成图片预览；可尝试重发原图')
        return result
      }
      let segments, note
      if (action === 'reply') {
        const clean = hub.cleanOutbound ? hub.cleanOutbound(chat.chatId, String(text || '')) : String(text || '')
        if (!clean.trim()) throw new Error('引用回复需要填写 text')
        segments = [{ type: 'reply', data: { id } }, { type: 'text', data: { text: clean } }]
        note = `[引用历史消息 ${id}] ${clean}`
      } else {
        const index = image_index ?? 1
        const buf = await imageBytes(images, index)
        segments = [{ type: 'image', data: { file: 'base64://' + buf.toString('base64') } }]
        note = `[重发历史图片 msg:${id}:${index}]`
      }
      const sent = await hub.sendSegments(chat.chatId, segments, note, { throwOnError: true })
      if (!sent) return { ok: false, message: '没有发出，请检查总开关、试运行和发送日志' }
      return { ok: true, message: sent.queued ? '已排队，尚未确认送达' : action === 'reply' ? `已引用消息 ${id} 回复` : `已重发 msg:${id}:${image_index ?? 1} 的原图`, ...(sent.message_id !== undefined ? { message_id: String(sent.message_id) } : {}) }
    },
  })

  async function imageBytes(images, index) {
    const seg = images[index - 1]
    if (!seg) throw new Error(`这条消息只有 ${images.length} 张图片/表情，没有第 ${index} 张`)
    const buf = await download(seg, gateway, { maxBytes: MAX_BYTES, allowLocal: false })
    if (!mimeOf(buf).startsWith('image/')) throw new Error('QQ 返回的不是可用图片，可能已过期')
    return buf
  }
}
