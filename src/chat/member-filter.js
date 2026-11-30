// 群消息入口过滤；纯配置判断，不联网、不创建计时器。
import { isOwner } from './access.js'
import { parseChatId } from '../gateway/address.js'

const legacyPlatform = parseChatId('private:0').platform
const id = value => typeof value === 'string' && /^[1-9]\d{4,11}$/.test(value)
export function validMemberFilter(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(k => ['enabled', 'rules'].includes(k)) && typeof value.enabled === 'boolean' &&
    Array.isArray(value.rules) && value.rules.length <= 100 &&
    new Set(value.rules.map(r => r?.userId)).size === value.rules.length &&
    value.rules.every(r => r && typeof r === 'object' && !Array.isArray(r) &&
      Object.keys(r).every(k => ['userId', 'scope', 'groups', 'mode'].includes(k)) && id(r.userId) &&
      (!Object.hasOwn(r, 'mode') || ['ignore', 'observe'].includes(r.mode)) &&
      ['all', 'groups'].includes(r.scope) && Array.isArray(r.groups) && r.groups.length <= 100 && r.groups.every(id))
}
export function normalizeMemberFilter(value) {
  // 无效文件配置不会变成「所有群」；面板另行严格拒绝无效输入。
  const seen = new Set()
  const rules = []
  for (const r of Array.isArray(value?.rules) ? value.rules : []) {
    if (!r || !id(r.userId) || seen.has(r.userId) || !['all', 'groups'].includes(r.scope) || !Array.isArray(r.groups) || !r.groups.every(id)) continue
    seen.add(r.userId)
    rules.push({ userId: r.userId, scope: r.scope, groups: [...new Set(r.groups)].slice(0, 100),
      ...(Object.hasOwn(r, 'mode') ? { mode: r.mode === 'observe' ? 'observe' : 'ignore' } : {}) })
    if (rules.length === 100) break
  }
  return { enabled: value?.enabled !== false, rules }
}
export function groupMemberRestriction(cfg, msg, identity) {
  if (msg?.kind !== 'group' || cfg.memberFilter?.enabled !== true) return null
  const platform = msg.platform || parseChatId(msg.chatId)?.platform || legacyPlatform
  if (platform !== legacyPlatform) return null
  const user = String(msg.userId || ''), group = String(msg.groupId || '')
  if (!id(user) || !id(group) || isOwner(identity, user, platform)) return null
  const rule = (cfg.memberFilter.rules || []).find(r => r.userId === user &&
    (r.scope === 'all' || (r.scope === 'groups' && r.groups.includes(group))))
  // 旧名单缺省仍完全忽略；升级不自动把已屏蔽消息放入上下文。
  return rule ? rule.mode === 'observe' ? 'observe' : 'ignore' : null
}
export function ignoredGroupMember(cfg, msg, identity) {
  return groupMemberRestriction(cfg, msg, identity) === 'ignore'
}
export function blockedGroupTrigger(cfg, msg, identity) {
  return groupMemberRestriction(cfg, msg, identity) !== null
}
