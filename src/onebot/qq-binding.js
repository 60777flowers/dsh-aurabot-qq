// QQ 开放平台官方 Bot 的 OpenID 绑定。
//
// C2C / 群 OpenID 不能通过 REST API 查询，只能从 QQ 网关事件里被动获取：
// - 用户绑定：等待用户私聊机器人发送完整验证码；
// - 群绑定：等待机器人被拉进群后在面板确认候选，或在群里 @机器人 发送完整验证码。
// 绑定流程和 BetterGenshinImpact 的 QqWebSocketHelper 保持同样的协议步骤，但使用 Node 原生 WebSocket。
import { createHash, randomInt, randomUUID } from 'node:crypto'
import { NoticeHttpError, noticeRequest, trustedNoticeUrl } from './notice-http.js'

const DEFAULT_INTENTS = 33554432 // 1 << 25：群聊 + C2C 事件
const DEFAULT_TIMEOUT_MS = 60_000
const RESULT_TTL_MS = 120_000
const MAX_ACTIVE = 8
const MAX_RECORDS = 64
const CLIENT_ID = /^[a-f0-9]{32}$/
const DEFAULT_TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken'
const DEFAULT_API_BASE = 'https://api.sgroup.qq.com'

const asText = (v) => (typeof v === 'string' ? v : '')
const asObject = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})
const cleanBase = (v, fallback) => String(v || fallback).trim().replace(/\/+$/, '')

const identityKey = ({ appId, clientSecret, apiBase, tokenUrl }) => createHash('sha256')
  .update(JSON.stringify([appId, clientSecret, cleanBase(apiBase, DEFAULT_API_BASE), String(tokenUrl || DEFAULT_TOKEN_URL).trim()])).digest('hex')

function makeVerifyCode() {
  return String(randomInt(100000, 1000000))
}

function messageText(event) {
  const data = typeof event === 'string' ? event : (typeof event?.data === 'string' ? event.data : '')
  if (data) return data
  if (event?.data instanceof ArrayBuffer) return Buffer.from(event.data).toString('utf8')
  if (ArrayBuffer.isView(event?.data)) return Buffer.from(event.data.buffer, event.data.byteOffset, event.data.byteLength).toString('utf8')
  return ''
}

export function createQqBindingManager({
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  now = Date.now,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
  log = console,
} = {}) {
  const bindings = new Map()
  const cancelledStarts = new Map()
  let disposed = false

  function prune() {
    const at = Number(now())
    for (const [id, b] of bindings) if (b.finished && b.retainUntil <= at) bindings.delete(id)
    for (const [id, until] of cancelledStarts) if (until <= at) cancelledStarts.delete(id)
  }

  function stopNetwork(b) {
    b.controller.abort()
    if (b.heartbeatTimer != null) clearIntervalImpl(b.heartbeatTimer)
    if (b.timeoutTimer != null) clearTimeoutImpl(b.timeoutTimer)
    const socket = b.socket
    b.socket = b.heartbeatTimer = b.timeoutTimer = null
    try { socket?.close?.() } catch {}
  }

  function snapshot(b) {
    return {
      id: b.id,
      type: b.type,
      status: b.status,
      code: b.code,
      openId: b.openId || '',
      candidateOpenId: b.candidateOpenId || '',
      message: b.message || '',
      expiresAt: b.expiresAt,
    }
  }

  function finish(b, status, patch = {}) {
    if (b.finished) return
    b.finished = true
    b.retainUntil = Number(now()) + RESULT_TTL_MS
    Object.assign(b, { status, code: '', candidateOpenId: '', ...patch })
    stopNetwork(b)
    if (status === 'success') log.info?.(`[qq-bind] ${b.type} OpenID 绑定成功`)
    else if (status === 'error') log.warn?.(`[qq-bind] ${b.type} OpenID 绑定失败：${b.message}`)
    else if (status !== 'candidate') log.info?.(`[qq-bind] ${b.type} OpenID 绑定${status === 'cancelled' ? '已取消' : '结束'}`)
  }

  async function run(binding, opts) {
    try {
      const tokenUrl = String(opts.tokenUrl || DEFAULT_TOKEN_URL).trim()
      const apiBase = trustedNoticeUrl(cleanBase(opts.apiBase, DEFAULT_API_BASE))
      const request = { timeoutMs: 15_000, fetchImpl, signal: binding.controller.signal }
      const tokenData = await noticeRequest(tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appId: opts.appId, clientSecret: opts.clientSecret }),
      }, request)
      if (binding.finished) return
      const accessToken = asText(tokenData?.access_token)
      if (!accessToken) throw new NoticeHttpError('QQ 开放平台没有返回 access_token')

      const gatewayData = await noticeRequest(`${apiBase.href.replace(/\/+$/, '')}/gateway`, {
        headers: { authorization: `QQBot ${accessToken}` },
      }, request)
      if (binding.finished) return
      const gatewayUrl = trustedNoticeUrl(gatewayData?.url, 'wss:')
      const officialHosts = ['api.sgroup.qq.com', 'sandbox.api.sgroup.qq.com']
      if (gatewayUrl.host !== apiBase.host && !(officialHosts.includes(apiBase.host) && officialHosts.includes(gatewayUrl.host))) {
        throw new NoticeHttpError('QQ 网关地址与配置的 API 主机不匹配')
      }
      const socket = new WebSocketImpl(gatewayUrl.href)
      binding.socket = socket
      let opened = false
      let ready = false
      let identified = false
      let lastSeq = 0

      socket.addEventListener('open', () => {
        if (binding.finished) return
        opened = true
        binding.message = 'QQ 网关已连接，正在鉴权…'
      })

      socket.addEventListener('message', (event) => {
        if (binding.finished) return
        let payload
        const text = messageText(event)
        if (text.length > 64_000) return
        try { payload = JSON.parse(text) } catch { return }
        if (!payload || typeof payload !== 'object') return
        if (Number.isFinite(Number(payload.s))) lastSeq = Number(payload.s)

        if (payload.op === 9) {
          finish(binding, 'error', {
            message: binding.type === 'group'
              ? 'QQ 机器人未开通群聊事件权限，请在开放平台申请'
              : 'QQ 机器人未开通单聊事件权限，请在开放平台申请',
          })
          return
        }
        if (payload.op === 10) {
          if (identified || !opened) return
          identified = true
          const interval = Math.min(120_000, Math.max(1000, Number(payload.d?.heartbeat_interval) || 45_000))
          const send = (frame) => {
            try { socket.send(JSON.stringify(frame)) }
            catch { finish(binding, 'error', { message: 'QQ 网关发送出错' }) }
          }
          binding.heartbeatTimer = setIntervalImpl(() => {
            if (!binding.finished && socket.readyState === 1) send({ op: 1, d: lastSeq || null })
          }, interval)
          send({ op: 2, d: { token: `QQBot ${accessToken}`, intents: DEFAULT_INTENTS, shard: [0, 1] } })
          return
        }
        if (payload.op !== 0) return

        if (payload.t === 'READY' && identified) {
          if (ready) return
          ready = true
          binding.status = 'waiting'
          binding.message = binding.type === 'group'
            ? `请将机器人加入群聊，或在群里 @机器人 发送验证码 [${binding.code}]`
            : `请用手机 QQ 私聊机器人，发送验证码 [${binding.code}]`
          return
        }
        if (!ready) return

        const data = asObject(payload.d)
        const openIdOf = (value) => /^[A-Za-z0-9_-]{1,300}$/.test(asText(value)) ? value : ''
        if (binding.type === 'user') {
          const openId = openIdOf(data.author?.user_openid)
          if (payload.t === 'C2C_MESSAGE_CREATE' && openId && asText(data.content).trim() === binding.code) {
            finish(binding, 'success', { openId, message: '绑定成功' })
          }
          return
        }
        const groupOpenId = openIdOf(data.group_openid)
        if (payload.t === 'GROUP_AT_MESSAGE_CREATE' || payload.t === 'GROUP_MESSAGE_CREATE') {
          const text = asText(data.content).trim().replace(/^<@!?[A-Za-z0-9_-]+>\s*/, '')
          if (groupOpenId && text === binding.code) finish(binding, 'success', { openId: groupOpenId, message: '群绑定成功' })
          return
        }
        if (payload.t === 'GROUP_ADD_ROBOT' && groupOpenId) {
          finish(binding, 'candidate', { candidateOpenId: groupOpenId, message: '收到入群事件，请核对群 OpenID 后确认' })
        }
      })

      socket.addEventListener('error', () => {
        finish(binding, 'error', { message: 'QQ 网关连接出错' })
      })
      socket.addEventListener('close', () => {
        if (!binding.finished) finish(binding, 'error', { message: 'QQ 网关关闭了连接' })
      })
    } catch (error) {
      finish(binding, 'error', { message: error instanceof NoticeHttpError ? error.message : '无法连接 QQ 网关' })
    }
  }

  function start({ id: clientId, type = 'user', appId, clientSecret, tokenUrl, apiBase, timeoutMs } = {}) {
    const kind = type === 'group' ? 'group' : 'user'
    prune()
    if (disposed) return { ok: false, message: 'QQ 绑定服务已关闭' }
    if (clientId !== undefined && (typeof clientId !== 'string' || !CLIENT_ID.test(clientId))) return { ok: false, message: '绑定请求 ID 无效' }
    if (cancelledStarts.has(clientId) || bindings.has(clientId)) return { ok: false, message: '绑定请求已取消或已发起' }
    if (!appId || !clientSecret) return { ok: false, message: '请先填写 QQ AppID 和 AppSecret' }
    if ([...bindings.values()].filter(b => !b.finished || b.status === 'candidate').length >= MAX_ACTIVE) {
      return { ok: false, message: '正在处理的 QQ 绑定过多，请先取消或稍后重试' }
    }
    if (bindings.size >= MAX_RECORDS) {
      for (const [id, b] of bindings) if (b.finished && b.status !== 'candidate') { bindings.delete(id); break }
    }
    const duration = Math.min(DEFAULT_TIMEOUT_MS, Math.max(1, Number(timeoutMs) || DEFAULT_TIMEOUT_MS))
    const id = clientId || randomUUID()
    const binding = {
      id,
      type: kind,
      status: 'starting',
      code: makeVerifyCode(),
      openId: '',
      message: '正在连接 QQ 网关…',
      expiresAt: Number(now()) + duration,
      finished: false,
      controller: new AbortController(),
      identity: identityKey({ appId, clientSecret, apiBase, tokenUrl }),
      socket: null,
      heartbeatTimer: null,
      timeoutTimer: null,
    }
    bindings.set(id, binding)
    binding.timeoutTimer = setTimeoutImpl(() => {
      finish(binding, 'error', {
        message: kind === 'group'
          ? '绑定超时，请在 60 秒内将机器人加入群聊，或在群里 @机器人 发送验证码'
          : '绑定超时，请在 60 秒内私聊机器人发送验证码',
      })
    }, duration)
    void run(binding, { appId, clientSecret, tokenUrl, apiBase })
    return { ok: true, id, binding: snapshot(binding) }
  }

  function status(id) {
    prune()
    const binding = bindings.get(String(id || ''))
    return binding ? { ok: true, binding: snapshot(binding) } : { ok: false, message: '绑定流程不存在或已过期' }
  }

  function cancel(id) {
    prune()
    if (disposed) return { ok: false, message: 'QQ 绑定服务已关闭' }
    const key = typeof id === 'string' ? id : ''
    const binding = bindings.get(key)
    if (!binding) {
      if (!CLIENT_ID.test(key)) return { ok: false, message: '绑定流程不存在或已过期' }
      cancelledStarts.set(key, Number(now()) + RESULT_TTL_MS)
      while (cancelledStarts.size > MAX_RECORDS) cancelledStarts.delete(cancelledStarts.keys().next().value)
      return { ok: true }
    }
    if (binding.status === 'candidate' || binding.status === 'success') {
      Object.assign(binding, { status: 'cancelled', candidateOpenId: '', openId: '', message: '已取消绑定' })
    } else finish(binding, 'cancelled', { message: '已取消绑定' })
    return { ok: true, binding: snapshot(binding) }
  }

  function confirm(id, candidateOpenId) {
    prune()
    const b = bindings.get(String(id || ''))
    if (b?.status !== 'candidate' || !candidateOpenId || candidateOpenId !== b.candidateOpenId) {
      return { ok: false, message: '待确认的群已变化或过期，请重新绑定' }
    }
    Object.assign(b, { status: 'success', openId: b.candidateOpenId, candidateOpenId: '', message: '群绑定成功' })
    return { ok: true, binding: snapshot(b) }
  }

  function matches(id, type, openId, config) {
    prune()
    const b = bindings.get(String(id || ''))
    return b?.status === 'success' && b.type === type && b.openId === openId && b.identity === identityKey(config || {})
  }

  function consume(id) {
    const b = bindings.get(id)
    if (b?.status === 'success') Object.assign(b, { status: 'saved', openId: '', message: '绑定已保存' })
  }

  function dispose() {
    disposed = true
    for (const b of bindings.values()) finish(b, 'cancelled')
    bindings.clear()
    cancelledStarts.clear()
  }
  return { start, status, cancel, confirm, matches, consume, dispose }
}
