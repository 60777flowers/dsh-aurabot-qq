// 星期学习的位移上限与「沉默后不叠加」：#665
// 背景：一位主人的 replyWeekday 是 [2,8,0,0,0,28,2]（周五 28、周二 0），
// 12-01（周二）08:00 那轮 silent 之后，planNextFire 把下一次主动推到 12-04 08:19（+72 小时），
// 面板上又没有任何开关或提示，主人只会觉得「她根本不来找我」。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  planNextFire,
  normalizePurposeConfig,
  createPurposeState,
  applyPurposeOutcome,
  bestReplyWeekdayShift,
} from '../src/purpose/engine.js'

const HOUR = 60 * 60 * 1000
const MIN = 60 * 1000
// 2026-12-01 是周二，本地 10:19（避开安静时段，也不依赖 CI 的时区）。
const NOW = new Date(2026, 11, 1, 10, 19, 0).getTime()
const WEEKDAY = [2, 8, 0, 0, 0, 28, 2]
const CONFIG = normalizePurposeConfig({
  gapMinMs: 30 * MIN, gapMaxMs: 60 * MIN, dailyMax: 20, quietStart: '23:30', quietEnd: '08:30',
})

test('星期学习默认最多挪 1 天：不会再把人推到三天后', () => {
  const at = planNextFire({ now: NOW, config: CONFIG, lastRunAt: NOW, countToday: 2, replyWeekday: WEEKDAY, random: () => 0.5 })
  assert.ok(at - NOW <= 24 * HOUR, `位移 ${(at - NOW) / HOUR} 小时，超过 1 天上限`)
  assert.ok(at - NOW >= 30 * MIN, '仍要满足 gap 下限')
})

test('weekdayMaxShiftHours=0 关掉星期学习；放到 168 才恢复整周位移', () => {
  const off = planNextFire({ now: NOW, config: { ...CONFIG, weekdayMaxShiftHours: 0 }, lastRunAt: NOW, countToday: 2, replyWeekday: WEEKDAY, random: () => 0.5 })
  assert.ok(off - NOW <= 60 * MIN, '关掉后只剩 gap')
  const wide = planNextFire({ now: NOW, config: { ...CONFIG, weekdayMaxShiftHours: 168 }, lastRunAt: NOW, countToday: 2, replyWeekday: WEEKDAY, random: () => 0.5 })
  assert.ok(wide - NOW >= 48 * HOUR, '显式放开上限时仍可整周位移（周四/周五）')
})

test('沉默之后不叠加星期学习：按正常 gap 重排', () => {
  const state = createPurposeState(NOW)
  state.replyWeekday = [...WEEKDAY]
  state.replyHours = new Array(24).fill(0)
  applyPurposeOutcome(state, { now: NOW, config: CONFIG, outcome: 'silent', random: () => 0.5 })
  assert.ok(state.nextFireAt - NOW <= 60 * MIN, `沉默后下一次在 ${(state.nextFireAt - NOW) / HOUR} 小时后`)
})

test('发出去之后仍会按星期学习挪（上限内）', () => {
  const state = createPurposeState(NOW)
  state.replyWeekday = [...WEEKDAY]
  state.replyHours = new Array(24).fill(0)
  applyPurposeOutcome(state, { now: NOW, config: CONFIG, outcome: 'sent', text: '嗯', random: () => 0.5 })
  assert.ok(state.nextFireAt - NOW >= 30 * MIN)
  assert.ok(state.nextFireAt - NOW <= 24 * HOUR + 60 * MIN)
})

test('纯函数本身的上限：maxShiftMs=1 天时只找 1 天内的日子', () => {
  const friday = new Date(2026, 11, 4, 10, 0, 0).getTime()
  const spread = [0, 0, 0, 1, 30, 0, 0] // 周四 1 条、周五 30 条
  assert.equal(bestReplyWeekdayShift(friday, spread), 6 * 24 * HOUR, '不传上限时维持原来的整周位移')
  assert.equal(bestReplyWeekdayShift(friday, spread, { maxShiftMs: 24 * HOUR }), 0, '1 天上限内没有高回流日 → 不挪')
})
