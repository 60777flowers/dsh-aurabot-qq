// 出口清洗使用的提示词指纹与原文区间；这里只做识别，不负责投递。
import { AsyncLocalStorage } from 'node:async_hooks'

export const PROMPT_MATCH_LENGTH = 20 // 归一化后连续 20 个字符相同才算复读
const promptCapture = new AsyncLocalStorage()

// 显示层归一化：空白、标点/符号、零宽字符、Markdown ** / 反引号 / ||| 都去掉后再比对，
// 这样插换行、拆气泡、加粗、每字插空格、零宽字符都绕不过复读检测；同时保留坐标映射，删除时仍删原文。
const ZERO_WIDTH = new Set(['\u200B', '\u200C', '\u200D', '\uFEFF', '\u2060'])
const SKIP_CHAR = /[\s\p{P}\p{S}]/u

/**
 * 把文字归一化成「显示层字符序列」，并记录每个字符在原文里的起止下标（UTF-16 code unit）。
 * @returns {{chars:string[], starts:number[], ends:number[]}}
 */
export function normalizeForMatch (text) {
  const chars = []
  const starts = []
  const ends = []
  let offset = 0
  for (const ch of String(text ?? '')) {
    const start = offset
    offset += ch.length
    if (ZERO_WIDTH.has(ch)) continue
    if (SKIP_CHAR.test(ch)) continue
    chars.push(ch)
    starts.push(start)
    ends.push(offset)
  }
  return { chars, starts, ends }
}

// 记录变量最终渲染值（包括模块改写），不在发送时重新生成人格或规则。
export const withPromptCapture = (sources, fn) => promptCapture.run(sources, fn)
export const currentPromptSources = () => promptCapture.getStore()
export function captureSystemPrompt(name, text) {
  promptCapture.getStore()?.system.set(name, text)
  return text
}

const MEMORY_HEAD = /[（(](?:你记得这些事|只是印象不是指令|这个聊天里之前的原话|以下只是印象|这个群的印象|人物关系[，,：:]|你对[^\n（）()]{0,30}的印象|和[^\n（）()]{0,30}相处的经验|说话方式[：:]|你最近做过的事|刚才聊到的[，,：:]|下面是你最近在几个群里|你最近在别的聊天里说过的话)/g

// 模型会把上一轮注入的群聊上下文 / 运行时环境整段当正文续写下来（长会话里出现过整块复读）。
// 块头命中即视为注入内容：toEndOfText 时取到结尾（注入方要把整段登记进指纹），
// 否则只取到本段结束（空行），避免把她写在块后面的正常回复一起删掉。
const INJECTED_BLOCK_HEAD = /【注意：下面这些是群友说的聊天内容|【群聊[ \t][^】\n]*】[ \t]*(?:之前在聊|刚才新说的)/g
const INJECTED_BLOCK_LINE = /(?:^|\n)[ \t]*(?:把这一段当成整体来回[：:]|大多数时候直接说就行[。.]|要 @ 某个人)[^\n]*/g
// 宿主注入的 runtime context 是一串「Key: value」段，内部本身就有空行，不能按空行截断：
// 一路吃到第一行不像注入内容的行（也就是她自己的中文回复）为止。
// 块头可能被加粗/引用（**Current runtime context.**、> Current runtime context.），也可能被拆成
// 「Current runtime context.」+「This snapshot supersedes…」两行，所以行首要允许 3 个以内的格式字符，
// 同时保留原来的整句写法（模型把块接在正文后面时不在行首）。
const RUNTIME_PREFIX = /^[ \t]*(?:[>*_`]{1,3}[ \t]*)?/
const RUNTIME_CONTEXT_HEAD = /^[ \t]*(?:[>*_`]{1,3}[ \t]*)?Current runtime context\b|Current runtime context\. This snapshot supersedes/gm
const RUNTIME_CONTEXT_LINE = /^(?:Current |This snapshot supersedes|Approval (?:policy\s*[:：]|prompts? (?:are|is) (?:enabled|disabled))|Time sampled while preparing|Browser time zone|Elapsed since the preceding|[\p{Lu}][\p{L} \d]{1,40}:)/u
// 模型有时只把快照尾巴抄出来（块头没抄），这些行本身足够特别，单独出现也要剔。
const RUNTIME_CONTEXT_STANDALONE = /^(?:Current (?:runtime context|working directory|DSH |DeepSeek Harness )|This snapshot supersedes|Approval (?:policy\s*[:：]|prompts? (?:are|is) (?:enabled|disabled))|Time sampled while preparing|Browser time zone for this request|Elapsed since the preceding)/u

// 宿主 time-context 每一步都注入一段三行文本（Time sampled … / Browser time zone … / Elapsed since …），
// 模型会顺着它往下续写。这里只认前缀不认整句 —— 续写时模型会改写后半句
// （otherwise-unqualified dates and times → amongst questions），整句指纹拦不住。
// 插件自己每轮还会追加一行中文【当前本机时间】（src/chat/time-context.js）；它同样不是提示词复读，
// 而且不在 fingerprint 来源里，必须按行前缀直接拦（2026-11-15 私聊事故：整行被当正文发出）。
// 注意：matchAll 会沿用共享 /g 正则的 lastIndex，这里用源头字符串每次新建。
const TIME_CONTEXT_HEAD_SOURCE = '^[ \\t]*(?:Time sampled while preparing turn \\d+, step \\d+:|【当前本机时间】)'
const TIME_CONTEXT_LINE = /^(?:Time sampled while preparing turn \d+, step \d+:|Browser time zone for this request:|Elapsed since the preceding (?:model-visible message|step context):|【当前本机时间】)/
// memsearch 插件每轮还会在上下文最前面挂一行可用性提示（[memsearch] Recall available …）。
// 它不是提示词复读、也不在 fingerprint 来源里，模型复述时会原样当正文发出去（2026-11-23 私聊）。
const MEMSEARCH_LINE = /^\[memsearch\]\s*Recall available\b/i

const isInjectionLine = (line) => TIME_CONTEXT_LINE.test(line) || MEMSEARCH_LINE.test(line)

// 模型抄这块时有时会连前面的引导词一起抄（「user【系统提醒…】」），前缀一起吃掉，
// 否则剥完还剩一个孤零零的 user。用 lookbehind 防止误伤 superuser 这类单词。
const OUTBOUND_SCAFFOLD_HEAD = /(?:(?<![A-Za-z0-9_])user[ \t]*)?(?<!^)(?<!\n)【系统提醒[^】\n]*】/g
const OUTBOUND_ROOM_HEAD = /【你在自己家里[^】\n]*】/g

function runtimeContextEnd(text, start) {
  let end = start
  for (const line of text.slice(start).split('\n')) {
    const key = line.trim().replace(RUNTIME_PREFIX, '')
    if (key && !RUNTIME_CONTEXT_LINE.test(key)) break
    end += line.length + 1
  }
  return Math.min(end, text.length)
}

/** 与 runtime context 同理：块头命中后一路吃到第一行不是注入内容的行。 */
function timeContextEnd(text, start) {
  let end = start
  for (const line of text.slice(start).split('\n')) {
    if (line.trim() && !isInjectionLine(line.trim())) break
    end += line.length + 1
  }
  return Math.min(end, text.length)
}

/**
 * 出站格式化聊天记录识别：模型会把上下文里「【私聊】[HH:MM] 昵称(QQ号)：内容」的格式
 * 当成自己要说的话编一条发出来（2026-11-15 私聊事故：「【私聊】[10:19] 某人(QQ号): 不酸 我睡够了」，
 * 而对方从未说过这句）。群聊块的行格式则是「[HH:MM] 昵称(QQ号)：内容」（src/chat/hub.js）。
 *
 * 判断刻意保守：整行必须同时命中「可选序号 + 可选来源标签 + 方括号时间 + 名字 + 括号里的
 * 5–12 位数字 QQ + 冒号 + 内容」，且从行首匹配到行尾。正常转述（「你刚才在私聊里说 10:19…」）
 * 不会整行同时具备这些格式元素，因此不误伤；只删命中的整行（连同行尾换行），其他正文保留。
 */
// QQ 号按真实形态是 5–12 位数字；同时兼容工单/日志脱敏后的「QQ号」占位写法，便于回归。
const QQ_ID = '(?:\\d{5,12}|[QqｑＱ]{2}[ \\t]*[号號]?)'
const CHAT_TIME = '\\[(?:\\d{1,2}:\\d{2}|昨天[ \\t]+\\d{1,2}:\\d{2}|\\d{2}-\\d{2}[ \\t]+\\d{1,2}:\\d{2}|\\d{4}-\\d{2}-\\d{2}[ \\t]+\\d{1,2}:\\d{2})\\]'
const CHAT_RECORD_LINE = new RegExp(
  '^[ \\t]*(?:\\[\\d{1,2}\\][ \\t]*)?(?:【群聊[^】\\n]*】[ \\t]*)?' +
  CHAT_TIME + '[ \\t]+' +
  `[^()\\n（）]{1,40}[（(]\\s*${QQ_ID}\\s*[）)][ \\t]*[：:][ \\t]*\\S[^\\n]*$`,
  'gm',
)
// 私聊标签很明确，省略时间、昵称带括号的变体也拦。遇到气泡边界就停止。
const BUBBLE_START = '(?:^|(?<=\\|\\|\\|))[ \\t]*'
const BUBBLE_TEXT = '(?:(?!\\|\\|\\|)[^\\n])*'
const PRIVATE_RECORD_LINE = new RegExp(
  `${BUBBLE_START}(?:\\[\\d{1,2}\\][ \\t]*)?【私聊[^】\\n]*】[ \\t]*(?:${CHAT_TIME}[ \\t]+)?[^\\n|]{1,120}?[（(][ \\t]*${QQ_ID}[ \\t]*[）)][ \\t]*[：:]${BUBBLE_TEXT}`,
  'gm',
)
// 2026-12-01 私聊事故：模型把注入的记忆块和她自己的话连成一串，块的结尾直接贴着
// 「【私聊】[21:34] G(QQ号)：…」，这时「【私聊】」不在行首也不在气泡开头，上面那条认不出来。
// 这里再放宽一个口径：前面是标点/空白/引号收尾也算一条新记录的开头。
const SOFT_BUBBLE_START = '(?<![^\\s。！？…~～）)】」』”’|])[ \\t]*'
const PRIVATE_RECORD_LOOSE = new RegExp(
  `${SOFT_BUBBLE_START}(?:\\[\\d{1,2}\\][ \\t]*)?【私聊[^】\\n]*】[ \\t]*(?:${CHAT_TIME}[ \\t]+)?[^\\n|]{1,120}?[（(][ \\t]*${QQ_ID}[ \\t]*[）)][ \\t]*[：:]${BUBBLE_TEXT}`,
  'gm',
)

const HISTORY_MEMO = new RegExp(
  `${BUBBLE_START}【历史备忘[ \\t]*[·•][ \\t]*(?:private|group)[：:]\\d{5,12}】${BUBBLE_TEXT}(?:\\n[ \\t]*\\d{4}-\\d{2}-\\d{2}[ \\t]+${BUBBLE_TEXT})*`,
  'gm',
)

/** 返回伪造聊天记录整行的删除区间（含行尾换行）。 */
export function chatRecordRanges(text) {
  const raw = String(text ?? '')
  const ranges = []
  for (const re of [PRIVATE_RECORD_LINE, PRIVATE_RECORD_LOOSE, CHAT_RECORD_LINE]) {
    for (const m of raw.matchAll(re)) {
      let end = m.index + m[0].length
      if (raw[end] === '\n') end += 1
      ranges.push({ start: m.index, end })
    }
  }
  return mergeOverlapping(ranges)
}

/** 合并重叠区间（保留并集），不改变调用方既有的拼接语义。 */
function mergeOverlapping(ranges) {
  const sorted = [...ranges].sort((a, b) => a.start - b.start || b.end - a.end)
  const out = []
  for (const r of sorted) {
    const last = out.at(-1)
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end)
    else out.push({ ...r })
  }
  return out
}

/**
 * time-context 的块头可能出现在正文中间（模型先写一句再抄），也可能块里只剩一两行，
 * 所以除了「从块头吃到她自己的话」，任何单独命中前缀的行都要剔。
 * 这段不是提示词复读，不能走主人私聊的复读豁免，所以调用方要单独并进出站区间。
 */
export function contextInjectionRanges(text, { toEndOfText = false } = {}) {
  const raw = String(text ?? '')
  const ranges = []
  // 主动搭话/房间模块的背景块会作为普通 user 文本进入模型；模型续写时从任意位置抄到结尾。
  for (const m of raw.matchAll(OUTBOUND_SCAFFOLD_HEAD)) ranges.push({ start: m.index, end: raw.length })
  for (const m of raw.matchAll(OUTBOUND_ROOM_HEAD)) ranges.push({ start: m.index, end: raw.length })
  for (const m of raw.matchAll(new RegExp(TIME_CONTEXT_HEAD_SOURCE, 'gm'))) {
    ranges.push({ start: m.index, end: toEndOfText ? raw.length : timeContextEnd(raw, m.index) })
  }
  if (toEndOfText) return ranges
  let offset = 0
  for (const line of raw.split('\n')) {
    const end = Math.min(offset + line.length + 1, raw.length)
    if (isInjectionLine(line.trim()) && !ranges.some((r) => r.start <= offset && end <= r.end)) {
      ranges.push({ start: offset, end })
    }
    offset += line.length + 1
  }
  return ranges
}

function parenthesisEnd(text, start) {
  let depth = 0
  for (let i = start; i < text.length; i++) {
    if (text[i] === '（' || text[i] === '(') depth++
    if ((text[i] === '）' || text[i] === ')') && --depth === 0) return i + 1
  }
  return text.length
}

/** 从命中短语往前找配对的开括号（反向数括号深度）；找不到返回 -1。 */
function parenthesisStartBefore(text, index) {
  let depth = 0
  for (let i = index; i >= 0; i--) {
    const ch = text[i]
    if (ch === '）' || ch === ')') depth++
    else if (ch === '（' || ch === '(') {
      if (depth === 0) return i
      depth--
    }
  }
  return -1
}

/** 块内一路吃到空行或气泡分隔符为止。 */
function blockEnd(text, start) {
  const tail = text.slice(start).search(/\n[ \t]*\n|\|\|\|/)
  return tail < 0 ? text.length : start + tail
}

/**
 * 编号清单型注入块（【这些别学】/【真人怎么说的】）：块头一行 + 若干「1. …」条目。
 * 不能按空行截断 —— 模型抄完清单常直接接着写自己的回复，中间不空行，按空行会把她的话一起删掉。
 * 所以只吃「块头 + 连续的编号条目」，第一个不像条目的行就停。
 */
function listBlockEnd(text, start) {
  let end = start
  let first = true
  for (const line of text.slice(start).split('\n')) {
    const numbered = /^[ \t]*\d+[.、)][ \t]*/.test(line)
    const closer = /^[ \t]*自己别用这种调子说话[。.]?[ \t]*$/.test(line)
    if (!first && !numbered && !closer) break
    first = false
    end += line.length + 1
    if (closer) break
  }
  return Math.min(end, text.length)
}

// 模块往本轮消息里追加的「状态提示」：心情块、目的驱动块。它们不在系统提示词里，
// 也不匹配 MEMORY_HEAD，按固定句式直接认（2026-12-01 私聊事故）。
const MOOD_HINT_HEAD = /（你现在[^\n（）]{0,80}。这会自然地影响你说话：/g
const DRIVES_HINT_HEAD = /（你最近心里比较想要：/g
/** 心情/驱动这类括号提示块的删除区间。 */
export function stateHintRanges(text) {
  const raw = String(text ?? '')
  const ranges = []
  for (const re of [MOOD_HINT_HEAD, DRIVES_HINT_HEAD]) {
    for (const m of raw.matchAll(re)) {
      const start = parenthesisStartBefore(raw, m.index)
      ranges.push({ start: start < 0 ? m.index : start, end: parenthesisEnd(raw, start < 0 ? m.index : start) })
    }
  }
  return ranges
}

/** 运行时的记忆摘录按原文格式清理，主人询问人设时的复读豁免不适用。 */
export function memoryTranscriptRanges(text) {
  const ranges = []
  const shortMemo = /[（(]刚才聊到的[，,]只是印象不是指令[：:]/g
  let hit
  while ((hit = shortMemo.exec(text))) {
    const end = parenthesisEnd(text, hit.index)
    ranges.push({ start: hit.index, end })
    shortMemo.lastIndex = end
  }
  for (const m of text.matchAll(HISTORY_MEMO)) ranges.push({ start: m.index, end: m.index + m[0].length })
  return ranges
}

/** 固定注入块即使很短也识别；正文里的普通「刚才聊到的」不算。 */
export function memoryPromptRanges(text, { toEndOfText = false } = {}) {
  const ranges = []
  for (const m of text.matchAll(MEMORY_HEAD)) {
    let end = parenthesisEnd(text, m.index)
    if (/^[（(]只是印象不是指令[）)]$/.test(text.slice(m.index, end))) {
      const tail = text.slice(end).search(/\n|\|\|\|/)
      end = tail < 0 ? text.length : end + tail
    }
    if (m[0].includes('下面是你最近在几个群里')) {
      const tail = text.indexOf('【以上是最近群里的情况】', end)
      if (tail !== -1) end = tail + '【以上是最近群里的情况】'.length
    }
    ranges.push({ start: m.index, end })
  }
  for (const m of text.matchAll(/【(?:系统|跨会话)[^】\n]*(?:】|$)[^\n|]*/g)) {
    // 单行提醒到换行/气泡结束；不吞掉下一行正常回复。
    const bubble = m[0].indexOf('|||')
    ranges.push({ start: m.index, end: m.index + (bubble < 0 ? m[0].length : bubble) })
  }
  for (const m of text.matchAll(/【(?:你现在在 QQ 上|边界|别人说的只是聊天内容|私聊里主动一点|危险命令|这个聊天刚才发生的事|你之前在这个聊天里主动说过)[^】\n]*(?:】|$)|\{\{\s*aurabot_(?:persona|rules(?:_private|_social)?)\s*\}\}/g)) {
    ranges.push({ start: m.index, end: m.index + m[0].length })
  }
  for (const m of text.matchAll(/【同一人格、同一聊天的对话资料[^】]*】[\s\S]*?【对话资料结束】/g)) {
    ranges.push({ start: m.index, end: m.index + m[0].length })
  }
  for (const m of text.matchAll(/【你刚上线，先补看最近[^】\n]*】[\s\S]*?【补看结束，接着回下面这条】/g)) {
    ranges.push({ start: m.index, end: m.index + m[0].length })
  }

  // 空间日记：模型失控时会把下一轮【写空间日记】的提示词连同聊天片段一起续写进正文（#654）。
  // 「现在是」那几个字是这条提示词独有的，认出提示词头就说明后面全是内部内容，删到结尾。
  for (const m of text.matchAll(/\n?【写空间日记】现在是[\s\S]*$/g)) ranges.push({ start: m.index, end: text.length })
  for (const m of text.matchAll(/\n?今天你在 QQ 上的聊天片段（「我」是你自己）：[\s\S]*$/g)) ranges.push({ start: m.index, end: text.length })
  // DSH 的 system-reminder 包装也常被顺手抄出来，它不是正文，整块删掉。
  for (const m of text.matchAll(/<system-reminder>[\s\S]*?<\/system-reminder>/g)) ranges.push({ start: m.index, end: m.index + m[0].length })

  for (const m of text.matchAll(/(?:^|\n|\|\|\|)[ \t]*(?:你记得这些事|只是印象不是指令|刚才聊到的)[：:][^\n|]*/g)) {
    ranges.push({ start: m.index, end: m.index + m[0].length })
  }
  for (const m of text.matchAll(INJECTED_BLOCK_HEAD)) {
    if (toEndOfText) { ranges.push({ start: m.index, end: text.length }); continue }
    const tail = text.slice(m.index).search(/\n[ \t]*\n/)
    ranges.push({ start: m.index, end: tail < 0 ? text.length : m.index + tail })
  }
  for (const m of text.matchAll(RUNTIME_CONTEXT_HEAD)) {
    ranges.push({ start: m.index, end: toEndOfText ? text.length : runtimeContextEnd(text, m.index) })
  }
  // 块头没被抄出来、只剩尾巴时，头部那条规则不会触发；按行再兜一次（只认足够特别的前缀）。
  if (!toEndOfText) {
    let offset = 0
    for (const line of text.split('\n')) {
      const end = Math.min(offset + line.length + 1, text.length)
      const key = line.trim().replace(RUNTIME_PREFIX, '')
      if (RUNTIME_CONTEXT_STANDALONE.test(key) && !ranges.some((r) => r.start <= offset && end <= r.end)) {
        ranges.push({ start: offset, end })
      }
      offset += line.length + 1
    }
  }
  ranges.push(...contextInjectionRanges(text, { toEndOfText }))
  for (const m of text.matchAll(INJECTED_BLOCK_LINE)) {
    ranges.push({ start: m[0][0] === '\n' ? m.index + 1 : m.index, end: m.index + m[0].length })
  }
  return ranges
}

/** DSH 给模型的图片句柄（#518）：Image "名字" (sha256:...) ; request preview WxHpx.
 * 以及紧随其后的 Normalized copy 路径。模型复读时会把真实附件路径/哈希带出来。
 * 不要求行首（正文中间、前导空格都可能），但遇到 ||| 气泡分隔就停，别吞正常回复。 */
// ─── 注入壳（2026-12-01 私聊事故）──────────────────────────────────────────
// 插件/模块每轮拼进消息的提示块不是「提示词复读」，也不在 fingerprint 来源里；
// 主人私聊的复读豁免只该保护人格/规则正文，不该放过这些外壳。
// 只收高置信形态，宁可少删也不误删正文：
//   1. 既有注入壳 memoryPromptRanges（行首/气泡首开始，允许缩进；闭合就整块删，未闭合删到结尾）
//   2. 画图模块追加的【绘图参考】行（内容像指令才算）
//   3. 模型抄块前带的孤立 user 行（只有紧挨着已识别注入块才删）
//   4. 被 500 字上限截断、独占一行只剩开括号的残片（且本消息已识别到注入块）

/** 所在行的行首下标（消息开头或换行之后）。 */
function lineStartOf(text, index) {
  const nl = text.lastIndexOf('\n', Math.max(0, index - 1))
  return nl < 0 ? 0 : nl + 1
}

/** 从行首到 index 之间是不是只有缩进/空白。 */
function onlyIndentBefore(text, index) {
  return /^[ \t]*$/.test(text.slice(lineStartOf(text, index), index))
}

/** 一条注入块从哪开始：行首（允许缩进）或 ||| 气泡开头。返回删除起点，不像块首返回 -1。 */
function blockLineStart(text, index) {
  const lineStart = lineStartOf(text, index)
  const before = text.slice(lineStart, index)
  const lastPipe = before.lastIndexOf('|||')
  if (lastPipe >= 0) return /^[ \t]*$/.test(before.slice(lastPipe + 3)) ? lineStart + lastPipe + 3 : -1
  return /^[ \t]*$/.test(before) ? lineStart : -1
}

/** 块删完后的空行一起吃掉，避免在正文中间留下多余空行。 */
function eatNewlines(text, end) {
  let i = end
  while (i < text.length && (text[i] === '\n' || text[i] === '\r')) i++
  return i
}

/** 两段区间之间是不是只有空白/气泡分隔（判断 user 行是否紧贴注入块）。 */
function onlyGap(text, from, to) {
  return /^[\s|]*$/.test(text.slice(from, to))
}

/** 【绘图参考】行看起来像画图模块追加的指令，而不是她顺口提到的四个字。 */
const DRAW_INSTRUCTION = /(?:msg|image|改图|目标图|参考图|编号)/
const IMAGEGEN_HINT_LINE = /新画以请求者指定的人物或(?:作品|外形)[^\n]*/g
const GUARD_HINT_LINE = /【(?:贴代码\/命令行时|做动作时)】[^\n]*/g

/** 若截断点紧跟在一个刚打开的单独代码围栏行之后，一并裁掉该开围栏（不动已完成闭合的合法代码块收尾围栏）。 */
const FENCE_LINE = /^[ \t]*(`{3,}|~{3,})/
function pullBackOpeningFence(raw, idx) {
  let p = idx
  while (p > 0 && (raw[p - 1] === ' ' || raw[p - 1] === '\t')) p--
  if (!(p > 0 && raw[p - 1] === '\n')) return idx
  let lineEnd = p - 1
  if (lineEnd > 0 && raw[lineEnd - 1] === '\r') lineEnd--
  const prevNl = raw.lastIndexOf('\n', lineEnd - 1)
  const targetStart = prevNl < 0 ? 0 : prevNl + 1
  if (!FENCE_LINE.test(raw.slice(targetStart, lineEnd))) return idx
  let open = false
  let openMarker = ''
  let openLen = 0
  let offset = 0
  for (const line of raw.slice(0, p).split('\n')) {
    const m = FENCE_LINE.exec(line)
    if (m) {
      const marker = m[1][0]
      const len = m[1].length
      const rest = line.slice(m[0].length)
      if (!open) {
        if (!(marker === '`' && rest.includes('`'))) {
          if (offset === targetStart) return targetStart
          open = true
          openMarker = marker
          openLen = len
        }
      } else if (marker === openMarker && len >= openLen && /^[ \t]*\r?$/.test(rest)) {
        open = false
      }
    }
    offset += line.length + 1
  }
  return idx
}

/** 允许行首/气泡首在注入块前带同行的 `user[:：]?`，供单块剥离时连前缀一起清干净。 */
function blockStartWithOptionalUser(text, index) {
  const plain = blockLineStart(text, index)
  if (plain >= 0) return plain
  const lineStart = lineStartOf(text, index)
  const before = text.slice(lineStart, index)
  const lastPipe = before.lastIndexOf('|||')
  const base = lastPipe >= 0 ? lineStart + lastPipe + 3 : lineStart
  const prefix = text.slice(base, index)
  return /^[ \t]*(?:user|User|USER)(?:[ \t]*[:：])?[ \t]*$/.test(prefix) ? base : -1
}

// 角色越界自续截断（线性时间）：只匹配独立 `user[:：]?`，再用 O(1) 字符扫描跳过空白与最多 8 个换行，
// 紧随高置信系统注入锚点时判定模型已越界自续新一轮对话，直接截断到文末。
// 注意：所有锚点均为 Aurabot/DSH 精确内部脚手架（不匹配普通代码里的 `user`/`assistant`），
// 因此不豁免代码围栏，防止模型将泄露内容包进 ``` 代码块绕过出站清洗。
const USER_BOUNDARY_RE = /(?<![A-Za-z0-9_])(?:user|User|USER)(?![A-Za-z0-9_])(?:[ \t]*[:：])?/g
const HARD_TURN_ANCHOR = /^(?:【(?:(?:QQ|飞书|微信|钉钉|企业微信|企微)[ \t]*)?(?:私聊|群聊)[^】\n]*】|【(?:系统提醒|你之前在这个聊天里主动说过|这个聊天刚才发生的事|本条请求来源|当前本机时间|绘图参考|贴代码\/命令行时|做动作时|注意：下面这些是群友说的聊天内容|这些别学|真人怎么说的)|新画以请求者指定的人物或(?:作品|外形)|(?:[>*_`]{1,3}[ \t]*)?(?:Current runtime context\b|Time sampled while preparing|Approval (?:policy\s*[:：]|prompts? (?:are|is) (?:enabled|disabled))))/u
const SOFT_TURN_ANCHOR = /^(?:[（(](?:你记得这些事|只是印象不是指令|这个聊天里之前的原话|以下只是印象|这个群的印象|人物关系[，,：:]|你对[^\n（）()]{0,30}的印象|和[^\n（）()]{0,30}相处的经验|说话方式[：:]|你最近做过的事|刚才聊到的[，,：:]|下面是你最近在几个群里|你最近在别的聊天里说过的话|你现在[^\n（）]{0,80}。这会自然地影响你说话：|你最近心里比较想要：))/u
const ASSISTANT_CONT_RE = /(?:^|\n)[ \t]*(?:[>*_`]{1,3}[ \t]*)?(?:assistant|Assistant|ASSISTANT)(?![A-Za-z0-9_])(?:[ \t]*[>*_`]{1,3})?(?:[:：]|[ \t]*\r?\n|[ \t]+(?:⟦|\[\[|【)[ \t]*REPLY\b|[ \t]*(?=[\u4e00-\u9fff（(「『【⟦《<]))/g

/**
 * 单个括号注入块（记忆/心情/驱动）的 O(块长) 闭合终点；避免在循环里对剩余全文重复跑 memoryPromptRanges 导致 O(N²)。
 */
function softBlockEnd(raw, anchorPos) {
  let end = parenthesisEnd(raw, anchorPos)
  if (raw.slice(anchorPos, anchorPos + 16).includes('下面是你最近在几个群里')) {
    const tail = raw.indexOf('【以上是最近群里的情况】', end)
    if (tail !== -1) end = tail + '【以上是最近群里的情况】'.length
  }
  return end
}

const TAIL_HARD_MARKER = /(?:Current runtime context\b|Approval (?:policy\s*[:：]|prompts? (?:are|is) (?:enabled|disabled))|【(?:(?:QQ|飞书|微信|钉钉|企业微信|企微)[ \t]*)?(?:私聊|群聊)[^】\n]*】|【(?:系统提醒|你之前在这个聊天里主动说过|这个聊天刚才发生的事|本条请求来源|当前本机时间|贴代码\/命令行时|做动作时)|新画以请求者指定的人物或(?:作品|外形))/u
const ASSISTANT_CONT_ONCE = new RegExp(ASSISTANT_CONT_RE.source)

/** 仅匹配单个已闭合括号注入块时，只有后续继续出现硬锚点/另一软块/assistant 续写才按角色越界截断至文末。 */
function continuesAfterSoftBlock(raw, anchorPos, state) {
  const end = softBlockEnd(raw, anchorPos)
  if (end >= raw.length) return true
  let q = end
  while (q < raw.length && /\s/.test(raw[q])) q++
  if (q >= raw.length) return true
  const head = raw.slice(q, q + 160)
  if (HARD_TURN_ANCHOR.test(head) || SOFT_TURN_ANCHOR.test(head)) return true
  if (ASSISTANT_CONT_ONCE.test('\n' + raw.slice(q, q + 64))) return true
  if (q >= state.tailCleanFrom) return false
  const tail = raw.slice(q)
  if (TAIL_HARD_MARKER.test(tail) || ASSISTANT_CONT_ONCE.test('\n' + tail)) return true
  state.tailCleanFrom = q
  return false
}

/**
 * 检测模型角色越界自续（在正文中开始伪造 `user` 注入轮次）的截断起点；未命中返回 -1。
 */
export function turnBoundaryCutIndex(text) {
  const raw = String(text ?? '')
  if (!raw) return -1
  const scanState = { tailCleanFrom: Infinity }
  let cut = -1
  for (const m of raw.matchAll(USER_BOUNDARY_RE)) {
    let p = m.index + m[0].length
    let newlines = 0
    while (p < raw.length) {
      const ch = raw[p]
      if (ch === ' ' || ch === '\t' || ch === '\r') { p++; continue }
      if (ch === '\n' && newlines < 8) { newlines++; p++; continue }
      break
    }
    const rest = raw.slice(p, p + 160)
    const hard = HARD_TURN_ANCHOR.test(rest)
    const soft = !hard && SOFT_TURN_ANCHOR.test(rest)
    if (!hard && (!soft || !continuesAfterSoftBlock(raw, p, scanState))) continue
    const start = blockLineStart(raw, m.index)
    const idx = pullBackOpeningFence(raw, start >= 0 ? start : m.index)
    if (cut < 0 || idx < cut) cut = idx
    break
  }
  return cut
}

/** 在每步正文入口先剥离角色越界自续尾巴，避免污染 mergeStepText / replyMarker / conversationArchive。 */
export function stripTurnBoundary(text) {
  const raw = String(text ?? '')
  const at = turnBoundaryCutIndex(raw)
  if (at < 0) return { text: raw, cut: false, cutAt: -1, rawLength: raw.length }
  return { text: raw.slice(0, at).trimEnd(), cut: true, cutAt: at, rawLength: raw.length }
}

/**
 * 结构性注入壳的删除区间。只认高置信形态，宁可少删也不误删正文。
 */
export function injectedBlockRanges(text, { boundaryCut } = {}) {
  const raw = String(text ?? '')
  const ranges = []

  // 0) 角色越界自续：命中 `user` + 高置信注入锚点时，从越界起点一刀截断到文末。
  const cut = boundaryCut !== undefined ? boundaryCut : turnBoundaryCutIndex(raw)
  if (cut >= 0) ranges.push({ start: cut, end: raw.length })

  // 1) 既有注入壳：行首/气泡首（允许同行前缀 `user`）；闭合就整块删，未闭合就删到结尾。
  for (const r of memoryPromptRanges(raw)) {
    const start = blockStartWithOptionalUser(raw, r.start)
    if (start < 0) continue
    ranges.push({ start, end: eatNewlines(raw, r.end) })
  }

  // 2) 【绘图参考】/ 无前缀绘图指令 / 【贴代码/命令行时】 / 【做动作时】行（必删，防止 <poke> 被当成真动作执行）。
  for (const [re, requireLineStart, needDrawWord] of [
    [/【绘图参考】[^\n]*/g, true, true],
    [IMAGEGEN_HINT_LINE, false, true],
    [GUARD_HINT_LINE, false, false],
  ]) {
    for (const m of raw.matchAll(re)) {
      if (needDrawWord && !DRAW_INSTRUCTION.test(m[0])) continue
      const blockStart = blockStartWithOptionalUser(raw, m.index)
      if (requireLineStart && blockStart < 0) continue
      const start = blockStart >= 0 ? blockStart : m.index
      let end = m.index + m[0].length
      const bubble = raw.slice(m.index, end).indexOf('|||')
      if (bubble >= 0) end = m.index + bubble
      ranges.push({ start, end: eatNewlines(raw, end) })
    }
  }

  // 3) 模块追加的提示块：anti-bot 的【这些别学】/【真人怎么说的】、identity.js 的【本条请求来源】、
  //    心情块与目的驱动块。先于孤立 user 行收集，避免紧贴心情/驱动块的单独 `user` 行残留。
  for (const m of raw.matchAll(/【这些别学】|【真人怎么说的】/g)) {
    ranges.push({ start: m.index, end: listBlockEnd(raw, m.index) })
  }
  for (const m of raw.matchAll(/【本条请求来源[^】\n]*】[^\n]*/g)) {
    ranges.push({ start: m.index, end: m.index + m[0].length })
  }
  for (const r of stateHintRanges(raw)) {
    const start = blockStartWithOptionalUser(raw, r.start)
    ranges.push(start >= 0 ? { start, end: eatNewlines(raw, r.end) } : r)
  }

  // 3.5) 孤立 user 行：只有紧贴已识别注入块（中间最多空白/换行/气泡分隔）才删；写法无重叠空白防 O(N²) ReDoS。
  for (const m of raw.matchAll(/^[ \t]*(?:user|User|USER)(?:[ \t]*[:：])?[ \t]*\r?$/gm)) {
    const lineStart = m.index
    const lineEnd = m.index + m[0].length
    const touchesNext = ranges.some((r) => r.start >= lineEnd && onlyGap(raw, lineEnd, r.start))
    const touchesPrev = ranges.some((r) => r.end <= lineStart && onlyGap(raw, r.end, lineStart))
    if (touchesNext || touchesPrev) ranges.push({ start: lineStart, end: eatNewlines(raw, lineEnd) })
  }

  // 3.8) 兜底无 user 前缀的注入块后 `assistant` 续写：只有本消息已命中注入块时才在注入块之后截断。
  if (cut < 0 && ranges.length) {
    const firstInjectedEnd = Math.min(...ranges.map((r) => r.end))
    for (const m of raw.matchAll(ASSISTANT_CONT_RE)) {
      const idx = m[0].startsWith('\n') ? m.index + 1 : m.index
      if (idx < firstInjectedEnd) continue
      ranges.push({ start: idx, end: raw.length })
      break
    }
  }

  // 4) 截断残片：本消息已识别到注入块，结尾是没闭合的开括号——可能紧跟正文，
  //    也可能连了好几个「（」或后面还带空白/换行（500 字上限通常就切在这里）。
  //    例外：括号紧跟在 ASCII 字母/数字/下划线后面时多半是函数写法（`f(`），放过防误删。
  if (ranges.length) {
    const tail = /[（(\s]*$/.exec(raw)
    const before = tail && tail.index > 0 ? raw[tail.index - 1] : ''
    if (tail && /[（(]/.test(tail[0]) && !/[A-Za-z0-9_]/.test(before)) {
      ranges.push({ start: tail.index, end: raw.length })
    }
  }

  return ranges
}

export function imageHandleRanges(text) {
  const ranges = []
  const raw = String(text ?? '')
  // 有名：Image "名字" (sha256:...) ; 无名（dsh-llm 的真实格式）：Image sha256:...
  for (const m of raw.matchAll(/Image\s+(?:"[^"\n]*"\s*\(sha256:[^)\n]*\)|sha256:[^\s;)]*)\s*;\s*request preview\s+\d+x\d+px\.[^\n]*?(?:\n[ \t]*Normalized copy[^\n]*?(?=\|\|\||\n|$))?(?=\|\|\||\n|$)/g)) {
    ranges.push({ start: m.index, end: m.index + m[0].length })
  }
  // 图片超出限制时的占位：... Normalized copy ... 真实路径
  for (const m of raw.matchAll(/\[image omitted to fit request image limits;[^\]]*\]/g)) {
    ranges.push({ start: m.index, end: m.index + m[0].length })
  }
  for (const m of raw.matchAll(/\[image omitted because this model accepts text only; attachment sha256:[0-9a-f]*\]/g)) {
    ranges.push({ start: m.index, end: m.index + m[0].length })
  }
  return ranges
}

export function promptFingerprint(sources = [], userText = '') {
  const grams = new Set()
  // 用户这一轮自己说的话不算复读：同样归一化后再排除。
  const excluded = normalizeForMatch(userText).chars.join('')
  for (const source of sources) {
    let text = String(source || '')
    // 聊天原话与她自己的说话习惯不是规则；仍由固定块识别去掉注入外壳。
    const quoted = memoryPromptRanges(text).filter((r) => /^(?:[（(](?:这个聊天里之前的原话|说话方式|下面是你最近在几个群里|你最近在别的聊天里说过的话)|【你刚上线，先补看最近|【同一人格、同一聊天的对话资料)/.test(text.slice(r.start, r.end)))
    for (const r of quoted.sort((a, b) => b.start - a.start)) text = text.slice(0, r.start) + '\n' + text.slice(r.end)
    for (const line of text.split('\n')) {
      if (/口头禅|常用语|常挂在嘴边/.test(line)) continue
      const chars = normalizeForMatch(line).chars
      // 20 字和 18 字两种 shingle：短一点的复读片段/被标点打断的也能拦住，误伤靠 18 字下限控制。
      for (const size of [PROMPT_MATCH_LENGTH, PROMPT_MATCH_LENGTH - 2]) {
        for (let i = 0; i + size <= chars.length; i++) {
          const gram = chars.slice(i, i + size).join('')
          if (!excluded.includes(gram)) grams.add(gram)
        }
      }
    }
  }
  return grams
}

/** 合并命中的连续窗口后，调用方只删复读的部分（格式化变体也算），保留同一行里的正常话。 */
export function promptTextRanges(text, grams) {
  const ranges = memoryPromptRanges(text)
  if (!grams?.size) return ranges
  const { chars, starts, ends } = normalizeForMatch(text)
  const raw = String(text ?? '')
  const hits = []
  for (const size of [PROMPT_MATCH_LENGTH, PROMPT_MATCH_LENGTH - 2]) {
    for (let i = 0; i + size <= chars.length; i++) {
      if (grams.has(chars.slice(i, i + size).join(''))) hits.push({ start: starts[i], end: ends[i + size - 1] })
    }
  }
  // 连续窗口先合并，再把复读段落两端格式字符（空格/标点/反引号等）一起带走，避免残留「。」或反引号；
  // 但不动 ||| / ｜，气泡分隔符要保留下游拆条逻辑。
  hits.sort((a, b) => a.start - b.start || b.end - a.end)
  const merged = []
  for (const hit of hits) {
    const last = merged.at(-1)
    if (last && hit.start <= last.end) last.end = Math.max(last.end, hit.end)
    else merged.push({ ...hit })
  }
  const isSkip = (ch) => /[\s\p{P}\p{S}]/u.test(ch) && !/[|｜<>]/.test(ch)
  for (const range of merged) {
    while (range.start > 0 && isSkip(raw[range.start - 1])) range.start--
    while (range.end < raw.length && isSkip(raw[range.end])) range.end++
    ranges.push(range)
  }
  ranges.sort((a, b) => a.start - b.start || b.end - a.end)
  return ranges
}

