import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPanelSessionSummary } from '../src/chat/panel-session-summary.js'
import { createHub } from '../src/chat/hub.js'
import { normalize } from '../src/core/config.js'
import { writeJson } from '../src/core/store.js'

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-panel-sessions-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('会话摘要合并读取与缓存，只返回非系统会话的计数和标题', async t => {
  const file = join(temp(t), 'sessions.json')
  const summaries = createPanelSessionSummary()
  t.after(() => summaries.clear())
  assert.deepEqual(await summaries.read(file), { sessionCount: 0, sessionTitles: {} })
  const chats = {
    'private:10000001': { title: '主人', sessionId: 'internal-1' },
    'private:10000002': { title: false, sessionId: 'internal-2' },
    'system:test': { title: '系统', sessionId: 'internal-3' },
  }
  writeFileSync(file, '\uFEFF' + JSON.stringify({ chats }), 'utf8')
  const pending = summaries.read(file)
  assert.strictEqual(summaries.read(file), pending)
  const first = await pending
  assert.deepEqual(first, { sessionCount: 2, sessionTitles: { 'private:10000001': { title: '主人' } } })
  assert.strictEqual(await summaries.read(file), first)

  writeJson(file, { chats: { 'private:10000002': { title: '备份恢复' } } })
  assert.deepEqual(await summaries.read(file), { sessionCount: 1, sessionTitles: { 'private:10000002': { title: '备份恢复' } } })
})

test('大会话文件由线程解析，返回的轻量摘要复用缓存', { timeout: 10000 }, async t => {
  const file = join(temp(t), 'sessions.json')
  const summaries = createPanelSessionSummary()
  t.after(() => summaries.clear())
  const count = 8000
  const chats = Object.fromEntries(Array.from({ length: count }, (_, i) => [
    'private:' + i, { title: '会话 ' + i, sessionId: '内部编号'.repeat(12) },
  ]))
  writeJson(file, { chats })
  const parse = JSON.parse
  const parseOnMain = t.mock.method(JSON, 'parse', (input, ...args) => {
    assert.ok(typeof input !== 'string' || input.length < 512 * 1024, '大会话表不应在主线程解析')
    return parse(input, ...args)
  })
  const first = await summaries.read(file)
  assert.equal(first.sessionCount, count)
  assert.deepEqual(first.sessionTitles['private:5999'], { title: '会话 5999' })
  assert.strictEqual(await summaries.read(file), first)
  assert.equal(parseOnMain.mock.callCount(), 0)
})

test('空、截断和非对象会话索引返回空摘要，文件恢复后返回当期会话', async t => {
  const file = join(temp(t), 'sessions.json')
  const warnings = []
  const summaries = createPanelSessionSummary({ log: { warn: message => warnings.push(message) } })
  t.after(() => summaries.clear())

  for (const [i, input] of ['', '{"chats":{"private:data', '[true]', '{"chats":[1,2]}'].entries()) {
    writeFileSync(file, input, 'utf8')
    const summary = await summaries.read(file)
    assert.deepEqual(summary, { sessionCount: 0, sessionTitles: {} })
    assert.strictEqual(await summaries.read(file), summary, '同一坏文件戳命中空摘要缓存')
    assert.equal(warnings.length, i + 1, '重复请求不能重复警告')
  }
  assert.ok(warnings.every(message => message === '会话索引为空或格式无效，概览暂按空会话显示'))
  writeJson(file, { chats: { 'private:1': { title: '已恢复' } } })
  assert.deepEqual(await summaries.read(file), { sessionCount: 1, sessionTitles: { 'private:1': { title: '已恢复' } } })
})

test('损坏的大索引从工作线程返回空摘要，无需主线程再次解析', { timeout: 10000 }, async t => {
  const file = join(temp(t), 'sessions.json')
  const summaries = createPanelSessionSummary()
  t.after(() => summaries.clear())
  writeFileSync(file, '{"chats":'.padEnd(512 * 1024 + 1, ' '), 'utf8')
  const parse = JSON.parse
  const parseOnMain = t.mock.method(JSON, 'parse', (input, ...args) => {
    assert.ok(typeof input !== 'string' || input.length < 512 * 1024)
    return parse(input, ...args)
  })
  assert.deepEqual(await summaries.read(file), { sessionCount: 0, sessionTitles: {} })
  assert.equal(parseOnMain.mock.callCount(), 0)
})

test('短暂文件占用时异步重试并返回恢复后的会话', { timeout: 10000 }, async t => {
  const file = join(temp(t), 'sessions.json')
  const summaries = createPanelSessionSummary()
  t.after(() => summaries.clear())
  writeJson(file, { chats: { 'private:1': { title: '可读' } } })
  const readFile = fs.readFile
  const attempted = Promise.withResolvers()
  const errors = ['EPERM', 'EBUSY']
  let calls = 0
  t.mock.method(fs, 'readFile', async (path, options) => {
    if (path !== file) return readFile(path, options)
    calls++
    attempted.resolve()
    if (errors.length) throw Object.assign(new Error('临时占用'), { code: errors.shift() })
    return readFile(path, options)
  })

  const pending = summaries.read(file)
  await attempted.promise
  await new Promise(setImmediate)
  assert.equal(calls, 1, '退避期间同一事件循环可处理其他任务')
  assert.deepEqual(await pending, { sessionCount: 1, sessionTitles: { 'private:1': { title: '可读' } } })
  assert.equal(calls, 3)
})

test('中枢会话摘要跟随人格和重置，卸载取消尚未返回的读取', async t => {
  const dir = temp(t)
  const previous = process.env.AURABOT_DATA_DIR
  process.env.AURABOT_DATA_DIR = dir
  let cfg = normalize({ persona: { current: 'first', dataOwner: 'first' } })
  const hub = createHub({
    dsh: { get: () => null }, getConfig: () => cfg,
    log: { info() {}, warn() {}, debug() {}, error() {} },
  })
  t.after(() => {
    hub.dispose()
    if (previous === undefined) delete process.env.AURABOT_DATA_DIR
    else process.env.AURABOT_DATA_DIR = previous
  })
  writeJson(join(dir, 'sessions.json'), { chats: { 'private:10000001': { title: '第一人格' } } })
  writeJson(join(dir, 'persona-data', 'second', 'sessions.json'), { chats: { 'private:10000002': { title: '第二人格' } } })
  assert.deepEqual((await hub.panelSessionSummary()).sessionTitles, { 'private:10000001': { title: '第一人格' } })
  cfg = { ...cfg, persona: { ...cfg.persona, current: 'second' } }
  assert.deepEqual((await hub.panelSessionSummary()).sessionTitles, { 'private:10000002': { title: '第二人格' } })

  const beforeReset = hub.panelSessionSummary()
  assert.equal(hub.resetChat('private:10000002'), true)
  assert.deepEqual(await beforeReset, { sessionCount: 0, sessionTitles: {} })
  const beforeDispose = hub.panelSessionSummary()
  hub.dispose()
  await assert.rejects(beforeDispose, /会话摘要/)
})
