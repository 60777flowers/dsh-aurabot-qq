import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFakeDsh } from './helpers/fake-dsh.js'
import { normalize } from '../src/core/config.js'
const root=mkdtempSync(join(tmpdir(),'aurabot-image-receipt-'))
process.env.AURABOT_WORKSPACE=join(root,'workspace')
const {createHub}=await import('../src/chat/hub.js')

function setup(t,{dryRun=false,failGateway=false,blocked=false,onCall=null}={}) {
  const dir=mkdtempSync(join(root,'data-'));process.env.AURABOT_DATA_DIR=dir
  const fake=createFakeDsh({brain:async()=>''}),calls=[],logs=[]
  const cfg=normalize({enabled:true,setupDone:true,dryRun,ownerQQ:'10000001',botQQ:'20000001',voice:{enabled:false},stickers:{enabled:false,autoChance:0},merge:{enabled:false},snowluma:{autoStart:false,autoAttach:false,dir:join(root,'unused')}})
  const hub=createHub({dsh:fake.ctx,getConfig:()=>cfg,log:Object.fromEntries(['info','warn','debug','error'].map(k=>[k,(...s)=>logs.push(s.join(' '))])),
    hooks:blocked?{send:()=>null}:undefined,
    onebot:{connected:true,async call(action,params){calls.push({action,params});onCall?.(action,params);if(failGateway)throw new Error('request timed out');return {message_id:calls.length}}}})
  const old=globalThis.fetch
  globalThis.fetch=async u=>new Response(String(u).endsWith('bad.jpg')?'':'image-bytes',{status:String(u).endsWith('bad.jpg')?502:200})
  t.after(()=>{globalThis.fetch=old;hub.dispose();fake.dispose();rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:50})})
  return {hub,calls,logs,rows:()=>hub.chatLogDays().flatMap(d=>hub.chatLogOf(d))}
}
const image=name=>`![图片](http://1.1.1.1/${name}.jpg)`
test('image download failure reports failure and never records an unsent image',async t=>{
  const s=setup(t),r=await s.hub.deliver('private:10000001',image('bad'),{own:true})
  assert.equal(s.calls.length,0);assert.equal(r.failed,1);assert.match(r.errors[0],/502/);assert.equal(s.rows().length,0)
})
test('partial image success keeps only actual delivery; no successful image is retried',async t=>{
  const s=setup(t)
  const r=await s.hub.deliver('private:10000001',[image('good'),image('bad')].join('\n\n'),{own:true})
  assert.equal(s.calls.length,1);assert.equal(r.failed,1)
  assert.equal(s.rows().length,1);assert.equal((s.rows()[0].text.match(/\[image\]|\[图片[^\]]*\]/g)||[]).length,1)
})
for(const opt of [{dryRun:true},{blocked:true}])test(`suppressed output is not sent history: ${JSON.stringify(opt)}`,async t=>{
  const s=setup(t,opt),r=await s.hub.deliver('private:10000001',image('good'),{own:true})
  assert.equal(s.calls.length,0);assert.equal(s.rows().length,0);assert.equal(r.failed||0,0)
})
test('ambiguous gateway timeout never retries and never records confirmed delivery',async t=>{
  const s=setup(t,{failGateway:true}),r=await s.hub.deliver('private:10000001',image('good'),{own:true})
  assert.equal(s.calls.length,1);assert.equal(r.failed,1);assert.equal(s.rows().length,0)
})
test('rich partial delivery (text ok + image failed) avoids duplicate failures and keeps onDelivered/chatLog',async t=>{
  const s=setup(t)
  let delivered=0
  const r=await s.hub.deliver('private:10000001','文本先行\n\n'+image('bad'),{rich:true,own:true,onDelivered:()=>{delivered++}})
  assert.equal(s.calls.length,1)
  assert.equal(r.sentCount,1)
  assert.equal(r.failed,1)
  assert.equal(r.errors.length,1)
  assert.match(r.errors[0],/502/)
  assert.equal(delivered,1)
  assert.equal(s.rows().length,1)
  assert.match(s.rows()[0].text,/文本先行/)
})
test('rich delivery settles outbound guard once even if isCurrent flips false as the last item finishes',async t=>{
  let active=true
  const settled=[]
  const s=setup(t,{onCall:()=>{active=false}})
  s.hub.setOutboundGuard(()=>({action:'allow',settle:outcome=>settled.push(outcome)}))
  const r=await s.hub.deliver('private:10000001','文本先行',{rich:true,sourceModule:'test-mod',isCurrent:()=>active})
  assert.equal(s.calls.length,1)
  assert.equal(r.sentCount,1)
  assert.deepEqual(settled,['sent'])
})
