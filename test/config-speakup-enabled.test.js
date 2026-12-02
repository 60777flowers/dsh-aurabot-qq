import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalize } from '../src/core/config.js'

// speakUp.enabled 是追问总闸（src/purpose/module.js maybeNudge 里 `!su.enabled` 直接判真值）。
// 它是 speakUp.* 里唯一没进 normalize 的布尔键：面板开关发的是布尔没问题，但手改 config.json
// 写成字符串时会被当真的沿用，闸门语义说不清。这里锁住与 nudge / reminderEnabled 一致的钳制。
test('speakUp.enabled 归一化：缺省与非法值回默认开，布尔照原样', () => {
  assert.equal(normalize({}).speakUp.enabled, true)
  assert.equal(normalize({ speakUp: {} }).speakUp.enabled, true)
  assert.equal(normalize({ speakUp: { enabled: true } }).speakUp.enabled, true)
  assert.equal(normalize({ speakUp: { enabled: false } }).speakUp.enabled, false)
  // 手改出来的字符串/数字：按默认开处理，不再留下真值可疑的类型
  for (const bad of ['false', '0', 0, 1, null, undefined]) {
    assert.equal(normalize({ speakUp: { enabled: bad } }).speakUp.enabled, true, `非法值 ${JSON.stringify(bad)} 应回默认开`)
  }
})
