// QQ 空间 Web API 客户端。
//
// ws-plugin / ICQQ 这条路没有 SnowLuma 的 QZone 扩展 action，但 OneBot 的
// get_credentials / get_cookies / get_csrf_token 能拿到登录 Cookie。这里用
// QZone 自己的 Web CGI 实现 aurabot 需要的那组 action，避免依赖协议端实现。
//
// 参考：
// - SnowLuma packages/protocol/src/web/qzone.ts（QZone CGI 参数、响应映射）
// - aly 的 yenai-plugin/model/api/QQApi.js（ICQQ 下 Bot.cookies + bkn 的用法）
//
// 速率控制：所有请求走同一个进程级间隔（默认 1.5s）；写操作不并发。QZone 的
// 风控主要看短时间内的连续请求，给每次请求留出间隔比“失败后重试”更稳。

import { setTimeout as sleep } from 'node:timers/promises'

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
const DEFAULT_TIMEOUT_MS = 20_000
const CREDENTIAL_TTL_MS = 5 * 60_000
const DEFAULT_MIN_INTERVAL_MS = 1_500

export const QZONE_ACTIONS = new Set([
  'send_qzone_msg',
  'delete_qzone_msg',
  'get_qzone_msg_list',
  'get_qzone_msg_detail',
  'get_qzone_feeds',
  'like_qzone',
  'unlike_qzone',
  'comment_qzone',
])

let lastNetworkAt = 0
let networkTail = Promise.resolve()

function cookieJar(input) {
  const out = {}
  if (!input) return out
  if (typeof input === 'object' && !Array.isArray(input)) {
    for (const [key, value] of Object.entries(input)) if (value != null) out[String(key).trim()] = String(value).trim()
    return out
  }
  for (const part of String(input).split(';')) {
    const at = part.indexOf('=')
    if (at <= 0) continue
    out[part.slice(0, at).trim()] = part.slice(at + 1).trim()
  }
  return out
}

function cookieHeader(jar) {
  return Object.entries(jar).map(([key, value]) => `${key}=${value}`).join('; ')
}

function bknFromJar(jar) {
  const skey = jar.p_skey || jar.skey || ''
  let hash = 5381
  for (let i = 0; i < skey.length; i++) hash += (hash << 5) + skey.charCodeAt(i)
  return String(hash & 2147483647)
}

function normalizeUin(value) {
  return String(value || '').replace(/^o/i, '').replace(/\D/g, '')
}

function jsonFromBody(text) {
  const source = String(text || '').trim()
  try {
    const start = source.indexOf('{')
    const end = source.lastIndexOf('}')
    if (start !== -1 && end > start) return JSON.parse(source.slice(start, end + 1))
  } catch {}
  // 有些 QZone CGI 会包一层 frameElement.callback(...)；再尝试一次从最后一个
  // callback 参数里取对象。
  const backStart = source.lastIndexOf('back(')
  if (backStart !== -1) {
    const callEnd = source.indexOf(');', backStart)
    if (callEnd !== -1) {
      const inner = source.slice(backStart + 5, callEnd).trim()
      const start = inner.indexOf('{')
      const end = inner.lastIndexOf('}')
      if (start !== -1 && end > start) return JSON.parse(inner.slice(start, end + 1))
    }
  }
  throw new Error(`QZone 响应不是 JSON：${source.slice(0, 120)}`)
}

/**
 * feeds3_html_more 返回的是浏览器 eval 用的 JS 对象字面量（无引号 key、单引号、
 * \xNN 转义、undefined），不是 JSON。这里按数据处理，不执行远程代码。
 */
function parseJsLiteral(source) {
  let i = 0
  const n = source.length
  const isSpace = (char) => char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\f' || char === '\v'

  function skip() {
    while (i < n && isSpace(source[i])) i++
  }

  function readString(quote) {
    i++
    let out = ''
    while (i < n) {
      const char = source[i]
      if (char === '\\') {
        const next = source[i + 1]
        if (next === 'x') {
          out += String.fromCharCode(parseInt(source.slice(i + 2, i + 4), 16))
          i += 4
          continue
        }
        if (next === 'u') {
          out += String.fromCharCode(parseInt(source.slice(i + 2, i + 6), 16))
          i += 6
          continue
        }
        const simple = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' }
        out += next !== undefined ? (simple[next] ?? next) : ''
        i += 2
        continue
      }
      if (char === quote) {
        i++
        return out
      }
      out += char
      i++
    }
    throw new Error('QZone feeds 字符串未结束')
  }

  function readKey() {
    skip()
    if (source[i] === '"' || source[i] === "'") return readString(source[i])
    let key = ''
    while (i < n && /[A-Za-z0-9_$]/.test(source[i])) key += source[i++]
    if (!key) throw new Error('QZone feeds 缺少对象 key')
    return key
  }

  function readObject() {
    i++
    const out = {}
    skip()
    if (source[i] === '}') {
      i++
      return out
    }
    for (;;) {
      const key = readKey()
      skip()
      if (source[i] !== ':') throw new Error('QZone feeds 缺少冒号')
      i++
      const value = readValue()
      if (key !== '__proto__') out[key] = value
      skip()
      if (source[i] === ',') {
        i++
        skip()
        if (source[i] === '}') {
          i++
          return out
        }
        continue
      }
      if (source[i] === '}') {
        i++
        return out
      }
      throw new Error('QZone feeds 对象分隔符错误')
    }
  }

  function readArray() {
    i++
    const out = []
    skip()
    if (source[i] === ']') {
      i++
      return out
    }
    for (;;) {
      out.push(readValue())
      skip()
      if (source[i] === ',') {
        i++
        skip()
        if (source[i] === ']') {
          i++
          return out
        }
        continue
      }
      if (source[i] === ']') {
        i++
        return out
      }
      throw new Error('QZone feeds 数组分隔符错误')
    }
  }

  function readValue() {
    skip()
    const char = source[i]
    if (char === undefined) throw new Error('QZone feeds 意外结束')
    if (char === '{') return readObject()
    if (char === '[') return readArray()
    if (char === '"' || char === "'") return readString(char)
    let token = ''
    while (i < n && !/[,}\]:\s]/.test(source[i])) token += source[i++]
    if (token === 'true') return true
    if (token === 'false') return false
    if (token === 'null') return null
    if (token === 'undefined') return undefined
    if (token !== '' && !Number.isNaN(Number(token))) return Number(token)
    throw new Error(`QZone feeds 未知 token：${token.slice(0, 20)}`)
  }

  const start = source.indexOf('{')
  if (start === -1) throw new Error('QZone feeds 响应不是对象')
  i = start
  return readValue()
}

function positiveInt(value, fallback, max = 100) {
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n) || n < 1) return fallback
  return Math.min(n, max)
}

function checkResponse(data, what) {
  if (typeof data?.code === 'number' && data.code !== 0) {
    throw new Error(`qzone ${what} failed: code=${data.code} ${data.message || data.msg || ''}`.trim())
  }
  if (typeof data?.subcode === 'number' && data.subcode !== 0) {
    throw new Error(`qzone ${what} failed: subcode=${data.subcode} ${data.message || data.msg || ''}`.trim())
  }
}

function mapComment(item) {
  if (!item || typeof item !== 'object') throw new Error('QZone 评论结构异常')
  const id = item.tid ?? item.comment_id
  if (id === undefined || id === null || String(id) === '') throw new Error('QZone 评论缺少 id')
  return {
    comment_id: String(id),
    uin: Number(item.uin || 0),
    name: String(item.name || ''),
    time: Number(item.create_time ?? item.time ?? 0),
    content: String(item.content || ''),
  }
}

function mapDetail(data) {
  const comments = Array.isArray(data.commentlist) ? data.commentlist : []
  return {
    tid: String(data.tid || ''),
    content: String(data.content || ''),
    comment_num: Number(data.cmtnum ?? comments.length ?? 0),
    comments: comments.map((item) => {
      const comment = mapComment(item)
      const replies = Array.isArray(item.list_3) ? item.list_3 : []
      return {
        ...comment,
        replies: replies.map((reply) => ({
          ...mapComment(reply),
          parent_comment_id: comment.comment_id,
          parent_comment_uin: comment.uin,
        })),
      }
    }),
  }
}

function mapMsgList(data) {
  const list = Array.isArray(data.msglist) ? data.msglist : null
  if (!list) throw new Error('QZone 说说列表结构异常')
  return {
    total: Number(data.total ?? list.length),
    msglist: list.map((item) => ({
      tid: String(item.tid || ''),
      content: String(item.content || ''),
      time: Number(item.created_time ?? 0),
      comment_num: Number(item.cmtnum ?? 0),
      is_private: Number(item.secret ?? 0) !== 0,
      images: (Array.isArray(item.pic) ? item.pic : [])
        .map((pic) => pic?.url3 || pic?.url2 || pic?.url1 || pic?.smallurl)
        .filter(Boolean),
    })),
  }
}

function mapFeeds(data) {
  const list = data?.data?.data
  if (!Array.isArray(list)) throw new Error('QZone 好友动态结构异常')
  return {
    feeds: list.filter((item) => item && typeof item === 'object').map((item) => ({
      uin: Number(item.uin || 0),
      nickname: String(item.nickname || ''),
      time: Number(item.abstime || 0),
      appid: Number(item.appid || 0),
      key: String(item.key || item.feedskey || ''),
      html: String(item.html || ''),
    })),
    has_more: Boolean(data?.data?.main?.hasMoreFeeds ?? data?.data?.hasmore),
    next_cursor: null,
  }
}

export function createQzoneClient({
  onebot,
  log = console,
  fetchImpl = (...args) => globalThis.fetch(...args),
  sleepImpl = sleep,
  minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
} = {}) {
  if (!onebot?.call) throw new Error('createQzoneClient 需要 onebot')
  let cache = null

  async function credential() {
    if (cache && Date.now() - cache.at < CREDENTIAL_TTL_MS) return cache
    let data
    try {
      data = await onebot.call('get_credentials', { domain: 'qzone.qq.com' }, { timeoutMs: 15_000 })
    } catch (error) {
      log?.warn?.('QZone 取凭据失败，尝试 get_cookies/get_csrf_token：', error.message)
      const cookieResult = await onebot.call('get_cookies', { domain: 'qzone.qq.com' }, { timeoutMs: 15_000 })
      const tokenResult = await onebot.call('get_csrf_token', {}, { timeoutMs: 15_000 })
      data = {
        cookies: cookieResult?.cookies ?? cookieResult,
        token: tokenResult?.token ?? tokenResult?.csrf_token ?? tokenResult,
      }
    }
    const jar = cookieJar(data?.cookies)
    const uin = normalizeUin(jar.uin || data?.uin)
    if (!uin) throw new Error('QZone 凭据缺少 uin')
    if (!jar.p_skey && !jar.skey) throw new Error('QZone 凭据缺少 p_skey/skey')
    cache = {
      at: Date.now(),
      jar,
      uin,
      cookie: cookieHeader(jar),
      bkn: bknFromJar(jar),
    }
    return cache
  }

  async function requestText(url, { method = 'GET', body, referer, headers = {} } = {}) {
    const cred = await credential()
    const request = networkTail.then(async () => {
      const wait = minIntervalMs - (Date.now() - lastNetworkAt)
      if (wait > 0) await sleepImpl(wait)
      lastNetworkAt = Date.now()
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS)
      try {
        const response = await fetchImpl(url, {
          method,
          headers: {
            Cookie: cred.cookie,
            'User-Agent': USER_AGENT,
            ...(referer ? { Referer: referer } : {}),
            ...headers,
          },
          body,
          signal: controller.signal,
        })
        const text = await response.text()
        if (!response.ok) throw new Error(`QZone HTTP ${response.status}: ${text.slice(0, 200)}`)
        return text
      } catch (error) {
        if (error?.name === 'AbortError') throw new Error('QZone 请求超时')
        throw error
      } finally {
        clearTimeout(timer)
        await sleepImpl(350)
      }
    })
    networkTail = request.then(() => {}, () => {})
    return request
  }

  async function getList(params = {}) {
    const cred = await credential()
    const uin = normalizeUin(params.target_uin || cred.uin)
    const num = positiveInt(params.num, 20, 50)
    const pos = Math.max(0, Number(params.pos) || 0)
    const common = {
      uin,
      ftype: '0',
      sort: '0',
      pos: String(pos),
      num: String(num),
      replynum: '100',
      g_tk: cred.bkn,
      code_version: '1',
      format: 'jsonp',
      callback: '_preloadCallback',
      need_private_comment: '1',
    }
    let text = await requestText(`https://h5.qzone.qq.com/proxy/domain/taotao.qzone.qq.com/cgi-bin/emotion_cgi_msglist_v6?${new URLSearchParams(common)}`, { referer: `https://user.qzone.qq.com/${uin}` })
    let data = jsonFromBody(text)
    if (data.code === -10000) {
      await sleepImpl(2_500)
      const fallback = { ...common, format: 'json' }
      delete fallback.callback
      text = await requestText(`https://user.qzone.qq.com/proxy/domain/taotao.qq.com/cgi-bin/emotion_cgi_msglist_v6?${new URLSearchParams(fallback)}`, { referer: `https://user.qzone.qq.com/${uin}` })
      data = jsonFromBody(text)
    }
    checkResponse(data, 'msglist')
    return mapMsgList(data)
  }

  async function getDetail(params = {}) {
    const cred = await credential()
    const uin = normalizeUin(params.target_uin || cred.uin)
    const tid = String(params.tid || '').trim()
    if (!tid) throw new Error('get_qzone_msg_detail 缺少 tid')
    const query = {
      tid,
      uin,
      t1_source: '1',
      not_trunc_con: '1',
      need_right: '1',
      not_adapt_outpic: '1',
      g_tk: cred.bkn,
      pos: String(Math.max(0, Number(params.pos) || 0)),
      num: String(positiveInt(params.num, 20, 50)),
    }
    const text = await requestText(`https://h5.qzone.qq.com/proxy/domain/taotao.qq.com/cgi-bin/emotion_cgi_msgdetail_v6?${new URLSearchParams(query)}`, { referer: `https://user.qzone.qq.com/${uin}` })
    const data = jsonFromBody(text)
    checkResponse(data, 'msgdetail')
    if (String(data.tid || '') !== tid) throw new Error('QZone 返回的 tid 与请求不一致')
    return mapDetail(data)
  }

  async function getFeeds(params = {}) {
    const cred = await credential()
    const count = positiveInt(params.count, 15, 50)
    const query = {
      uin: cred.uin,
      scope: '0',
      view: '1',
      gid: '',
      flag: '1',
      filter: 'all',
      applist: 'all',
      refresh: '0',
      firstGetGroup: '0',
      mixnocache: '0',
      scene: '0',
      sidomain: 'qzonestyle.gtimg.cn',
      count: String(count),
      g_tk: cred.bkn,
      callback: '_preloadCallback',
      format: 'jsonp',
      useutf8: '1',
      outputhtmlfeed: '1',
      usertime: String(Date.now()),
      rd: String(Math.random()),
      windowId: String(Math.random()),
    }
    const text = await requestText(`https://h5.qzone.qq.com/proxy/domain/ic2.qzone.qq.com/cgi-bin/feeds/feeds3_html_more?${new URLSearchParams(query)}`)
    const data = parseJsLiteral(text)
    checkResponse(data, 'feeds')
    return mapFeeds(data)
  }

  function ugcRight(value) {
    const n = Number(value ?? 1)
    if (![1, 4, 16, 64, 128].includes(n)) throw new Error('ugc_right 只能是 1/4/16/64/128')
    return n
  }

  function targetUins(value) {
    if (Array.isArray(value)) return value.map((x) => String(x).trim()).filter(Boolean).join('|')
    return String(value || '').trim()
  }

  async function uploadImage(cred, base64, hostUin) {
    let image = String(base64 || '').trim()
    if (/^base64:\/\//i.test(image)) image = image.slice(9).trim()
    if (/^data:/i.test(image)) image = image.slice(image.indexOf(',') + 1)
    image = image.replace(/\s/g, '')
    if (!image) throw new Error('QZone 图片为空')
    // base64 约 4/3 原始大小；限制在 12MB 左右，避免一次请求把进程内存顶满。
    if (image.length * 0.75 > 12 * 1024 * 1024) throw new Error('QZone 图片超过 12MB，已跳过')
    const body = new URLSearchParams({
      filename: 'filename',
      uin: hostUin,
      skey: cred.jar.skey || '',
      zzpaneluin: hostUin,
      p_uin: hostUin,
      p_skey: cred.jar.p_skey || '',
      uploadtype: '1',
      albumtype: '7',
      exttype: '0',
      refer: 'shuoshuo',
      output_type: 'jsonhtml',
      charset: 'utf-8',
      output_charset: 'utf-8',
      upload_hd: '1',
      hd_width: '2048',
      hd_height: '10000',
      hd_quality: '96',
      backUrls: `http://upbak.photo.qzone.qq.com/cgi-bin/upload/cgi_upload_image,http://119.147.64.75/cgi-bin/upload/cgi_upload_image&url=https://up.qzone.qq.com/cgi-bin/upload/cgi_upload_image?g_tk=${cred.bkn}`,
      base64: '1',
      jsonhtml_callback: 'callback',
      picfile: image,
      qzreferrer: `https://user.qzone.qq.com/${hostUin}/main`,
    }).toString()
    const text = await requestText(`https://up.qzone.qq.com/cgi-bin/upload/cgi_upload_image?g_tk=${cred.bkn}`, {
      method: 'POST',
      body,
      referer: `https://user.qzone.qq.com/${hostUin}/main`,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    })
    const data = jsonFromBody(text)
    checkResponse(data, 'upload')
    const info = data.data
    if (!info?.albumid || !info?.lloc || !info?.url) throw new Error('QZone 图片上传响应缺少必要字段')
    const { albumid, lloc, url, type = 0, height = 0, width = 0 } = info
    return { richval: `,${albumid},${lloc},${lloc},${type},${height},${width},,${height},${width}`, url }
  }

  async function sendMessage(params = {}) {
    const cred = await credential()
    const content = String(params.content || '').trim()
    if (!content) throw new Error('send_qzone_msg 内容为空')
    const right = ugcRight(params.ugc_right)
    const targets = targetUins(params.target_uins)
    const images = Array.isArray(params.images) ? params.images : []
    const richvals = []
    for (const image of images) {
      const uploaded = await uploadImage(cred, image, cred.uin)
      richvals.push(uploaded.richval)
    }
    const body = new URLSearchParams({
      syn_tweet_verson: '1',
      paramstr: '1',
      pic_template: '',
      richtype: richvals.length ? '1' : '',
      richval: richvals.join('\t'),
      special_url: '',
      subrichtype: '',
      con: content,
      feedversion: '1',
      ver: '1',
      ugc_right: String(right),
      to_sign: '0',
      who: '1',
      hostuin: cred.uin,
      code_version: '1',
      format: 'json',
      qzreferrer: `https://user.qzone.qq.com/${cred.uin}`,
    })
    if ((right === 16 || right === 128) && targets) body.set('allow_uins', targets)
    const text = await requestText(`https://h5.qzone.qq.com/proxy/domain/taotao.qzone.qq.com/cgi-bin/emotion_cgi_publish_v6?g_tk=${cred.bkn}`, {
      method: 'POST',
      body: body.toString(),
      referer: `https://user.qzone.qq.com/${cred.uin}`,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    })
    const data = jsonFromBody(text)
    checkResponse(data, 'publish')
    const tid = data.t1_tid ?? data.tid
    if (!tid) throw new Error('发表说说失败：响应缺少 tid')
    return { tid: String(tid), time: Number(data.t1_time ?? data.now ?? 0) }
  }

  async function deleteMessage(params = {}) {
    const cred = await credential()
    const tid = String(params.tid || '').trim()
    if (!tid) throw new Error('delete_qzone_msg 缺少 tid')
    const body = new URLSearchParams({
      hostuin: cred.uin,
      tid,
      t1_source: '1',
      code_version: '1',
      format: 'fs',
      qzreferrer: `https://user.qzone.qq.com/${cred.uin}`,
    }).toString()
    const text = await requestText(`https://h5.qzone.qq.com/proxy/domain/taotao.qzone.qq.com/cgi-bin/emotion_cgi_delete_v6?g_tk=${cred.bkn}`, {
      method: 'POST',
      body,
      referer: `https://user.qzone.qq.com/${cred.uin}`,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    })
    checkResponse(jsonFromBody(text), 'delete')
    return {}
  }

  async function likeMessage(params = {}, like = true) {
    const cred = await credential()
    const tid = String(params.tid || '').trim()
    if (!tid) throw new Error(`${like ? 'like_qzone' : 'unlike_qzone'} 缺少 tid`)
    const target = normalizeUin(params.target_uin || cred.uin)
    const unikey = `http://user.qzone.qq.com/${target}/mood/${tid}`
    const body = new URLSearchParams({
      qzreferrer: `https://user.qzone.qq.com/${cred.uin}`,
      opuin: cred.uin,
      unikey,
      curkey: unikey,
      appid: '311',
      typeid: '0',
      abstime: String(Number(params.abstime) || 0),
      fid: tid,
      from: '1',
      active: '0',
      fupdate: '1',
      format: 'json',
    }).toString()
    const cgi = like ? 'internal_dolike_app' : 'internal_unlike_app'
    const text = await requestText(`https://h5.qzone.qq.com/proxy/domain/w.qzone.qq.com/cgi-bin/likes/${cgi}?g_tk=${cred.bkn}`, {
      method: 'POST',
      body,
      referer: `https://user.qzone.qq.com/${cred.uin}`,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    })
    checkResponse(jsonFromBody(text), like ? 'like' : 'unlike')
    return {}
  }

  async function commentMessage(params = {}) {
    const cred = await credential()
    const tid = String(params.tid || '').trim()
    const content = String(params.content || '').trim()
    if (!tid || !content) throw new Error('comment_qzone 缺少 tid 或 content')
    const host = normalizeUin(params.target_uin || cred.uin)
    const body = new URLSearchParams({
      qzreferrer: `https://user.qzone.qq.com/${cred.uin}`,
      inCharset: 'utf-8',
      outCharset: 'utf-8',
      hostUin: host,
      format: 'json',
      ref: 'feeds',
      topicId: `${host}_${tid}__1`,
      feedsType: '100',
      private: '0',
      paramstr: '1',
      richtype: '',
      richval: '',
      isSignIn: '',
      uin: cred.uin,
      content,
      plat: 'qzone',
      source: 'ic',
      platformid: '52',
    }).toString()
    const text = await requestText(`https://h5.qzone.qq.com/proxy/domain/taotao.qzone.qq.com/cgi-bin/emotion_cgi_re_feeds?g_tk=${cred.bkn}`, {
      method: 'POST',
      body,
      referer: `https://user.qzone.qq.com/${cred.uin}`,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    })
    const data = jsonFromBody(text)
    checkResponse(data, 'comment')
    return { comment_id: data.commentid ?? data.commentId ? String(data.commentid ?? data.commentId) : '' }
  }

  async function call(action, params = {}) {
    switch (action) {
      case 'get_qzone_msg_list': return getList(params)
      case 'get_qzone_msg_detail': return getDetail(params)
      case 'get_qzone_feeds': return getFeeds(params)
      case 'send_qzone_msg': return sendMessage(params)
      case 'delete_qzone_msg': return deleteMessage(params)
      case 'like_qzone': return likeMessage(params, true)
      case 'unlike_qzone': return likeMessage(params, false)
      case 'comment_qzone': return commentMessage(params)
      default: throw new Error(`未实现的 QZone action：${action}`)
    }
  }

  return { call, credential }
}

/** 兼容模式开启时才在本地处理 QZone action；否则原样走网关，不跨路重试。 */
export function createQzoneOneBot({ onebot, getConfig, log, ...options } = {}) {
  const client = createQzoneClient({ onebot, log, ...options })
  return {
    call(action, params, callOptions) {
      if (QZONE_ACTIONS.has(action) && getConfig?.()?.diary?.qzoneWebCompat === true) return client.call(action, params)
      return onebot.call(action, params, callOptions)
    },
    credential: client.credential,
  }
}
