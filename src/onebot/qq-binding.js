// QQ 开放平台官方 Bot 的 OpenID 绑定。
//
// C2C / 群 OpenID 不能通过 REST API 查询，只能从 QQ 网关事件里被动获取：
// - 用户绑定：等待用户私聊机器人发送验证码（或 FRIEND_ADD 事件）；
// - 群绑定：等待机器人被拉进群（GROUP_ADD_ROBOT）或在群里 @机器人 发送验证码。
// 绑定流程和 BetterGenshinImpact 的 QqWebSocketHelper 保持同样的协议步骤，但使用 Node 原生 WebSocket。
import { randomUUID } from 'node:crypto'

const DEFAULT_INTENTS = 33554432 // 1 << 25：群聊 + C2C 事件
const DEFAULT_TIMEOUT_MS = 60_000
const DEFAULT_TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken'
const DEFAULT_API_BASE = 'https://api.sgroup.qq.com'

const asText = (v) => (typeof v === 'string' ? v : '')
const asObject = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})
const cleanBase = (v, fallback) => String(v || fallback).trim().replace(/\/+$/, '')

function makeVerifyCode() {
  return String(Math.floor(1000 + Math.random() * 9000))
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

  function snapshot(b) {
    return {
      id: b.id,
      type: b.type,
      status: b.status,
      code: b.code,
      openId: b.openId || '',
      message: b.message || '',
      expiresAt: b.expiresAt,
    }
  }

  function finish(b, status, patch = {}) {
    if (b.finished) return
    b.finished = true
    if (b.heartbeatTimer) clearIntervalImpl(b.heartbeatTimer)
    if (b.timeoutTimer) clearTimeoutImpl(b.timeoutTimer)
    try { b.socket?.close?.() } catch (error) {}
    Object.assign(b, { status, ...patch })
    if (status === 'success') log.info?.(`[qq-bind] ${b.type} OpenID 绑定成功`)
    else if (status === 'error') log.warn?.(`[qq-bind] ${b.type} OpenID 绑定失败：${b.message}`)
    else log.info?.(`[qq-bind] ${b.type} OpenID 绑定${status === 'cancelled' ? '已取消' : '结束'}`)
  }

  async function fetchJson(url, options = {}, timeoutMs = 15_000) {
    const controller = new AbortController()
    const timer = setTimeoutImpl(() => controller.abort(), timeoutMs)
    try {
      const res = await fetchImpl(url, { ...options, signal: controller.signal })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return await res.json()
    } finally {
      clearTimeoutImpl(timer)
    }
  }

  async function run(binding, opts) {
    try {
      const tokenUrl = String(opts.tokenUrl || DEFAULT_TOKEN_URL).trim()
      const apiBase = cleanBase(opts.apiBase, DEFAULT_API_BASE)
      const tokenData = await fetchJson(tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appId: opts.appId, clientSecret: opts.clientSecret }),
      })
      const accessToken = asText(tokenData?.access_token)
      if (!accessToken) throw new Error('QQ 开放平台没有返回 access_token')

      const gatewayData = await fetchJson(`${apiBase}/gateway`, {
        headers: { authorization: `QQBot ${accessToken}` },
      })
      const gatewayUrl = asText(gatewayData?.url)
      if (!gatewayUrl) throw new Error('QQ 开放平台没有返回 WebSocket 网关地址')

      const socket = new WebSocketImpl(gatewayUrl)
      binding.socket = socket
      let opened = false
      let ready = false
      let lastSeq = 0

      socket.addEventListener('open', () => {
        opened = true
        binding.message = 'QQ 网关已连接，正在鉴权…'
      })

      socket.addEventListener('message', (event) => {
        if (binding.finished) return
        let payload
        try { payload = JSON.parse(messageText(event)) } catch (error) { return }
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
          const interval = Number(payload.d?.heartbeat_interval) || 45_000
          binding.heartbeatTimer = setIntervalImpl(() => {
            if (!binding.finished && opened && socket.readyState === 1) {
              socket.send(JSON.stringify({ op: 1, d: lastSeq || null }))
            }
          }, interval)
          socket.send(JSON.stringify({
            op: 2,
            d: { token: `QQBot ${accessToken}`, intents: DEFAULT_INTENTS, shard: [0, 1] },
          }))
          return
        }
        if (payload.op !== 0) return

        if (payload.t === 'READY') {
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
        if (binding.type === 'user') {
          if (payload.t === 'C2C_MESSAGE_CREATE') {
            const openId = asText(data.author?.user_openid)
            if (openId && asText(data.content).includes(binding.code)) {
              finish(binding, 'success', { openId, message: '绑定成功' })
            }
          } else if (payload.t === 'FRIEND_ADD') {
            const openId = asText(data.openid)
            if (openId) finish(binding, 'success', { openId, message: '绑定成功' })
          }
          return
        }

        if (payload.t === 'GROUP_AT_MESSAGE_CREATE' || payload.t === 'GROUP_MESSAGE_CREATE') {
          const groupOpenId = asText(data.group_openid)
          const matched = asText(data.content).includes(binding.code)
          if (groupOpenId && matched) finish(binding, 'success', { openId: groupOpenId, message: '群绑定成功' })
          else if (groupOpenId) binding.message = matched ? '已收到群消息，但没有群 OpenID，请重试' : '验证码不匹配，请发送当前显示的验证码'
          return
        }
        if (payload.t === 'GROUP_ADD_ROBOT') {
          const groupOpenId = asText(data.group_openid)
          if (groupOpenId) finish(binding, 'success', { openId: groupOpenId, message: '群绑定成功' })
          else binding.message = '已收到机器人入群事件，但没有群 OpenID，请重试'
        }
      })

      socket.addEventListener('error', () => {
        finish(binding, 'error', { message: 'QQ 网关连接出错' })
      })
      socket.addEventListener('close', () => {
        if (!binding.finished) finish(binding, 'error', { message: 'QQ 网关关闭了连接' })
      })
    } catch (error) {
      finish(binding, 'error', { message: String(error?.message || error) })
    }
  }

  function start({ type = 'user', appId, clientSecret, tokenUrl, apiBase, timeoutMs } = {}) {
    const kind = type === 'group' ? 'group' : 'user'
    if (!appId || !clientSecret) return { ok: false, message: '请先填写 QQ AppID 和 AppSecret' }
    const id = randomUUID()
    const binding = {
      id,
      type: kind,
      status: 'starting',
      code: makeVerifyCode(),
      openId: '',
      message: '正在连接 QQ 网关…',
      expiresAt: Number(now()) + (Number(timeoutMs) || DEFAULT_TIMEOUT_MS),
      finished: false,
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
    }, Number(timeoutMs) || DEFAULT_TIMEOUT_MS)
    void run(binding, { appId, clientSecret, tokenUrl, apiBase })
    return { ok: true, id, binding: snapshot(binding) }
  }

  function status(id) {
    const binding = bindings.get(String(id || ''))
    return binding ? { ok: true, binding: snapshot(binding) } : { ok: false, message: '绑定流程不存在或已过期' }
  }

  function cancel(id) {
    const binding = bindings.get(String(id || ''))
    if (!binding) return { ok: false, message: '绑定流程不存在或已过期' }
    if (binding.finished) return { ok: true, binding: snapshot(binding) }
    finish(binding, 'cancelled', { message: '已取消绑定' })
    return { ok: true, binding: snapshot(binding) }
  }

  return { start, status, cancel, _bindings: bindings }
}
