// 浏览器卡片及全局配置 browser.useDshSidebar。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const client = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
const config = readFileSync(new URL('../src/core/config.js', import.meta.url), 'utf8')

test('更多设置接入浏览器卡片、关键词和未保存标记', () => {
  assert.ok(client.includes("'more-settings': MoreSettings"), '组件表缺更多设置')
  assert.ok(client.includes('h(Browser, { draft, setDraft })'), '更多设置缺浏览器卡片')
  assert.match(client, /'more-settings': '[^']*浏览器 侧边/, '搜索索引缺浏览器关键词')
  assert.ok(client.includes("'more-settings': ['workspaceDir', 'browser']"), '浏览器的未保存改动没接上')
})

test('全局开关落在 browser 段：默认关 + 归一化补默认值', () => {
  assert.match(config, /browser:\s*\{\s*useDshSidebar:\s*false\s*\}/, 'DEFAULTS 缺 browser.useDshSidebar: false')
  assert.ok(config.includes("c.browser.useDshSidebar = bool(c.browser.useDshSidebar, false)"), '缺 browser.useDshSidebar 归一化')
  assert.ok(config.includes('if (!isObj(c.browser)) c.browser = {}'), '老配置缺 browser 段兜底')
})

test('面板开关改的就是 browser.useDshSidebar，且开关卡片文案齐全', () => {
  const start = client.indexOf('function Browser(')
  const sec = client.indexOf('function Security(')
  assert.ok(start >= 0 && sec > start, '页面组件边界找不到')
  const page = client.slice(start, sec)
  assert.ok(page.includes("draft.browser.useDshSidebar"), '面板没读 browser.useDshSidebar')
  assert.ok(page.includes("'browser.useDshSidebar'"), '面板没写 browser.useDshSidebar')
  assert.ok(page.includes('DSH 侧边浏览器'), '缺「DSH 侧边浏览器」说明文案')
  assert.ok(page.includes('Agent 浏览器'), '缺画面入口（DSH 右侧 Agent 浏览器）提示')
})
