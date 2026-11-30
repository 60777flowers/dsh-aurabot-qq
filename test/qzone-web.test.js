import test from 'node:test'
import assert from 'node:assert/strict'
import { createQzoneOneBot } from '../src/adapters/qq/qzone-web.js'
import { createNative } from '../src/adapters/qq/native.js'
import { supportedActions } from '../src/adapters/qq/probe.js'
import { normalize } from '../src/core/config.js'

const credentials = {
  uin: 'o3150765811',
  cookies: 'uin=o3150765811; skey=test-skey; p_skey=test-p-skey',
}
const silent = { warn() {}, info() {}, debug() {} }

function qzoneWith({ fetchImpl, calls = [], ...options } = {}) {
  const onebot = {
    async call(action, params, opts) {
      calls.push({ action, params, opts })
      if (action === 'get_credentials') return credentials
      return { delegated: action }
    },
  }
  const qzone = createQzoneOneBot({
    onebot,
    log: silent,
    fetchImpl,
    sleepImpl: async () => {},
    minIntervalMs: 0,
    getConfig: () => ({ diary: { qzoneWebCompat: true } }),
    ...options,
  })
  return { qzone, calls }
}

test('QZone OneBot adapter fetches and maps the message list using WS credentials', async () => {
  const requests = []
  const calls = []
  const probe = { probed: true, supported: supportedActions({ supported: [] }) }
  const native = createNative({ probeState: () => probe, instance: () => 'qq', async call(action, params) {
    calls.push({ action, params })
    if (action === 'get_credentials') return credentials
    throw new Error(`Unexpected action: ${action}`)
  } })
  const { qzone } = qzoneWith({
    onebot: { call: native },
    getConfig: () => normalize({ gateway: 'onebot', diary: { qzoneWebCompat: true } }),
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), init })
      return new Response('callback({"code":0,"total":4,"msglist":[{"tid":"post-1","content":"hello","created_time":123,"cmtnum":2,"pic":[]}]})', { status: 200 })
    },
  })

  const result = await qzone.call('get_qzone_msg_list', { num: 1 })

  assert.equal(calls[0].action, 'get_credentials')
  assert.deepEqual(calls[0].params, { domain: 'qzone.qq.com' })
  assert.equal(result.total, 4)
  assert.equal(result.msglist[0].tid, 'post-1')
  assert.equal(result.msglist[0].content, 'hello')
  assert.equal(result.msglist[0].comment_num, 2)
  assert.match(requests[0].url, /emotion_cgi_msglist_v6/)
  assert.match(requests[0].init.headers.Cookie, /p_skey=test-p-skey/)
})

test('QZone write, detail, delete, like, unlike and comment actions map to CGI requests', async () => {
  const requests = []
  const { qzone, calls } = qzoneWith({
    fetchImpl: async (url, init) => {
      const request = { url: String(url), init }
      requests.push(request)
      const body = request.url.includes('emotion_cgi_msgdetail_v6')
        ? '{"code":0,"tid":"post-1","content":"details","cmtnum":0,"commentlist":[]}'
        : request.url.includes('emotion_cgi_publish_v6')
          ? '{"code":0,"t1_tid":"post-2","t1_time":456}'
          : '{"code":0}'
      return new Response(body, { status: 200 })
    },
  })

  const detail = await qzone.call('get_qzone_msg_detail', { tid: 'post-1' })
  const posted = await qzone.call('send_qzone_msg', { content: 'hello', ugc_right: 16, target_uins: [10001] })
  await qzone.call('delete_qzone_msg', { tid: posted.tid })
  await qzone.call('like_qzone', { tid: 'post-1', abstime: 123 })
  await qzone.call('unlike_qzone', { tid: 'post-1', abstime: 123 })
  await qzone.call('comment_qzone', { tid: 'post-1', content: 'nice' })

  assert.equal(detail.content, 'details')
  assert.equal(posted.tid, 'post-2')
  assert.deepEqual(calls.map((call) => call.action), ['get_credentials'])
  assert.deepEqual(requests.map((request) => new URL(request.url).pathname.split('/').pop()), [
    'emotion_cgi_msgdetail_v6', 'emotion_cgi_publish_v6', 'emotion_cgi_delete_v6',
    'internal_dolike_app', 'internal_unlike_app', 'emotion_cgi_re_feeds',
  ])
  assert.equal(new URLSearchParams(requests[1].init.body).get('allow_uins'), '10001')
  assert.equal(new URLSearchParams(requests[1].init.body).get('con'), 'hello')
  assert.equal(new URLSearchParams(requests[5].init.body).get('content'), 'nice')
})

test('QZone compatibility mode defaults off, regardless of the configured gateway', async () => {
  for (const gateway of ['snowluma', 'onebot']) {
    const config = normalize({ gateway })
    assert.equal(config.diary.qzoneWebCompat, false)
    const { qzone, calls } = qzoneWith({
      getConfig: () => config,
      fetchImpl: async () => assert.fail('Compatibility mode is off'),
    })
    const params = { content: 'hello', ugc_right: 64 }
    const opts = { timeoutMs: 1234 }
    assert.deepEqual(await qzone.call('send_qzone_msg', params, opts), { delegated: 'send_qzone_msg' })
    assert.deepEqual(calls, [{ action: 'send_qzone_msg', params, opts }])
  }
})

test('QZone compatibility mode follows the saved setting and never replays a failed Web write', async () => {
  let config = normalize({ gateway: 'snowluma', diary: { qzoneWebCompat: true } })
  assert.equal(config.diary.qzoneWebCompat, true)
  const { qzone, calls } = qzoneWith({
    getConfig: () => config,
    fetchImpl: async () => { throw new Error('Web request failed') },
  })
  await assert.rejects(qzone.call('send_qzone_msg', { content: 'hello' }), /Web request failed/)
  assert.deepEqual(calls.map(({ action }) => action), ['get_credentials'])
  config = normalize({ gateway: 'snowluma', diary: { qzoneWebCompat: false } })
  assert.deepEqual(await qzone.call('send_qzone_msg', { content: 'hello' }), { delegated: 'send_qzone_msg' })
})

test('concurrent QZone callers share one request slot', async () => {
  let started = 0
  let release
  const firstResponse = new Promise((resolve) => { release = resolve })
  const fetchImpl = async () => {
    if (++started === 1) await firstResponse
    return new Response('{"code":0,"total":0,"msglist":[]}')
  }
  const first = qzoneWith({ fetchImpl }).qzone.call('get_qzone_msg_list')
  const second = qzoneWith({ fetchImpl }).qzone.call('get_qzone_msg_list')
  try {
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(started, 1, 'the second consumer must wait for the first response')
  } finally {
    release()
    await Promise.all([first, second])
  }
  assert.equal(started, 2)
})

test('QZone OneBot adapter delegates non-QZone actions with original arguments', async () => {
  const calls = []
  const { qzone } = qzoneWith({ calls })
  const opts = { timeoutMs: 9876 }

  const result = await qzone.call('get_login_info', { detail: true }, opts)

  assert.deepEqual(result, { delegated: 'get_login_info' })
  assert.deepEqual(calls, [{ action: 'get_login_info', params: { detail: true }, opts }])
})

test('QZone feeds adapter parses the OneBot-facing JavaScript literal response', async () => {
  const { qzone } = qzoneWith({
    fetchImpl: async () => new Response("_preloadCallback({code:0,data:{data:[{uin:42,nickname:'friend',abstime:123,appid:311,key:'post-key',html:'hello\\x20world'}],main:{hasMoreFeeds:true}}})", { status: 200 }),
  })

  const result = await qzone.call('get_qzone_feeds', { count: 2 })

  assert.equal(result.feeds.length, 1)
  assert.equal(result.feeds[0].uin, 42)
  assert.equal(result.feeds[0].html, 'hello world')
  assert.equal(result.has_more, true)
})