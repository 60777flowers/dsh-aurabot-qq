// QQ 连接断开通知。
//
// 设计目标：
// - 与网关客户端解耦：host 在 onebot 的 onState 里把 disconnected/stopped 事件交给它；
// - 默认关闭；配置、渠道参数全部来自 config.json 的 qqDisconnectNotice；
// - 每个渠道独立重试/超时/模板；失败只记日志，不影响重连或消息主流程；
// - 同一账号/实例/原因在 dedupeWindowSec 内只通知一次；
// - 内置 telegram / webhook / qqbot（QQ 开放平台官方 Bot），并允许 registerChannel 扩展。
import { createHash, randomUUID } from 'node:crypto'
import { NoticeHttpError, noticeRequest, trustedNoticeUrl } from './notice-http.js'

export const DEFAULT_TEMPLATE = 'QQ 连接断开\n时间: {time}\n账号: {account}\n实例: {instance}\n原因: {reason}'

export const REASON_TEXT = Object.freeze({
  active_disconnect: '主动断开',
  abnormal_disconnect: '异常掉线',
  heartbeat_timeout: '心跳超时',
  normal_close: '正常关闭',
  remote_going_away: '远端关闭',
  unknown: '未知原因',
})

const DEFAULT_CHANNELS = {
  telegram: { enabled: false, apiBase: 'https://api.telegram.org', botToken: '', chatId: '', template: '', timeoutMs: 5000, retries: 2, retryDelayMs: 1000 },
  webhook: { enabled: false, url: '', token: '', headers: {}, body: '', template: '', timeoutMs: 5000, retries: 2, retryDelayMs: 1000 },
  qqbot: { enabled: false, apiBase: 'https://api.sgroup.qq.com', tokenUrl: 'https://bots.qq.com/app/getAppAccessToken', appId: '', clientSecret: '', openId: '', groupOpenId: '', template: '', timeoutMs: 5000, retries: 2, retryDelayMs: 1000 },
}

const DEFAULT_CONFIG = {
  enabled: false,
  dedupeWindowSec: 60,
  timeoutMs: 5000,
  retries: 2,
  retryDelayMs: 1000,
  template: DEFAULT_TEMPLATE,
  channels: DEFAULT_CHANNELS,
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const asBool = (v) => v === true || v === 'true' || v === '1' || v === 'yes' || v === 'on'

export function isDisconnectNoticeEnabled(config, envFlag = process.env.AURABOT_QQ_DISCONNECT_NOTIFY) {
  return envFlag === undefined ? asBool(config?.enabled) : asBool(envFlag)
}
const asNumber = (v, fallback, min, max) => {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}
const asString = (v, max = 4000) => (v == null ? '' : String(v)).slice(0, max)
const sleepDefault = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 判断状态属于哪种断开原因；detail 支持 "code 1006" / "heartbeat timeout"。 */
export function classifyDisconnect(state, detail = '') {
  const text = String(detail || '')
  if (/heartbeat|心跳/i.test(text)) return 'heartbeat_timeout'
  if (state === 'stopped') return 'active_disconnect'
  if (state !== 'disconnected') return 'unknown'
  const code = Number((text.match(/\b(\d{3,5})\b/) || [])[1])
  if (code === 1000) return 'normal_close'
  if (code === 1001) return 'remote_going_away'
  if (code === 1006) return 'abnormal_disconnect'
  return 'abnormal_disconnect'
}

function formatTime(ms) {
  const d = new Date(ms + 8 * 3600 * 1000) // 固定北京时间，不依赖宿主 locale
  return d.toISOString().replace('T', ' ').slice(0, 19) + ' +08:00'
}

export function renderTemplate(template, vars = {}) {
  return String(template || '').replace(/\{([a-zA-Z0-9_]+)\}/g, (whole, key) => (key in vars ? String(vars[key] ?? '') : whole))
}

function normalizeNoticeConfig(raw = {}) {
  const source = isObject(raw) ? raw : {}
  const cfg = {
    ...DEFAULT_CONFIG,
    ...source,
    dedupeWindowSec: asNumber(source.dedupeWindowSec, DEFAULT_CONFIG.dedupeWindowSec, 1, 86400),
    timeoutMs: asNumber(source.timeoutMs, DEFAULT_CONFIG.timeoutMs, 500, 60000),
    retries: Math.round(asNumber(source.retries, DEFAULT_CONFIG.retries, 0, 10)),
    retryDelayMs: asNumber(source.retryDelayMs, DEFAULT_CONFIG.retryDelayMs, 0, 60000),
    template: asString(source.template || DEFAULT_CONFIG.template),
  }
  const rawChannels = isObject(source.channels) ? source.channels : {}
  cfg.channels = {}
  for (const [name, defaults] of Object.entries({ ...DEFAULT_CHANNELS, ...rawChannels })) {
    const given = isObject(rawChannels[name]) ? rawChannels[name] : {}
    const ch = { ...defaults, ...given }
    ch.enabled = asBool(ch.enabled)
    ch.template = asString(ch.template)
    ch.timeoutMs = asNumber(ch.timeoutMs, cfg.timeoutMs, 500, 60000)
    ch.retries = Math.round(asNumber(ch.retries, cfg.retries, 0, 10))
    ch.retryDelayMs = asNumber(ch.retryDelayMs, cfg.retryDelayMs, 0, 60000)
    if (name === 'telegram') {
      ch.apiBase = asString(ch.apiBase || 'https://api.telegram.org', 1000).replace(/\/+$/, '')
      ch.botToken = asString(ch.botToken, 2000).trim()
      ch.chatId = asString(ch.chatId, 200).trim()
    } else if (name === 'webhook') {
      ch.url = asString(ch.url, 2000).trim()
      ch.token = asString(ch.token, 4000).trim()
      ch.headers = isObject(ch.headers) ? ch.headers : {}
      ch.body = asString(ch.body, 20000).trim()
    } else if (name === 'qqbot') {
      // QQ 开放平台官方 Bot：AppID + AppSecret 换 access_token，再按 C2C OpenID / 群 OpenID 发送。
      ch.apiBase = asString(ch.apiBase || 'https://api.sgroup.qq.com', 2000).trim().replace(/\/+$/, '')
      ch.tokenUrl = asString(ch.tokenUrl || 'https://bots.qq.com/app/getAppAccessToken', 2000).trim()
      ch.appId = asString(ch.appId, 200).trim()
      ch.clientSecret = asString(ch.clientSecret, 4000).trim()
      ch.openId = asString(ch.openId, 300).trim()
      ch.groupOpenId = asString(ch.groupOpenId, 300).trim()
      delete ch.accessToken
      delete ch.targetType
      delete ch.targetId
    }
    cfg.channels[name] = ch
  }
  return cfg
}

async function request(url, options, timeoutMs, fetchImpl) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

function assertOk(res) {
  if (!res || !res.ok) throw new Error(`HTTP ${res?.status ?? '?'}`)
}

async function sendTelegram({ channel, message, timeoutMs, fetchImpl }) {
  if (!/^[A-Za-z0-9:_-]+$/.test(channel.botToken) || !channel.chatId) throw new Error('telegram 缺少有效的 botToken 或 chatId')
  const api = trustedNoticeUrl(channel.apiBase).href.replace(/\/+$/, '')
  const data = await noticeRequest(`${api}/bot${channel.botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: channel.chatId, text: message, disable_web_page_preview: true }),
  }, { timeoutMs, fetchImpl })
  if (data?.ok !== true) throw new NoticeHttpError('Telegram API 拒绝发送')
}

function renderJsonBody(template, vars) {
  let parsed
  try {
    parsed = JSON.parse(String(template))
  } catch (error) {
    throw new Error('webhook body 不是合法 JSON：' + (error?.message || error))
  }
  const names = Object.keys(vars).sort().join(' ')
  const render = (value) => {
    if (typeof value === 'string') {
      const exact = value.match(/^\$\{([a-zA-Z0-9_]+)\}$/)
      if (exact) {
        const key = exact[1]
        if (!Object.hasOwn(vars, key)) throw new Error(`webhook body 变量 \${${key}} 不存在；可用变量：${names}`)
        return key === 'event' ? vars.event : String(vars[key] ?? '')
      }
      return value.replace(/\$\{([a-zA-Z0-9_]+)\}/g, (whole, key) => {
        if (!Object.hasOwn(vars, key)) throw new Error(`webhook body 变量 ${whole} 不存在；可用变量：${names}`)
        return key === 'event' ? JSON.stringify(vars.event) : String(vars[key] ?? '')
      })
    }
    if (Array.isArray(value)) return value.map(render)
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, render(item)]))
    return value
  }
  return render(parsed)
}

async function sendWebhook({ channel, message, event, timeoutMs, fetchImpl }) {
  if (!channel.url) throw new Error('webhook 缺少 url')
  const headers = { 'content-type': 'application/json', ...(channel.headers || {}) }
  if (channel.token) headers.authorization = `Bearer ${channel.token}`
  const vars = { ...event, event, message, reasonCode: event.reason, reason: event.reasonText || event.reason }
  const payload = channel.body && channel.body.trim() ? renderJsonBody(channel.body, vars) : { text: message, event }
  const res = await request(channel.url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  }, timeoutMs, fetchImpl)
  assertOk(res)
}

function qqbotAuthFor(cache, channel) {
  const key = createHash('sha256').update(JSON.stringify([channel.appId, channel.clientSecret, channel.tokenUrl, channel.apiBase])).digest('hex')
  let auth = cache.get(key)
  if (!auth) {
    auth = { token: null, pending: null }
    cache.set(key, auth)
    while (cache.size > 16) cache.delete(cache.keys().next().value)
  }
  return auth
}

async function getQqbotAccessToken(channel, timeoutMs, fetchImpl, auth) {
  if (auth.token && auth.token.expiresAt > Date.now()) return auth.token
  if (!channel.tokenUrl || !channel.appId || !channel.clientSecret) throw new Error('QQ 官方 Bot 缺少 tokenUrl、appId 或 clientSecret')
  if (!auth.pending) {
    auth.pending = (async () => {
      const data = await noticeRequest(channel.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appId: channel.appId, clientSecret: channel.clientSecret }),
      }, { timeoutMs, fetchImpl })
      if (typeof data?.access_token !== 'string' || !data.access_token) throw new NoticeHttpError('QQ 官方 Bot 没有返回 access_token')
      const ttl = Number(data.expires_in)
      const seconds = Number.isFinite(ttl) && ttl > 0 ? Math.min(ttl, 86400) : 60
      return auth.token = { value: data.access_token, expiresAt: Date.now() + seconds * 900 }
    })().finally(() => { auth.pending = null })
  }
  return auth.pending
}

async function sendQqbot({ channel, message, timeoutMs, fetchImpl, auth, deliveries }) {
  const base = trustedNoticeUrl(channel.apiBase).href.replace(/\/+$/, '')
  const targets = [
    ['user', channel.openId, 'users'], ['group', channel.groupOpenId, 'groups'],
  ].filter(([, id]) => id)
  if (!targets.length) throw new Error('QQ 官方 Bot 缺少 C2C OpenID 或群 OpenID')
  for (const [target, id, path] of targets) {
    const delivery = deliveries[target] ||= { ok: false, attempts: 0 }
    if (delivery.ok || delivery.terminal) continue
    const send = async (token) => {
      delivery.attempts++
      try {
        const data = await noticeRequest(`${base}/v2/${path}/${encodeURIComponent(id)}/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `QQBot ${token.value}` },
          body: JSON.stringify({ msg_type: 0, content: message }),
        }, { timeoutMs, fetchImpl })
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          throw new NoticeHttpError('QQ 官方 Bot 返回无效回执', undefined, { unknown: true })
        }
        if ([data.code, data.errcode].some(code => code != null && code !== '' && String(code) !== '0')) {
          throw new NoticeHttpError('QQ 官方 Bot 拒绝发送')
        }
      } catch (error) {
        if (error.unknown) delivery.unknown = true
        throw error
      }
    }
    try {
      const token = await getQqbotAccessToken(channel, timeoutMs, fetchImpl, auth)
      try { await send(token) } catch (error) {
        if (error.status !== 401) throw error
        if (auth.token === token) auth.token = null
        if (delivery.refreshed) throw error
        delivery.refreshed = true
        const refreshed = await getQqbotAccessToken(channel, timeoutMs, fetchImpl, auth)
        try { await send(refreshed) } catch (nextError) {
          if (nextError.status === 401 && auth.token === refreshed) auth.token = null
          throw nextError
        }
      }
      delivery.ok = true
      delete delivery.error
    } catch (error) {
      delivery.error = delivery.unknown ? `送达状态未知，不自动重发（${error.message}）` : error.message
      delivery.terminal = delivery.unknown || (error.status === 401 && delivery.refreshed === true)
    }
  }
  const failed = Object.entries(deliveries).filter(([, result]) => !result.ok)
  if (failed.length) throw new NoticeHttpError(failed.map(([target, r]) => `${target === 'user' ? '单聊' : '群聊'}：${r.error}`).join('；'))
}

const BUILTIN_CHANNELS = { telegram: sendTelegram, webhook: sendWebhook, qqbot: sendQqbot }

function externalInstance(event) {
  if (!/^(?:https?|wss?):/i.test(event.instance)) return event.instance
  try { return new URL(event.instance).origin }
  catch { return event.gateway || 'QQ 网关' }
}

export function createQQDisconnectNotifier({
  getConfig,
  log = console,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  sleep = sleepDefault,
  uuid = randomUUID,
  channels = {},
} = {}) {
  const senders = new Map([...Object.entries(BUILTIN_CHANNELS), ...Object.entries(channels || {})])
  const seen = new Map()
  const qqbotAuth = new Map()

  function isDuplicate(cfg, event) {
    // 按实例 + 账号 + 状态去重（不带原因/detail）：心跳超时触发后紧随的 WS close
    // 不应再发第二条；同一窗口内同一账号的重复断开也只通知一次。
    const key = ['disconnect', event.instance, event.account].join('|')
    const until = seen.get(key)
    if (until && until > event.at) return true
    seen.set(key, event.at + cfg.dedupeWindowSec * 1000)
    if (seen.size > 500) {
      for (const [k, exp] of seen) if (exp <= event.at) seen.delete(k)
      while (seen.size > 500) seen.delete(seen.keys().next().value)
    }
    return false
  }

  async function sendWithRetry(name, channel, message, event, { draft = false } = {}) {
    const sender = senders.get(name)
    if (!sender) {
      log.warn?.(`[qq-disconnect] 渠道「${name}」没有发送器，已跳过`)
      return { ok: false, attempts: 0, error: 'no-sender' }
    }
    const deliveries = sender === sendQqbot ? {} : null
    const auth = deliveries ? qqbotAuthFor(draft ? new Map() : qqbotAuth, channel) : undefined
    const reported = () => deliveries ? { targets: Object.fromEntries(Object.entries(deliveries).map(([name, { ok, attempts, error, unknown }]) => [name, { ok, attempts, ...(error ? { error } : {}), ...(unknown ? { unknown } : {}) }])) } : {}
    const attempts = channel.retries + 1
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        await sender({ channel, message, event, timeoutMs: channel.timeoutMs, fetchImpl, auth, deliveries })
        log.info?.(`[qq-disconnect] ${name} 通知已发送（第 ${attempt} 次尝试）`)
        return { ok: true, attempts: attempt, ...reported() }
      } catch (error) {
        const message = String(error?.message || error)
        const targets = deliveries && Object.values(deliveries)
        if (attempt === attempts || (targets?.length && targets.every(r => r.ok || r.terminal))) {
          log.error?.(`[qq-disconnect] ${name} 通知最终失败（共 ${attempt} 次）：${message}`)
          return { ok: false, attempts: attempt, error: message, ...reported() }
        }
        const delay = channel.retryDelayMs * attempt
        log.warn?.(`[qq-disconnect] ${name} 第 ${attempt} 次发送失败，${delay}ms 后重试：${message}`)
        if (delay > 0) await sleep(delay)
      }
    }
  }

  async function notify(input = {}) {
    const raw = typeof getConfig === 'function' ? getConfig() : getConfig
    const cfg = normalizeNoticeConfig(raw?.qqDisconnectNotice)
    const enabled = isDisconnectNoticeEnabled(cfg)
    const at = Number(now())
    const state = asString(input.state, 40)
    const detail = asString(input.detail, 500)
    const reason = input.reason || classifyDisconnect(state, detail)
    const event = {
      id: input.id || uuid(),
      at,
      time: formatTime(at),
      state,
      detail,
      reason,
      reasonText: REASON_TEXT[reason] || reason,
      account: asString(input.account, 80),
      instance: asString(input.instance, 500),
      gateway: asString(input.gateway, 40),
    }
    if (!enabled) return { ok: true, skipped: 'disabled', eventId: event.id }
    if (isDuplicate(cfg, event)) return { ok: true, skipped: 'deduped', eventId: event.id }

    const vars = { ...event, reasonCode: event.reason, reason: event.reasonText }
    const active = Object.entries(cfg.channels).filter(([, channel]) => channel.enabled)
    if (!active.length) {
      log.warn?.('[qq-disconnect] 通知已启用，但没有启用的渠道')
      return { ok: false, skipped: 'no-channel', eventId: event.id }
    }
    const entries = await Promise.all(active.map(async ([name, channel]) => {
      const channelVars = name === 'telegram' || name === 'qqbot' ? { ...vars, instance: externalInstance(event) } : vars
      const text = renderTemplate(channel.template || cfg.template || DEFAULT_TEMPLATE, channelVars)
      return [name, await sendWithRetry(name, channel, text, event)]
    }))
    return { ok: entries.some(([, result]) => result.ok), eventId: event.id, results: Object.fromEntries(entries) }
  }

  // 面板「发送测试」：绕过总开关和渠道 enabled，直接用当前草稿配置发一条测试消息。
  async function testChannel(name, rawNotice = null, input = {}) {
    const raw = rawNotice?.qqDisconnectNotice || rawNotice || (typeof getConfig === 'function' ? getConfig()?.qqDisconnectNotice : null)
    const cfg = normalizeNoticeConfig(raw || {})
    const channel = cfg.channels[name]
    if (!channel) return { ok: false, channel: name, attempts: 0, error: `未知通知渠道：${name}` }
    const at = Number(now())
    const event = {
      id: uuid(),
      at,
      time: formatTime(at),
      state: 'test',
      detail: asString(input.detail, 500) || 'manual test',
      reason: 'manual_test',
      reasonText: '手工测试',
      account: asString(input.account, 80),
      instance: asString(input.instance, 500) || '面板手动测试',
      gateway: asString(input.gateway, 40),
    }
    const vars = { ...event, reasonCode: event.reason, reason: event.reasonText }
    const channelVars = name === 'telegram' || name === 'qqbot' ? { ...vars, instance: externalInstance(event) } : vars
    const message = renderTemplate(channel.template || cfg.template || DEFAULT_TEMPLATE, channelVars)
    const result = await sendWithRetry(name, channel, message, event, { draft: true })
    return { ...result, channel: name }
  }

  function registerChannel(name, sender) {
    const key = String(name || '').trim()
    if (!key || typeof sender !== 'function') throw new Error('registerChannel 需要 name 和发送函数')
    senders.set(key, sender)
    return () => senders.delete(key)
  }

  return { notify, testChannel, registerChannel, _senders: senders, _config: normalizeNoticeConfig }
}
