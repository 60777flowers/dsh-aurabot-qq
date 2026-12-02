// 会话压缩线可调：配置归一化 + 把值写进插件自己的 cordis.patch.yml（面板改完重启 DSH 生效）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeRatios, tunePatchText, applyCompactionConfig, COMPACTION_DEFAULTS } from '../src/core/compaction-tune.js'

const patchUrl = new URL('../cordis.patch.yml', import.meta.url)

test('比例归一化：坏数据回默认、超范围夹边界、保留比例必须小于压缩线', () => {
  assert.deepEqual(normalizeRatios({}), COMPACTION_DEFAULTS)
  assert.deepEqual(normalizeRatios({ compactionThresholdRatio: 'abc', compactionRetainRatio: null }), COMPACTION_DEFAULTS)
  assert.deepEqual(normalizeRatios({ compactionThresholdRatio: 0.5, compactionRetainRatio: 0.2 }), { thresholdRatio: 0.5, retainRatio: 0.2 })
  // 保留 >= 压缩线会被 DSH 判非法，夹到压缩线的 1/5
  assert.deepEqual(normalizeRatios({ compactionThresholdRatio: 0.3, compactionRetainRatio: 0.6 }), { thresholdRatio: 0.3, retainRatio: 0.06 })
  // 上下界
  assert.deepEqual(normalizeRatios({ compactionThresholdRatio: 5, compactionRetainRatio: 0 }), { thresholdRatio: 0.9, retainRatio: 0.01 })
})

test('改 patch 文本：六个预设都换掉，第二次是幂等的，别的插件配置不碰', () => {
  const text = readFileSync(patchUrl, 'utf8')
  const first = tunePatchText(text, { compactionThresholdRatio: 0.4, compactionRetainRatio: 0.1 })
  assert.equal(first.blocks, 6)
  assert.equal(first.changed, true)
  assert.equal((first.text.match(/thresholdRatio: 0\.4\n/g) || []).length, 6)
  assert.equal((first.text.match(/retainRatio: 0\.1\n/g) || []).length, 6)
  // 修剪器的阈值不能被顺手改掉
  const pruner = (t) => (t.match(/thresholdChars: [\d]+/g) || []).length
  assert.equal(pruner(first.text), pruner(text))
  const second = tunePatchText(first.text, { compactionThresholdRatio: 0.4, compactionRetainRatio: 0.1 })
  assert.equal(second.changed, false)
})

test('写文件：按配置改真 patch、再跑一次不再动，写不进去时只报错不抛', () => {
  const dir = mkdtempSync(join(tmpdir(), 'compaction-'))
  const file = join(dir, 'cordis.patch.yml')
  writeFileSync(file, readFileSync(patchUrl, 'utf8'))
  const first = applyCompactionConfig({ compactionThresholdRatio: 0.35, compactionRetainRatio: 0.07 }, { file })
  assert.equal(first.ok, true)
  assert.equal(first.changed, true)
  const text = readFileSync(file, 'utf8')
  assert.equal((text.match(/thresholdRatio: 0\.35\n/g) || []).length, 6)
  assert.equal((text.match(/retainRatio: 0\.07\n/g) || []).length, 6)
  const again = applyCompactionConfig({ compactionThresholdRatio: 0.35, compactionRetainRatio: 0.07 }, { file })
  assert.equal(again.changed, false)
  // 文件不存在（只读安装 / 包被拆掉）：返回 ok:false，不抛
  const missing = applyCompactionConfig({ compactionThresholdRatio: 0.3 }, { file: join(dir, 'nope', 'cordis.patch.yml') })
  assert.equal(missing.ok, false)
  assert.match(missing.error, /读不到/)
})
