import fs from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { Worker, parentPort, workerData } from 'node:worker_threads'

const WORKER_MIN_BYTES = 512 * 1024
const CACHE_MAX_FILE_BYTES = 8 * 1024 * 1024
const CACHE_FILES = 2
const READ_TIMEOUT_MS = 2500
const READ_ATTEMPTS = 3
const READ_RETRY_MS = 40
const TRANSIENT_READ_ERRORS = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOENT', 'EISDIR'])
const WORKER_KIND = 'aurabot-panel-session-summary'

const emptySummary = () => ({ sessionCount: 0, sessionTitles: {} })

function summarize(text) {
  let data
  try { data = JSON.parse(text.replace(/^\uFEFF/, '')) }
  catch (error) {
    if (error instanceof SyntaxError) return null
    throw error
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const { chats = {} } = data
  if (!chats || typeof chats !== 'object' || Array.isArray(chats)) return null
  const rows = Object.entries(chats)
    .filter(([id]) => !id.startsWith('system:'))
  return {
    sessionCount: rows.length,
    sessionTitles: Object.fromEntries(rows.filter(([, entry]) => typeof entry?.title === 'string' && entry.title)
      .map(([id, { title }]) => [id, { title }])),
  }
}

async function sessionFileInfo(file) {
  try {
    const info = await fs.stat(file, { bigint: true })
    if (info.isFile()) {
      return {
        stamp: [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':'),
        size: Number(info.size),
      }
    }
    return null
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function summarizeInWorker(file, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { kind: WORKER_KIND, file }, execArgv: [],
    })
    let settled = false
    const finish = (error, summary) => {
      if (settled) return false
      settled = true
      signal.removeEventListener('abort', cancel)
      if (error) reject(error)
      else resolve(summary)
      return true
    }
    const cancel = () => {
      if (finish(signal.reason)) void worker.terminate().catch(() => {})
    }
    signal.addEventListener('abort', cancel, { once: true })
    worker.once('message', summary => finish(null, summary))
    worker.once('error', error => finish(error))
    worker.once('exit', () => finish(new Error('会话摘要线程已退出')))
  })
}

if (parentPort && workerData?.kind === WORKER_KIND) {
  parentPort.postMessage(summarize(await fs.readFile(workerData.file, 'utf8')))
}

/** 只为面板缓存标题和计数。文件改写后旧读取不得写回摘要缓存。 */
export function createPanelSessionSummary({ log } = {}) {
  const cache = new Map()
  const pending = new Map()

  async function load(file, job) {
    const signal = AbortSignal.any([job.controller.signal, AbortSignal.timeout(READ_TIMEOUT_MS)])
    for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
      if (attempt) await delay(READ_RETRY_MS, undefined, { signal })
      job.changed = false
      try {
        const info = await sessionFileInfo(file)
        signal.throwIfAborted()
        if (job.changed) continue
        if (!info) return emptySummary()
        const cached = cache.get(file)
        cache.delete(file)
        if (cached?.stamp === info.stamp) {
          cache.set(file, cached)
          return cached.summary
        }
        const summary = info.size >= WORKER_MIN_BYTES
          ? await summarizeInWorker(file, signal)
          : summarize(await fs.readFile(file, { encoding: 'utf8', signal }))
        const after = await sessionFileInfo(file)
        signal.throwIfAborted()
        if (job.changed || info.stamp !== after?.stamp) continue
        if (!summary && attempt + 1 < READ_ATTEMPTS) continue

        // 保留损坏文件的空摘要，避免同一文件反复解析或刷日志。
        const result = summary ?? emptySummary()
        if (!summary) log?.warn?.('会话索引为空或格式无效，概览暂按空会话显示')
        if (!summary || info.size <= CACHE_MAX_FILE_BYTES) {
          cache.set(file, { stamp: info.stamp, summary: result })
          while (cache.size > CACHE_FILES) cache.delete(cache.keys().next().value)
        }
        return result
      } catch (error) {
        signal.throwIfAborted()
        if (attempt + 1 >= READ_ATTEMPTS || (!job.changed && !TRANSIENT_READ_ERRORS.has(error?.code))) throw error
      }
    }
    throw new Error('会话列表正在更新')
  }

  return {
    read(file) {
      const existing = pending.get(file)
      if (existing) return existing.result
      if (pending.size >= CACHE_FILES) return Promise.reject(new Error('正在读取其它人格的会话，请稍后重试'))
      const job = { controller: new AbortController(), changed: false, result: null }
      job.result = load(file, job).catch(() => {
        throw new Error('暂时读不到会话摘要，请重试')
      }).finally(() => {
        if (pending.get(file) === job) pending.delete(file)
      })
      pending.set(file, job)
      return job.result
    },
    invalidate(file) {
      cache.delete(file)
      const job = pending.get(file)
      if (job) job.changed = true
    },
    clear() {
      cache.clear()
      for (const job of pending.values()) job.controller.abort()
      pending.clear()
    },
  }
}
