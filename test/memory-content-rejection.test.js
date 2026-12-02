import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalize } from '../src/core/config.js'
import { createMemoryStore } from '../src/features/memory.js'
import { readMemoryState, writeMemoryState } from './helpers/memory-state.js'

// 网关/上游对同类内容审核拒绝的几种报错形态（#672 起 image-recovery 与提醒模块都认这两种新码）。
const REJECTIONS = {
  network: 'HTTP 503 unavailable',
  reject: 'HTTP 400 SensitiveContentDetected',
  sensitive: '系统检测到输入或生成内容可能包含不安全或敏感内容。 (HTTP 400, sensitive)',
  safety: 'magpie: glm-5.3-flash refused this request (safety filter: sensitive) 来自公司内部AI网关',
}
const dayKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`
const row = (text, chatId='private:10000002') => ({ chatId, uid:chatId.slice(8), who:'群友', text, t:Date.now()-3600000 })
function setup(t, rows, patch={}, { identity = null } = {}) {
  const dir=mkdtempSync(join(tmpdir(),'aurabot-held-')), old=process.env.AURABOT_DATA_DIR
  process.env.AURABOT_DATA_DIR=dir
  const logs=new Map([[dayKey(),rows]]), calls=[]
  const { multiPlatformPrivateSession, ...memoryPatch } = patch
  const cfg=normalize({ownerQQ:'10000001',botQQ:'20000001',...(multiPlatformPrivateSession!==undefined?{multiPlatformPrivateSession}:{}),model:{provider:'p',model:'m'},memory:{shortTerm:false,gistEnabled:false,compress:false,keepChatlogDays:0,keepChatlogSet:true,extractMinLines:1,extractIdleMinutes:1,extractDailyBatches:24,...memoryPatch}})
  cfg.memory.consolidateTimes=[]
  const hub={chatLogDays:()=>[...logs.keys()].sort(),chatLogOf:d=>logs.get(d)||[],deleteChatLog:d=>logs.delete(d),speakersOf:()=>[]}
  let mode='reject', onAsk
  const dsh={get:()=>null,llm:{async *stream({system,messages}) {
    const text=messages[0].content[0].text
    if(system.includes('整理长期记忆')) {
      calls.push(text);onAsk?.()
      if(text.includes('blocked') && mode!=='allow') throw new Error(REJECTIONS[mode] || REJECTIONS.reject)
    }
    yield {type:'text-delta',text:system.includes('整理长期记忆')?'[]':'{"insights":[],"style":[]}'}
    yield {type:'finish',reason:{kind:'completed'}}
  }}}
  const make=()=>createMemoryStore({dsh,getConfig:()=>cfg,hub,log:{info(){},warn(){},debug(){}},...(identity?{identity}:{})})
  t.after(()=>{if(old===undefined)delete process.env.AURABOT_DATA_DIR;else process.env.AURABOT_DATA_DIR=old;rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:50})})
  return {make,cfg,logs,calls,setMode:x=>mode=x,onAsk:fn=>onAsk=fn,state:()=>readMemoryState(dir),write:s=>writeMemoryState(dir,s)}
}

for(const idle of [false,true]) test(`${idle?'idle':'scheduled'}: hold rejected rows, continue, persist, and retry only explicitly`,async t=>{
  const s=setup(t,[row('blocked'),row('healthy','private:10000003')]);let m=s.make()
  if(idle)await m.tick();else assert.equal((await m.consolidate({includeToday:true})).ok,true)
  assert.equal(s.calls.length,2)
  assert.equal((await m.backlog()).pending,1);assert.equal((await m.backlog()).held,1)
  m=s.make();await m.tick();await m.consolidate({includeToday:true})
  assert.equal(s.calls.length,2,'restart and scheduled sweep do not retry held rows or successes')
  s.logs.get(dayKey()).push(row('new healthy'))
  await m.consolidate({includeToday:true});assert.equal(s.calls.length,3)
  assert.equal((await m.backlog()).pending,1)
  s.setMode('allow');await m.consolidate({includeToday:true,retryRejected:true})
  assert.equal(s.calls.length,4);assert.equal((await m.backlog()).pending,0);assert.equal((await m.backlog()).held,0)
})

test('held first window cannot starve later windows/days; successful rows are not replayed',async t=>{
  const s=setup(t,[...Array.from({length:80},()=>row('blocked')),...Array.from({length:400},(_,i)=>row('healthy '+i,'private:10000003'))])
  const older=dayKey(new Date(Date.now()-86400000));s.logs.set(older,[row('old healthy','private:10000004')])
  const m=s.make();await m.consolidate({includeToday:true})
  assert.equal((await m.backlog()).pending,80);assert.equal((await m.backlog()).held,80)
  assert.equal(s.logs.has(older),false,'fully processed old day can expire')
  const count=s.calls.length;await s.make().consolidate({includeToday:true});assert.equal(s.calls.length,count)
})

test('budget exhaustion never consumes held rows or marks unattempted rows complete',async t=>{
  const s=setup(t,[row('blocked'),row('healthy','private:10000003')],{extractDailyBatches:1}),m=s.make()
  await m.consolidate({includeToday:true});assert.equal(s.calls.length,1)
  assert.equal((await m.backlog()).pending,2)
  const state=s.state();state.extractBatches={day:dayKey(),count:0};s.write(state)
  await m.consolidate({includeToday:true});assert.equal(s.calls.length,2)
  assert.equal((await m.backlog()).held,1);assert.equal((await m.backlog()).pending,1)
})

test('network errors retain the original retry contract, not held as content rejection',async t=>{
  const s=setup(t,[row('blocked'),row('healthy','private:10000003')]);s.setMode('network')
  assert.equal((await s.make().consolidate({includeToday:true})).ok,false)
  assert.equal((await s.make().backlog()).held,0);assert.equal((await s.make().backlog()).pending,2)
  s.setMode('allow');await s.make().consolidate({includeToday:true});assert.equal((await s.make().backlog()).pending,0)
})

test('held old-day input survives retention and repeated refusal does not duplicate it',async t=>{
  const s=setup(t,[]),old=dayKey(new Date(Date.now()-86400000));s.logs.set(old,[row('blocked')])
  const m=s.make();await m.consolidate({includeToday:true});await m.consolidate({includeToday:true,retryRejected:true})
  assert.equal((await m.backlog()).held,1);assert.equal(s.state().extractionHeld.length,1);assert.equal(s.logs.has(old),true)
  s.setMode('allow');await m.consolidate({includeToday:true,retryRejected:true});assert.equal(s.logs.has(old),false)
})

test('legacy partial-window checkpoints and idle successes preserve meaning',async t=>{
  const s=setup(t,[row('already done'),row('blocked'),row('done idle','private:10000003'),row('healthy','private:10000003')])
  s.write({items:[],processed:{[dayKey()]:{offset:0,end:4,chats:{'private:10000002':1},idle:[[2,3]]}}})
  const m=s.make();await m.consolidate({includeToday:true})
  assert.equal(s.calls.length,2);assert.ok(s.calls.every(x=>!x.includes('already done')&&!x.includes('done idle')))
  assert.equal((await m.backlog()).pending,1)
  s.setMode('allow');await m.consolidate({includeToday:true,retryRejected:true});assert.equal((await m.backlog()).pending,0)
})

for (const idle of [false, true]) test(`${idle ? 'idle' : 'scheduled'}: forgetting during a rejected request cannot hold or complete stale rows`, async t => {
  const rows = [row('blocked'), row('healthy', 'private:10000003')]
  const s = setup(t, rows), m = s.make()
  s.onAsk(() => { rows[0].forgottenAt = Date.now() })
  if (idle) await m.tick(); else assert.equal((await m.consolidate({ includeToday: true })).ok, false)
  assert.equal((await m.backlog()).held, 0)
  assert.equal((await m.backlog()).pending, 1)
  s.onAsk(null)
  await m.consolidate({ includeToday: true })
  assert.equal((await m.backlog()).pending, 0)
})

test('exhausted gist quota on an older day does not block remaining extraction quota', async t => {
  const s = setup(t, [row('healthy')], { gistEnabled: true, gistDailyBatches: 0 })
  const old = dayKey(new Date(Date.now() - 86400000))
  s.logs.set(old, [row('already done')])
  s.write({ items: [], processed: { [old]: { offset: 1, end: 1, chats: {} } }, extractBatches: { day: dayKey(), count: 22 } })
  const m = s.make(), result = await m.consolidate({ includeToday: true })
  assert.equal(result.ok, true)
  assert.equal(s.calls.length, 1)
  assert.match(s.calls[0], /healthy/)
  assert.equal((await m.backlog()).pending, 0)
  assert.equal(s.logs.has(old), true, 'uncompressed old log remains available')
})

test('a failed old-log compression stops further compression attempts, but not extraction', async t => {
  const s = setup(t, [row('healthy')], { gistEnabled: true, gistDailyBatches: 6 })
  const days = [2, 1].map(n => dayKey(new Date(Date.now() - n * 86400000)))
  for (const d of days) s.logs.set(d, [row('already done')])
  s.write({ items: [], processed: Object.fromEntries(days.map(d => [d, { offset: 1, end: 1, chats: {} }])) })
  const m = s.make()
  await m.consolidate({ includeToday: true })
  assert.equal(s.calls.length, 1)
  assert.equal((await m.backlog()).pending, 0)
  assert.equal(s.state().gistBatches.count, 1, 'one malformed gist must not be retried on every old day')
  assert.ok(days.every(d => s.logs.has(d)))
})

test('long single-chat conversation holds only rejected middle batch and retries cleanly', async t => {
  const rows = [
    ...Array.from({ length: 80 }, (_, i) => row(`healthy-pre-${i}`)),
    ...Array.from({ length: 80 }, (_, i) => row(`blocked-mid-${i}`)),
    ...Array.from({ length: 80 }, (_, i) => row(`healthy-post-${i}`)),
  ]
  const s = setup(t, rows)
  const m = s.make()
  await m.consolidate({ includeToday: true })
  assert.equal(s.calls.length, 3)
  assert.equal((await m.backlog()).held, 80)
  assert.equal((await m.backlog()).pending, 80)

  await m.consolidate({ includeToday: true })
  assert.equal(s.calls.length, 3, 'scheduled sweep must not re-run held middle batch')

  s.setMode('allow')
  await m.consolidate({ includeToday: true, retryRejected: true })
  assert.equal(s.calls.length, 4)
  assert.match(s.calls[3], /blocked-mid-/)
  assert.equal((await m.backlog()).held, 0)
  assert.equal((await m.backlog()).pending, 0)
})

test('legacy extractionHeld and processed window migrate cleanly under shared multi-platform owner scope without replaying done rows', async t => {
  const sharedIdentity = {
    owner: () => 'owner-p1',
    isOwner: (id) => id === 'owner-p1',
    isValid: (id) => id === 'owner-p1',
    lookup: (p, a) => ((p === 'qq' && a === '10000001') || (p === 'feishu' && a === 'ou_owner')) ? 'owner-p1' : null,
    accountsOf: (id) => id === 'owner-p1'
      ? [{ platform: 'qq', account: '10000001' }, { platform: 'feishu', account: 'ou_owner' }]
      : [],
    accountOn: (id, plat) => id === 'owner-p1' ? (plat === 'feishu' ? 'ou_owner' : '10000001') : '',
  }
  const now = Date.now() - 3600000
  const rows = [
    { chatId: 'private:10000001', uid: '10000001', who: '主人', text: 'legacy done', t: now },
    { chatId: 'private:10000001', uid: '10000001', who: '主人', text: 'legacy blocked', t: now + 1000 },
    { chatId: 'feishu:private:ou_owner', uid: 'ou_owner', who: '主人', text: 'feishu healthy', t: now + 2000 },
  ]
  const s = setup(t, rows, { multiPlatformPrivateSession: true }, { identity: sharedIdentity })
  const today = dayKey()
  s.write({
    items: [],
    processed: { [today]: { offset: 0, end: 3, chats: { 'private:10000001': 1 }, idle: [] } },
    extractionHeld: [{ day: today, chatId: 'private:10000001', indices: [1], at: now }],
  })
  const m = s.make()
  assert.equal((await m.backlog()).held, 1)
  assert.equal((await m.backlog()).pending, 2)

  await m.consolidate({ includeToday: true })
  assert.equal(s.calls.length, 1)
  assert.match(s.calls[0], /feishu healthy/)
  assert.doesNotMatch(s.calls[0], /legacy done|legacy blocked/)
  assert.equal((await m.backlog()).held, 1)
  assert.equal((await m.backlog()).pending, 1)

  s.setMode('allow')
  await m.consolidate({ includeToday: true, retryRejected: true })
  assert.equal(s.calls.length, 2)
  assert.match(s.calls[1], /legacy blocked/)
  assert.doesNotMatch(s.calls[1], /legacy done/)
  assert.equal((await m.backlog()).held, 0)
  assert.equal((await m.backlog()).pending, 0)
})

for (const mode of ['sensitive', 'safety']) test(`${mode}: 网关新错误码也算内容拒绝，行同样进 held 而不是被当成普通失败`, async (t) => {
  const s = setup(t, [row('blocked'), row('healthy', 'private:10000003')])
  s.setMode(mode)
  const m = s.make()
  await m.consolidate({ includeToday: true })
  assert.equal((await m.backlog()).held, 1, mode)
  assert.equal((await m.backlog()).pending, 1, mode)
})
