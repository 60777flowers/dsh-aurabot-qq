import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.AURABOT_DATA_DIR = mkdtempSync(join(tmpdir(), 'aurabot-qzone-day-'))

const {
  createQzone,
  diaryDayKey,
  diaryDayRange,
  planDiaryTimes,
} = await import('../src/features/qzone.js')
const { dataDir, readJson, writeJson } = await import('../src/core/store.js')

const DAY_START = '04:00'
const at = (d, h, m) => new Date(2026, 11, d, h, m, 0)
const noopLog = { info() {}, warn() {} }

function config(overrides = {}) {
  return {
    enabled: true,
    dryRun: true,
    diary: {
      enabled: true,
      dayStart: DAY_START,
      visibility: 'all',
      minChars: 10,
      maxChars: 100,
      attachImage: false,
      ...overrides,
    },
  }
}

function rowsFor(map) {
  return (day) => map[day] || []
}

function harness({ now, rows = {}, cfg = config() } = {}) {
  let prompt = ''
  const hub = {
    chatLogOf: rowsFor(rows),
    async runSystemTurn(_module, _task, value) {
      prompt = String(value || '')
      return '今天有一点小事，写得短短的。'
    },
  }
  const qzone = createQzone({
    getConfig: () => cfg,
    onebot: { async call() { return { tid: 't1' } } },
    hub,
    log: noopLog,
    now: () => new Date(now.getTime()),
  })
  return { qzone, getPrompt: () => prompt }
}

test('diaryDayKey / diaryDayRange：04:00 前算前一天，04:00 起算新一天', () => {
  assert.equal(diaryDayKey(at(3, 0, 30), DAY_START), '2026-12-02')
  assert.equal(diaryDayKey(at(3, 3, 59), DAY_START), '2026-12-02')
  assert.equal(diaryDayKey(at(3, 4, 0), DAY_START), '2026-12-03')
  assert.equal(diaryDayKey(at(3, 23, 59), DAY_START), '2026-12-03')
  assert.equal(diaryDayKey(at(3, 0, 30), '00:00'), '2026-12-03')

  const range = diaryDayRange(at(3, 0, 30), DAY_START)
  assert.equal(range.key, '2026-12-02')
  assert.equal(range.begin.getFullYear(), 2026)
  assert.equal(range.begin.getMonth(), 11)
  assert.equal(range.begin.getDate(), 2)
  assert.equal(range.begin.getHours(), 4)
  assert.equal(range.end.getDate(), 3)
  assert.equal(range.end.getHours(), 4)
})

test('00:30 写日记：前一天 23:30 和当天 00:10 都进上下文', async () => {
  const rows = {
    '2026-12-02': [
      { t: at(2, 23, 30).getTime(), chatId: 'qq:private:1', who: '主人', text: '睡前聊一句' },
    ],
    '2026-12-03': [
      { t: at(3, 0, 10).getTime(), chatId: 'qq:private:1', who: '我', text: '刚醒' },
    ],
  }
  const { qzone, getPrompt } = harness({ now: at(3, 0, 30), rows })
  const r = await qzone.writeDiary()
  assert.equal(r.ok, true, r.message)
  assert.match(getPrompt(), /12-02 23:30 主人：睡前聊一句/)
  assert.match(getPrompt(), /00:10 我：刚醒/)
})

test('04:00 写日记：前一天 23:30 不再进入新日记日上下文', async () => {
  const rows = {
    '2026-12-02': [
      { t: at(2, 23, 30).getTime(), chatId: 'qq:private:1', who: '主人', text: '昨晚的话' },
    ],
  }
  const { qzone, getPrompt } = harness({ now: at(3, 4, 0), rows })
  const r = await qzone.writeDiary()
  assert.equal(r.ok, true, r.message)
  assert.doesNotMatch(getPrompt(), /12-02 23:30|昨晚的话/)
  assert.match(getPrompt(), /今天还没怎么聊天/)
})

test('跨零点窗口按日记日排时间：22:00–02:00 落在逻辑 18:00–22:00', () => {
  const times = planDiaryTimes({
    timesPerDay: 2,
    windowStart: '22:00',
    windowEnd: '02:00',
    minGapMinutes: 30,
    dayStart: DAY_START,
  }, () => 0.5)
  assert.equal(times.length, 2)
  assert.ok(times.every((m) => m >= 18 * 60 && m < 22 * 60), String(times))
})

test('00:30 的 tick 仍能触发前一天 22:00 档，04:00 才换日', async () => {
  const day = diaryDayKey(at(3, 0, 30), DAY_START)
  writeJson(dataDir('diary.json'), {
    plan: { version: 2, day, dayStart: DAY_START, times: [18 * 60], done: [], retry: {} },
    history: [],
  })
  const rows = {
    '2026-12-02': [{ t: at(2, 23, 0).getTime(), chatId: 'qq:private:1', who: '主人', text: '夜里聊的' }],
  }
  const { qzone, getPrompt } = harness({ now: at(3, 0, 30), rows })
  await qzone.tick()
  const saved = readJson(dataDir('diary.json'), () => ({}))
  assert.deepEqual(saved.plan.done, [18 * 60])
  assert.equal(saved.history.length, 1)
  assert.match(getPrompt(), /夜里聊的/)
  assert.equal(qzone.nextTime(), '')
})
