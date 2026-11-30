const MAX_JSON_BYTES = 256 * 1024

// Do not propagate errors containing request URLs, query strings or provider payloads.
export class NoticeHttpError extends Error {
  constructor(message, status) {
    super(message)
    this.status = status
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
export async function noticeRequest(url, options, { timeoutMs, fetchImpl, signal, json = true }) {
  const target = trustedNoticeUrl(url).href
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) onAbort()
  const timer = setTimeout(onAbort, timeoutMs)
  try {
    controller.signal.throwIfAborted()
    let rejectAborted
    const aborted = new Promise((_, reject) => { rejectAborted = () => reject(new NoticeHttpError('通知服务请求超时或已取消')) })
    controller.signal.addEventListener('abort', rejectAborted, { once: true })
    try {
      const exchange = async () => {
        const res = await fetchImpl(target, { ...options, signal: controller.signal, redirect: 'error' })
        if (!res?.ok) throw new NoticeHttpError(`HTTP ${res?.status ?? '?'}`, res?.status)
        return json ? await readJson(res) : undefined
      }
      return await Promise.race([exchange(), aborted])
    } finally {
      controller.signal.removeEventListener('abort', rejectAborted)
    }
  } catch (error) {
    if (error instanceof NoticeHttpError) throw error
    if (controller.signal.aborted) throw new NoticeHttpError('通知服务请求超时或已取消')
    if (error instanceof SyntaxError) throw new NoticeHttpError('通知服务返回无效 JSON')
    throw new NoticeHttpError('通知服务请求失败（连接或协议异常）')
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    controller.abort() // release unneeded error or success bodies
  }
}
