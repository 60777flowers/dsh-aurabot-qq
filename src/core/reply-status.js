// Display-only observations. No message, prompt, or delivery path reads this store.
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { dataDir } from './store.js'
import { parseChatId, sameChat } from '../gateway/address.js'

const sessionKey = id => String(id || '').replace(/^session-/, '')
const validKey = id => /^[a-zA-Z0-9_-]{1,100}$/.test(id)
const textOf = message => (message?.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim()
const MAX_RECORDS = 2000
const MAX_SESSION_RESULTS = 300
const MAX_CACHED_SESSIONS = 16
const MAX_ACTIVE_TURNS = 64

function savedRows(saved) {
  if (!Array.isArray(saved?.rows)) return []
  return saved.rows.slice(-MAX_RECORDS)
    .filter(row => Number.isSafeInteger(row?.seq) && row.seq >= 0 && ['edited', 'original'].includes(row.state)
      && Number.isFinite(row.before) && Number.isFinite(row.after))
    .map(row => ({
      seq: row.seq, messageId: String(row.messageId || '').slice(0, 100), state: row.state,
      reason: String(row.reason || '').slice(0, 60), before: row.before, after: row.after,
      ...(Number.isFinite(row.elapsedMs) ? { elapsedMs: row.elapsedMs } : {}),
    }))
    .sort((a, b) => a.seq - b.seq)
}

export function createReplyStatus({ directory = dataDir('reply-status'), chatOfSession, log } = {}) {
  const active = new Map(), files = new Map(), writes = new Set()
  let disposed = false
  const warn = () => { try { log?.debug?.('回复稿件标识保存失败，聊天照常。') } catch {} }
  const chatAddress = id => {
    const address = chatOfSession?.(id) || ''
    return parseChatId(address) ? address : ''
  }
  const trimCache = () => {
    let idle = 0
    for (const entry of files.values()) if (entry.uses === 0) idle++
    for (const [key, entry] of files) {
      if (idle <= MAX_CACHED_SESSIONS) break
      if (entry.uses === 0) { files.delete(key); idle-- }
    }
  }
  function acquireFile(key) {
    let file = files.get(key)
    if (file) files.delete(key)
    else {
      file = { uses: 0, controller: new AbortController(), rows: [], loaded: null, writing: Promise.resolve() }
      file.loaded = (async () => {
        try {
          const raw = await readFile(join(directory, key + '.json'), { encoding: 'utf8', signal: file.controller.signal })
          file.rows = savedRows(JSON.parse(raw))
        } catch {} finally { file.controller = null }
      })()
    }
    files.set(key, file)
    file.uses++
    return file
  }
  function releaseFile(key, file) {
    if (--file.uses > 0) return
    if (file.controller) {
      // A reader may leave while loading. No other consumer is waiting on this entry.
      if (files.get(key) === file) files.delete(key)
      file.controller.abort()
    }
    trimCache()
  }
  function persist(key, row) {
    const file = acquireFile(key)
    const write = file.loaded.then(() => {
      file.rows = [...file.rows.filter(r => r.seq !== row.seq), row].sort((a, b) => a.seq - b.seq).slice(-MAX_RECORDS)
      file.writing = file.writing.then(async () => {
        await mkdir(directory, { recursive: true })
        const path = join(directory, key + '.json'), tmp = path + '.tmp'
        await writeFile(tmp, JSON.stringify({ version: 1, rows: file.rows }), { encoding: 'utf8', mode: 0o600 })
        await rename(tmp, path)
      }).catch(warn)
      return file.writing
    }).catch(warn).finally(() => {
      writes.delete(write)
      releaseFile(key, file)
    })
    writes.add(write)
  }
  function report(value) {
    if (disposed || !value || !validKey(sessionKey(value.sessionId))) return
    if (!['edited', 'original'].includes(value.state) || typeof value.text !== 'string') return
    const key = sessionKey(value.sessionId), current = active.get(key)
    if (!current || current.userId !== value.userMessageId) return
    current.candidate = value
  }
  function onEvent(session, event) {
    if (disposed || !session?.id || !event) return
    const key = sessionKey(session.id)
    if (!validKey(key)) return
    if (event.type === 'turn/start') {
      active.delete(key)
      return
    }
    if (event.type === 'user/message') {
      const message = event.data
      const address = message?.source?.kind === 'aurabot' && message.id && chatAddress(session.id)
      if (address) {
        active.delete(key)
        active.set(key, { userId: message.id, address })
        if (active.size > MAX_ACTIVE_TURNS) active.delete(active.keys().next().value)
      } else if (!['runtime-context', 'time-context'].includes(message?.source?.kind) && message?.source?.form !== 'notice') {
        active.delete(key)
      }
      return
    }
    if (event.type === 'turn/end') {
      active.delete(key)
      return
    }
    if (event.type !== 'assistant/message' || !active.has(key)) return
    const turn = active.get(key)
    const candidate = turn.candidate
    delete turn.candidate
    const message = event.data?.message, text = textOf(message)
    if (!text || !Number.isSafeInteger(event.seq) || event.seq < 0 || message?.content?.some(b => ['tool-call', 'tool_use'].includes(b.type))
      || !sameChat(turn.address, chatAddress(session.id))) return
    const matched = candidate?.userMessageId === turn.userId && candidate.text === text
    const row = {
      seq: event.seq, messageId: String(message.id || '').slice(0, 100), state: matched ? candidate.state : 'original',
      reason: matched ? String(candidate.reason || '').slice(0, 60) : 'not-edited',
      before: matched && Number.isFinite(candidate.before) ? candidate.before : text.length,
      after: text.length,
      ...(matched && Number.isFinite(candidate.elapsedMs) ? { elapsedMs: candidate.elapsedMs } : {}),
    }
    persist(key, row)
  }
  async function readRows(sessionId, select, signal) {
    const key = sessionKey(sessionId)
    if (disposed || signal?.aborted || !validKey(key)) return null
    const scope = () => chatAddress(sessionId) || (key === sessionId ? chatAddress('session-' + key) : '')
    const address = scope()
    if (!address) return null
    const file = acquireFile(key)
    let onAbort
    try {
      if (signal) {
        await Promise.race([file.loaded, new Promise(resolve => {
          onAbort = resolve
          signal.addEventListener('abort', onAbort, { once: true })
        })])
      } else await file.loaded
      if (disposed || signal?.aborted || !sameChat(address, scope())) return null
      return select(file.rows)
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort)
      releaseFile(key, file)
    }
  }
  async function read(sessionId, startSeq, endSeq, { signal } = {}) {
    const key = sessionKey(sessionId), start = Number(startSeq), end = Number(endSeq)
    if (!validKey(key) || startSeq == null || endSeq == null || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) return null
    return readRows(sessionId, rows => rows.findLast(row => row.seq >= start && row.seq <= end) || null, signal)
  }
  async function readSession(sessionId, { signal } = {}) {
    return (await readRows(sessionId, rows => rows.slice(-MAX_SESSION_RESULTS), signal)) || []
  }
  async function dispose() {
    disposed = true
    active.clear()
    await Promise.all([...writes])
    for (const file of files.values()) file.controller?.abort()
    files.clear()
  }
  return { report, onEvent, read, readSession, dispose }
}
