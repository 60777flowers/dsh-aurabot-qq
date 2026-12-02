import test from 'node:test'
import assert from 'node:assert/strict'
import { isInputRejection as recovery } from '../src/modules/image-recovery/index.js'
import { isInputRejection as notice } from '../src/modules/input-rejection-notice/index.js'

const messages = [
  '(HTTP 400, SensitiveContentDetected)',
  '系统检测到输入或生成内容可能包含不安全或敏感内容。 (HTTP 400, sensitive)',
  'magpie: glm-5.3-flash refused this request (safety filter: sensitive) via 公司内部AI网关',
  '(HTTP 400, SENSITIVE)\nmagpie: refused (safety filter: sensitive)',
]
const event = (message, code = 'INVALID_REQUEST') => ({ type: 'turn/end', data: {
  reason: { kind: 'error', error: { code, message } },
} })

for (const [name, classify] of Object.entries({ recovery, notice })) {
  test(`${name}: recognizes both explicit moderation codes and error envelopes`, () => {
    for (const message of messages) for (const code of ['INVALID_REQUEST', 'PI_AI_ERROR']) {
      const e = event(message, code)
      assert.equal(classify(e), true, message)
      e.data.reason.failure = e.data.reason.error
      delete e.data.reason.error
      assert.equal(classify(e), true, message)
    }
  })
  test(`${name}: plain sensitive text and unrelated errors do not qualify`, () => {
    for (const message of [
      'sensitive', 'text sensitive', 'image is sensitive', 'account blocked',
      '(HTTP 400, sensitive_account)', '(HTTP 403, sensitive)',
      '(safety filter: sensitive_output_extra)', 'SensitiveContentDetectedLater',
      'HTTP 400: invalid parameter sensitive', 'timeout', 'HTTP 429',
    ]) assert.equal(classify(event(message)), false, message)
    for (const code of ['RATE_LIMIT', 'AUTH_ERROR', 'NETWORK_ERROR']) {
      assert.equal(classify(event(messages[0], code)), false)
    }
    const e = event(messages[0]); e.type = 'assistant/attempt'
    assert.equal(classify(e), false)
    e.type = 'turn/end'; e.data.reason.kind = 'completed'
    assert.equal(classify(e), false)
  })
}
