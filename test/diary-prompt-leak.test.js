// 空间日记把这一轮的提示词当正文发出去：#654
// 背景：beta 80cd7fc 的旧日记路径里，模型偶尔把「【写空间日记】现在是 …」
// 「今天你在 QQ 上的聊天片段…」「请用你自己的口吻写…」连同正文一起复读，
// 旧代码只清 ||| 和标签，整段提示词就跟着说说一起发布了。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stripPromptLeak } from '../src/features/qzone.js'

const PARTS = [
  '【写空间日记】现在是 12 月 1 日 21:30。',
  '今天你在 QQ 上的聊天片段（「我」是你自己）：\n08:15 主人：早\n08:16 我：早呀',
  '请用你自己的口吻写一条 QQ 空间说说，第一人称，30~120 个字，像真人随手发的动态：可以写今天发生的小事、心情、想吃的白米饭。',
  '不要分条、不要 |||、不要 <voice>/<sticker> 标记、不要 Markdown、不要加引号，只输出说说正文本身。',
]

test('提示词整段复读在前：只留正文', () => {
  const leaked = [...PARTS].join('\n\n') + '\n\n今天风大，楼下的银杏一夜之间掉了一半，扫都扫不及。'
  assert.equal(stripPromptLeak(leaked, PARTS), '今天风大，楼下的银杏一夜之间掉了一半，扫都扫不及。')
})

test('正文在前、提示词混在后面段落：正文留下，提示词段落丢掉', () => {
  const mixed = `今天风大，银杏掉了一半。\n\n${PARTS[0]}\n\n${PARTS[2]}`
  assert.equal(stripPromptLeak(mixed, PARTS), '今天风大，银杏掉了一半。')
})

test('聊天片段被复读时单独按行删掉', () => {
  const leaked = `今天风大。\n\n08:15 主人：早\n08:16 我：早呀`
  assert.equal(stripPromptLeak(leaked, PARTS), '今天风大。')
})

test('正常正文原样返回，不误伤', () => {
  const body = '今天风大，银杏掉了一半。\n\n想吃白米饭了，晚上煮一锅。'
  assert.equal(stripPromptLeak(body, PARTS), body)
})
