const MAX_JSON_BYTES = 256 * 1024
const PRE_CONNECT_ERRORS = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH'])

// Do not propagate errors containing request URLs, query strings or provider payloads.
export class NoticeHttpError extends Error {
  constructor(message, status, { unknown = false } = {}) {
    super(message)
    this.status = status
    this.unknown = unknown
  }
}

export function trustedNoticeUrl(value, protocol = 'https:') {
  let url
  try { url = new URL(value) } catch { throw new NoticeHttpError('通知服务地址无效') }
  if (url.protocol !== protocol || url.username || url.password || url.search || url.hash) {
    throw new NoticeHttpError(`通知服务地址必须使用 ${protocol.slice(0, -1).toUpperCase()}，且不能含凭据、查询参数或片段`)
  }
  return url
}

async function readJson(res) {
  if (!res.body?.getReader) return res.json() // small injected test doubles
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_JSON_BYTES) throw new NoticeHttpError('通知服务响应过大')
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
  return JSON.parse(text + decoder.decode())
}

/** Bound the whole exchange (including JSON); Webhook intentionally uses its existing transport. */
export async function noticeRequest(url, options, { timeoutMs, fetchImpl, signal }) {
  const target = trustedNoticeUrl(url).href
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) onAbort()
  const timer = setTimeout(onAbort, timeoutMs)
  try {
    controller.signal.throwIfAborted()
    let rejectAborted
    const aborted = new Promise((_, reject) => { rejectAborted = () => reject(new NoticeHttpError('通知服务请求超时或已取消', undefined, { unknown: true })) })
    controller.signal.addEventListener('abort', rejectAborted, { once: true })
    try {
      const exchange = async () => {
        const res = await fetchImpl(target, { ...options, signal: controller.signal, redirect: 'error' })
        if (!res?.ok) {
          const status = res?.status
          const unknown = !(status >= 400 && status < 500 && status !== 408)
          throw new NoticeHttpError(`HTTP ${status ?? '?'}`, status, { unknown })
        }
        if (res.status === 204) return {}
        try { return await readJson(res) }
        catch (error) {
          if (controller.signal.aborted) throw error
          throw new NoticeHttpError(error instanceof NoticeHttpError ? error.message : '通知服务返回无效 JSON', res.status, { unknown: true })
        }
      }
      return await Promise.race([exchange(), aborted])
    } finally {
      controller.signal.removeEventListener('abort', rejectAborted)
    }
  } catch (error) {
    if (error instanceof NoticeHttpError) throw error
    if (controller.signal.aborted) throw new NoticeHttpError('通知服务请求超时或已取消', undefined, { unknown: true })
    const unknown = !PRE_CONNECT_ERRORS.has(error?.cause?.code || error?.code)
    throw new NoticeHttpError('通知服务请求失败（连接或协议异常）', undefined, { unknown })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    controller.abort() // release unneeded error or success bodies
  }
}
