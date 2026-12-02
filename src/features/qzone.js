// QQ 空间：发说说 + 空间日记（每天 N 次，时间窗里随机，结合当天聊天）。

import { dataDir, readJson, writeJson } from '../core/store.js'
import { fetchImage } from '../core/net.js'
import { windowMinutes } from '../core/time-window.js'
import { resolveAudience } from './qzone-audience.js'
import { cleanOutboundText } from '../chat/reply.js'
import { createQzoneOneBot } from '../adapters/qq/qzone-web.js'

const toMin = (hhmm) => {
  const [h, m] = String(hhmm).split(':').map(Number)
  return h * 60 + m
}
const dayKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const CLOCK_RE = /^(?:0[0-5]:[0-5]\d|06:00)$/
const clockMin = (hhmm, fallback = 0) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ''))
  if (!m) return fallback
  const value = Number(m[1]) * 60 + Number(m[2])
  return value >= 0 && value <= 1440 ? value : fallback
}
const safeDayStart = (value) => CLOCK_RE.test(String(value || '')) ? String(value) : '04:00'

/** 日记日：凌晨 dayStart 前仍属于前一天。 */
export function diaryDayKey(at = new Date(), dayStart = '04:00') {
  const d = new Date(at)
  const start = clockMin(safeDayStart(dayStart))
  if (d.getHours() * 60 + d.getMinutes() < start) d.setDate(d.getDate() - 1)
  return dayKey(d)
}

/** 当前日记日的起止（本地时间）。 */
export function diaryDayRange(at = new Date(), dayStart = '04:00') {
  const d = new Date(at)
  const start = clockMin(safeDayStart(dayStart))
  const begin = new Date(d)
  begin.setHours(0, 0, 0, 0)
  if (d.getHours() * 60 + d.getMinutes() < start) begin.setDate(begin.getDate() - 1)
  begin.setMinutes(start)
  const end = new Date(begin)
  end.setDate(end.getDate() + 1)
  return { begin, end, key: dayKey(begin) }
}

/** 在日记日内的逻辑分钟：04:00 -> 0，次日 03:59 -> 1439。 */
const logicalMinute = (at, dayStart) => {
  const d = new Date(at)
  return (d.getHours() * 60 + d.getMinutes() - clockMin(safeDayStart(dayStart)) + 1440) % 1440
}

const clockLabel = (logical, dayStart) => {
  const minute = (logical + clockMin(safeDayStart(dayStart))) % 1440
  return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`
}

/** 给某一天排日记时间：窗口内随机 n 个时刻，两两间隔 ≥ gap 分钟。纯函数（rand 可注入）。
 * 返回值按日记日起点换算成逻辑分钟；dayStart 省略时与旧版自然日一致。 */
export function planDiaryTimes({ timesPerDay, windowStart, windowEnd, minGapMinutes, dayStart = '00:00' }, rand = Math.random) {
  const base = clockMin(safeDayStart(dayStart))
  const toLogical = (hhmm) => (clockMin(hhmm) - base + 1440) % 1440
  const a = toLogical(windowStart)
  const b = toLogical(windowEnd)
  const n = Math.max(0, Math.round(timesPerDay))
  // 跨天窗口（如 22:00–02:00）按绕回后的跨度排；from === to 与 proactive-policy 口径一致，视为全天。
  const span = windowMinutes(a, b)
  if (n === 0 || span <= 0) return []
  const gap = Math.min(minGapMinutes, Math.floor(span / Math.max(n, 1)))
  for (let attempt = 0; attempt < 200; attempt++) {
    // 先在「窗口内偏移」上排，保证跨天时两两间隔仍按真实先后算
    const offsets = Array.from({ length: n }, () => Math.floor(rand() * span)).sort((x, y) => x - y)
    if (offsets.every((p, i) => i === 0 || p - offsets[i - 1] >= gap)) {
      return offsets.map((off) => ((a + off) % 1440 + 1440) % 1440).sort((x, y) => x - y)
    }
  }
  // 实在排不开就均分
  return Array.from({ length: n }, (_, i) => Math.floor((span / n) * (i + 0.5)))
    .map((off) => ((a + off) % 1440 + 1440) % 1440).sort((x, y) => x - y)
}

/**
 * 模型偶尔会把这次用的提示词连同聊天片段一起复读进正文（#654：说说正文里出现
 * 「【写空间日记】现在是 …」「今天你在 QQ 上的聊天片段…」「请用你自己的口吻写…」）。
 * 提示词是我们刚拼的，原样还留着，就按整段 → 逐行两种粒度删掉；
 * 模型改了措辞时，再按段落兜底：整段带日记提示词标记的段落一律丢掉。
 */
export function stripPromptLeak(text, parts = []) {
  let out = String(text || '')
  const swallow = (piece) => {
    if (!piece) return
    if (out.includes(piece)) out = out.split(piece).join('')
  }
  for (const part of parts) {
    swallow(String(part || ''))
    for (const line of String(part || '').split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length >= 8) swallow(trimmed)
    }
  }
  const leakMark = /【(写空间日记|空间图文日记)】/
  const blocks = out.split(/\n{2,}/).filter((block) => !leakMark.test(block) && !block.trim().startsWith('今天你在 QQ 上的聊天片段'))
  return blocks.join('\n\n').replace(/\n{3,}/g, '\n\n').trim()
}

export function createQzone({ getConfig, onebot: rawOnebot, hub, log, onDiary, pickImage, composeDiary, now = () => new Date() }) {
  const onebot = createQzoneOneBot({ onebot: rawOnebot, getConfig, log })
  const file = () => dataDir('diary.json')
  const state = () => readJson(file(), () => ({ plan: { day: '', times: [], done: [] }, history: [] }))
  const save = (s) => writeJson(file(), s)
  const currentDate = () => {
    const d = now()
    return d instanceof Date ? new Date(d.getTime()) : new Date(d)
  }
  const dayStartOf = () => safeDayStart(getConfig().diary?.dayStart)
  let busy = false

  async function post(content, { images = [], visibility, beforeSend } = {}) {
    const cfg = getConfig()
    const text = cleanOutboundText(content, { warn: (message) => log.warn(`空间：${message}`) }).trim()
    if (!text) return { ok: false, message: '说说是空的' }
    // 面板定的范围说了算；单次请求只能收窄成「仅自己」，不能扩大。
    let audience
    try { audience = resolveAudience(cfg, visibility) } catch (error) { return { ok: false, message: error.message } }
    if (!cfg.enabled) return { ok: false, message: '总开关关着' }
    if (cfg.dryRun) {
      log.info(`试运行：本来要发说说（${audience.label}）：${text.slice(0, 60)}`)
      return { ok: true, tid: '', dryRun: true, visibility: audience.visibility, label: audience.label, target_uins: audience.target_uins || [] }
    }
    const imgs = []
    const imageIndexes = []
    const maxBytes = cfg.diary?.qzoneWebCompat === true ? 12 * 1024 * 1024 : 1024 * 1024 * 1024
    for (const [index, src] of images.entries()) {
      try {
        imgs.push('base64://' + (await fetchImage(src, { maxBytes })).toString('base64'))
        imageIndexes.push(index)
      } catch (error) {
        log.warn('说说配图读不到，跳过：', error.message)
      }
    }
    try {
      // 下载图片可能花几秒，发布前用最新配置再算一次，免得中途改了范围还按旧的发出去。
      const latest = getConfig()
      audience = resolveAudience(latest, visibility)
      if (!latest.enabled || latest.dryRun) return { ok: false, message: '发布前开关已变化，本次未发布。' }
      beforeSend?.()
      // 说说走 QQ 空间（公开 / 部分好友可见），**不是私聊主人**，所以不进出站门闸：
      // 主动发言策略治理的是「主动私聊当前 owner」这个场景（设计稿 §2 范围），
      // 空间动态不影响主人的私聊体验，也没有「打扰主人几次」的额度概念。
      // 它有自己的开关（qzone.enabled / visibility）和 dryRun，不走 proactive 账本。
      const r = await onebot.call('send_qzone_msg', { content: text, ugc_right: audience.ugc_right, ...(audience.target_uins ? { target_uins: audience.target_uins } : {}), ...(imgs.length ? { images: imgs } : {}) }, { timeoutMs: 60000 })
      const tid = String(r?.tid ?? r?.id ?? r ?? '')
      log.info(`发了一条说说（${audience.label}，tid ${tid || '?'}）`)
      return { ok: true, tid, visibility: audience.visibility, label: audience.label, target_uins: audience.target_uins || [], imageCount: imgs.length, imageIndexes }
    } catch (error) {
      log.warn('发说说失败：', error.message)
      return { ok: false, message: error.message }
    }
  }

  async function remove(tid) {
    tid = String(tid || '').trim()
    if (!tid) throw new Error('缺少说说 ID')
    const result = await onebot.call('delete_qzone_msg', { tid })
    const s = state()
    let changed = false
    for (const entry of s.history) {
      if (String(entry.tid) === tid) {
        entry.deletedAt = Date.now()
        changed = true
      }
    }
    if (changed) save(s)
    return result
  }

  // 空间里的删除不一定经过本插件（手机上删、被系统删），所以定期拿空间列表和本地记录对账。
  // 只有完整读完列表才敢把缺失的记录判成“已删除”，读不全就只返回提示，绝不动数据。
  let syncingHistory = null
  function syncHistory() {
    if (syncingHistory) return syncingHistory
    syncingHistory = (async () => {
      try {
        const startedAt = Date.now()
        const ids = new Set()
        // 只关心开始核对时已有的 tid；找齐就停，不能把「找齐」当成完整扫描。
        const tracked = new Set(state().history.filter((d) => d.tid && d.ok && !d.dryRun && !d.deletedAt).map((d) => String(d.tid)))
        if (!tracked.size) return { ok: true }
        const remaining = new Set(tracked)
        let total = null
        let complete = false
        let pos = 0
        // #70：SnowLuma 单页上限约 30，请求 num=100 会被网关截断成 10 条（num=200 直接 0 条），
        // 再按 100 步进 pos 会错位、读不全。现在按 30 一页、按实际返回条数推进，
        // 并以「没有新 id / 没有新页」作为停止条件，不假设网关一定按请求页大小给。
        const PAGE = 30
        for (let pages = 0; pages < 200; pages++) {
          const page = await onebot.call('get_qzone_msg_list', { pos, num: PAGE }, { timeoutMs: 12000 })
          if (!Array.isArray(page?.msglist) || !Number.isInteger(page.total) || page.total < 0) throw new Error('空间列表格式不完整')
          if (total !== null && total !== page.total) throw new Error('空间列表正在变化，请稍后刷新')
          total = page.total
          let added = 0
          for (const item of page.msglist) {
            if (!item?.tid) throw new Error('空间列表缺少说说 ID')
            const tid = String(item.tid)
            if (!ids.has(tid)) { ids.add(tid); added++ }
            remaining.delete(tid)
          }
          if (ids.size >= total) { complete = true; break }
          if (!remaining.size) break
          // 空页 / 网关反复返回同一页：没有新内容就停，读不完整也不判删除
          if (!page.msglist.length || added === 0) break
          pos += page.msglist.length
        }
        const s = state()
        const checkedAt = Date.now()
        for (const entry of s.history) {
          if (!entry.tid || !entry.ok || entry.dryRun || entry.deletedAt || entry.at > startedAt) continue
          const tid = String(entry.tid)
          if (ids.has(tid)) entry.remoteCheckedAt = checkedAt
          else if (complete && tracked.has(tid)) { entry.deletedAt = checkedAt; entry.deletedSource = 'space-list' }
        }
        save(s)
        return { ok: true, ...(complete || !remaining.size ? {} : { warning: '空间列表未完整读取，未将缺失记录判定为已删除。' }) }
      } catch (error) {
        return { ok: false, warning: '未能核对空间状态：' + error.message + '；保留原有记录。' }
      }
    })().finally(() => { syncingHistory = null })
    return syncingHistory
  }

  function diaryExcerpt(at = currentDate(), maxLines = 60, maxChars = 6000) {
    const range = diaryDayRange(at, dayStartOf())
    const end = at.getTime()
    const days = [...new Set([dayKey(range.begin), dayKey(at)])]
    const rows = []
    for (const day of days) {
      for (const row of hub.chatLogOf(day)) {
        if (row.forgottenAt || String(row.chatId || '').startsWith('system:')) continue
        const t = Number(row.t) || 0
        if (t < range.begin.getTime() || t > end) continue
        rows.push(row)
      }
    }
    rows.sort((a, b) => (Number(a.t) || 0) - (Number(b.t) || 0))
    const lines = []
    let chars = 0
    for (let i = rows.length - 1; i >= 0 && lines.length < maxLines; i--) {
      const row = rows[i]
      const rowAt = new Date(Number(row.t) || 0)
      const sameDay = dayKey(rowAt) === dayKey(at)
      const label = sameDay
        ? rowAt.toTimeString().slice(0, 5)
        : `${String(rowAt.getMonth() + 1).padStart(2, '0')}-${String(rowAt.getDate()).padStart(2, '0')} ${rowAt.toTimeString().slice(0, 5)}`
      const line = `${label} ${row.who === 'bot' ? '我' : row.who}：${row.text}`
      if (chars + line.length > maxChars) break
      lines.unshift(line)
      chars += line.length + 1
    }
    return lines.join('\n')
  }

/** 写一篇并发出去。 */
  async function writeDiary({ visibility, preview = false } = {}) {
    if (busy) return { ok: false, message: '上一篇还在写' }
    busy = true
    try {
      const cfg = getConfig().diary
      // 名单/范围不合法就别让模型白写一篇再失败
      try { resolveAudience(getConfig(), visibility) } catch (error) { return { ok: false, message: error.message } }
      if (cfg.rich?.enabled === true && composeDiary) {
        const draft = await composeDiary({ history: state().history })
        const audience = resolveAudience(getConfig(), visibility)
        const details = { text: draft.text, media: draft.media, warnings: draft.warnings, visibility: audience.visibility, label: audience.label }
        if (preview) return { ok: true, preview: true, ...details }
        draft.beforeSend?.()
        const r = await post(draft.text, { images: draft.images, visibility, beforeSend: draft.beforeSend })
        const s = state()
        s.history.unshift({
          at: Date.now(), text: draft.text, ok: r.ok, tid: r.tid || '', dryRun: Boolean(r.dryRun),
          visibility: r.visibility || audience.visibility, target_uins: r.target_uins || [],
          error: r.ok ? '' : r.message, media: (r.imageIndexes || []).map((index) => draft.media[index]),
          imageCount: r.imageCount || 0, warnings: draft.warnings,
        })
        s.history = s.history.slice(0, 100)
        save(s)
        if (r.ok && !r.dryRun) {
          try { onDiary?.(draft.text) } catch (error) {}
        }
        return { ...details, ...r, images: r.imageCount || 0 }
      }
      const now = currentDate()
      const excerpt = diaryExcerpt(now)
      const promptParts = [
        `【写空间日记】现在是 ${now.getMonth() + 1} 月 ${now.getDate()} 日 ${now.toTimeString().slice(0, 5)}。`,
        excerpt ? `今天你在 QQ 上的聊天片段（「我」是你自己）：\n${excerpt}` : '今天还没怎么聊天。',
        `请用你自己的口吻写一条 QQ 空间说说，第一人称，${cfg.minChars}~${cfg.maxChars} 个字，像真人随手发的动态：可以写今天发生的小事、心情、想吃的白米饭。`,
        '不要分条、不要 |||、不要 <voice>/<sticker> 标记、不要 Markdown、不要加引号，只输出说说正文本身。',
      ]
      const prompt = promptParts.join('\n\n')
      let text = await hub.runSystemTurn('diary', '空间日记', prompt, ...(preview ? [{ noTools: true, key: 'preview' }] : []))
      text = stripPromptLeak(String(text || ''), promptParts).replace(/\|\|\|/g, ' ').replace(/<[^>]+>/g, '').replace(/^["「“]|["」”]$/g, '').trim()
      if (text.length > cfg.maxChars + 20) text = text.slice(0, cfg.maxChars + 20)
      if (!text || text === '[沉默]') return { ok: false, message: '她这次没写出来' }
      // 配图：面板「日记配图」开着时，从今天画的图 / 今天收的表情包里挑一张；挑不到就只发文字
      const images = []
      if (cfg.attachImage !== false) {
        try {
          const img = await pickImage?.()
          if (img) images.push(img)
        } catch (error) { log.warn('日记配图没挑成：', error.message) }
      }
      if (images.length) log.info(`日记配图：${images[0]}`)
      if (preview) {
        const audience = resolveAudience(getConfig(), visibility)
        return { ok: true, preview: true, text, media: [], visibility: audience.visibility, label: audience.label, warnings: ['当前为原有日记流程；预览展示正文，原有配图发布时仍按原规则挑选。'] }
      }
      let r = await post(text, { visibility, images })
      // 配图发不出去（比如空间不认这张图）不能把整篇日记憋回去：退回只发文字，日记照发
      if (!r.ok && images.length) {
        log.warn('日记配图没发成，改成只发文字：', r.message)
        images.length = 0
        r = await post(text, { visibility })
      }
      const s = state()
      s.history.unshift({ at: Date.now(), text, ok: r.ok, tid: r.tid || '', dryRun: Boolean(r.dryRun), visibility: r.visibility || visibility || cfg.visibility, target_uins: r.target_uins || [], error: r.ok ? '' : r.message })
      s.history = s.history.slice(0, 100)
      save(s)
      if (r.ok && !r.dryRun) {
        try { onDiary?.(text) } catch (error) {}
      }
      return { ...r, text, images: images.length }
    } catch (error) {
      log.warn('写日记失败：', error.message)
      return { ok: false, message: error.message }
    } finally {
      busy = false
    }
  }

  // 日记没写成（网络抖动 / 模型报错）不能把这一档直接吞掉：2/5/15 分钟后各重试一次，连续 3 次才放弃
  const RETRY_DELAY_MIN = [2, 5, 15]

  /** 把旧 plan 或换日配置变化迁移到当前日记日；返回是否改写了 plan。 */
  function ensurePlan(s, cfg, at) {
    const dayStart = dayStartOf()
    const diaryDay = diaryDayKey(at, dayStart)
    const plan = s.plan && typeof s.plan === 'object' ? s.plan : {}
    const current = plan.version === 2 && plan.dayStart === dayStart && plan.day === diaryDay
      && Array.isArray(plan.times) && Array.isArray(plan.done)
    if (current) return false

    const oldStart = clockMin(safeDayStart(plan.dayStart || '00:00'))
    const hadOldPlan = Boolean(plan.day || plan.version)
    const canConvert = plan.day === diaryDay && Array.isArray(plan.times) && plan.times.length > 0
    let times
    let done = []
    let retry = {}
    if (canConvert) {
      // 旧 plan 的 times 是自然日分钟；换日只改解释方式，不丢当天已完成档。
      const convert = (m) => (clockMin('00:00') + Number(m) - oldStart + 1440) % 1440
      times = [...new Set(plan.times.map(convert))].sort((a, b) => a - b)
      done = [...new Set((plan.done || []).map(convert))]
      for (const [key, value] of Object.entries(plan.retry || {})) retry[convert(key)] = value
    } else {
      times = planDiaryTimes({ ...cfg.diary, dayStart })
      // 从旧版 plan 升级到日记日、或首次在换日点前生成 plan 时，不要把“过去档”当成待补写。
      const beforeDayStart = at.getHours() * 60 + at.getMinutes() < clockMin(dayStart)
      if ((hadOldPlan && plan.version !== 2) || (!hadOldPlan && beforeDayStart)) {
        const nowLogical = logicalMinute(at, dayStart)
        done = times.filter((m) => m < nowLogical)
      }
    }
    s.plan = { version: 2, day: diaryDay, dayStart, times, done, retry }
    return true
  }

  /** 每分钟调一次。 */
  async function tick() {
    const cfg = getConfig()
    if (!cfg.enabled || !cfg.diary.enabled) return
    const at = currentDate()
    const dayStart = dayStartOf()
    const s = state()
    if (ensurePlan(s, cfg, at)) {
      save(s)
      log.info(`这个日记日的日记时间：${s.plan.times.map((m) => clockLabel(m, dayStart)).join('、') || '（不写）'}`)
    }
    const nowLogical = logicalMinute(at, dayStart)
    const due = s.plan.times.find((m) => m <= nowLogical && !s.plan.done.includes(m))
    if (due === undefined) return
    const retry = s.plan.retry && s.plan.retry[due]
    if (retry && retry.at > at.getTime()) return
    log.info(retry ? `写日记没成功，再试一次（第 ${retry.count + 1} 次）` : '到点了，写一篇空间日记')
    const r = await writeDiary()
    // writeDiary() 自己会读改写 diary.json（发布成功后把这一篇 unshift 进 history），
    // 这里必须重新读一次再写；否则会拿写日记之前那份旧快照整份覆盖，新记录就没了。
    const latest = state()
    if (r && (r.ok || r.preview)) {
      latest.plan.done.push(due)
      if (latest.plan.retry) delete latest.plan.retry[due]
      save(latest)
      return
    }
    // writeDiary 内部已经记过 warn；这里只负责重试节奏
    const count = (retry && retry.count || 0) + 1
    const delayMin = RETRY_DELAY_MIN[count - 1]
    if (!delayMin) {
      latest.plan.done.push(due)
      if (latest.plan.retry) delete latest.plan.retry[due]
      save(latest)
      log.warn(`写日记连续失败 ${count} 次，这个日记日这一篇先跳过`)
      return
    }
    latest.plan.retry = { ...(latest.plan.retry || {}), [due]: { at: at.getTime() + delayMin * 60_000, count } }
    save(latest)
    log.warn(`写日记失败，${delayMin} 分钟后再试（${r && r.message ? r.message : '未知错误'}）`)
  }

  function nextTime() {
    const at = currentDate()
    const dayStart = dayStartOf()
    const s = state()
    if (s.plan?.version !== 2 || s.plan.day !== diaryDayKey(at, dayStart)
      || !Array.isArray(s.plan.times) || !Array.isArray(s.plan.done)) return ''
    const nowLogical = logicalMinute(at, dayStart)
    const m = s.plan.times.find((x) => !s.plan.done.includes(x) && x >= nowLogical)
    return m === undefined ? '' : clockLabel(m, dayStart)
  }

  return { post, remove, writeDiary, tick, syncHistory, history: () => state().history, nextTime }
}
