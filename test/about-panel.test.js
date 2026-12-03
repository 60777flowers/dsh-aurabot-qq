// 面板「关于」页的源码契约：页签注册、组件接线、核心开发者与贡献者头像墙。
// 客户端是单文件 client/client.js（数据目录里没有构建产物），只能在源码上断言；
// 这样合并或重构时把这一页连同接线丢掉会直接红，而不是上线后才发现点不开。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')

test('面板源码契约：「关于」页签注册在系统组，组件表与搜索索引都接上了', () => {
  assert.ok(src.includes("{ id: 'about', label: '关于' }"), '缺「关于」页签')
  assert.ok(src.includes("tabs: ['platforms', 'model', 'access', 'security', 'more-settings', 'backup', 'about', 'logs']"), '「关于」要排在「日志」前面')
  assert.ok(src.includes('about: About'), '组件表缺 about → About 的接线')
  assert.ok(src.includes("about: '关于 关于我们 版本 许可 鸣谢 开源'"), '搜索索引缺「关于」关键词')
  assert.ok(src.includes('function About({ st })'), '缺 About 组件')
})

test('面板源码契约：「关于」页有核心开发者卡，三个人一个不落', () => {
  assert.ok(src.includes("title: '核心开发者 🧑‍💻'"), '缺「核心开发者 🧑‍💻」卡')
  assert.ok(src.includes("className: 'ab-devs'"), '核心开发者要用拱形网格排头像')
  assert.ok(src.includes("const devs = ['accomplish07zrh-eng', 'baihengaead', 'RookieApe-tao']"), '核心开发者名单被改了')
  for (const u of ['accomplish07zrh-eng', 'baihengaead', 'RookieApe-tao']) {
    assert.ok(src.includes(`'${u}'`), `核心开发者缺 ${u}`)
  }
  // 上头像、下名字：头像容器里先放首字母，图片盖在上面，拉不到也不留破图
  assert.ok(src.includes("n.slice(0, 1).toUpperCase()"), '头像要有首字母兜底')
  assert.ok(src.includes("e.currentTarget.style.display = 'none'"), '头像加载失败要隐藏，别留破图')
})

test('面板源码契约：贡献者头像墙走 contrib.rocks 自动更新', () => {
  assert.ok(src.includes('https://contrib.rocks/image?repo=aureth-labs/dsh-aurabot-qq'), '贡献者头像墙地址没了，新人提交就不会自动出现')
  assert.ok(src.includes("referrerPolicy: 'no-referrer'"), '头像墙要带 no-referrer')
  assert.ok(src.includes("loading: 'lazy'"), '头像墙要懒加载，别拖慢面板首屏')
})

test('面板源码契约：仓库地址走 aureth-labs 组织，且带模块仓库入口', () => {
  assert.ok(src.includes("const repo = 'https://github.com/aureth-labs/dsh-aurabot-qq'"), '主仓库地址要指向组织 aureth-labs')
  assert.ok(src.includes("const mods = 'https://github.com/aureth-labs/dsh-aurabot-qq-mods'"), '缺模块仓库地址（模块市场/桌宠素材都在模块仓）')
  assert.ok(src.includes('href: mods'), '「关于」页要有模块仓库入口按钮或链接')
  assert.ok(src.includes('aureth-labs 组织'), '要说明仓库已迁入组织')
})

test('面板源码契约：「关于」页是只读的，不走任何写接口', () => {
  const start = src.indexOf('function About({ st })')
  const end = src.indexOf('function RecentLogs(', start)
  assert.ok(start > 0 && end > start, 'About 组件位置异常')
  const body = src.slice(start, end)
  assert.ok(!body.includes("post('/"), '「关于」页不该有任何写请求')
  assert.ok(!body.includes('savePet('), '「关于」页不该保存配置')
})

test('面板源码契约：「关于」页展示多平台插件描述与当前 QQ 交流群号', () => {
  assert.ok(src.includes("title: 'Aurabot · 住在聊天软件里的 AI 伙伴「大肥鱼」🐟'"), '标题需体现多平台聊天软件定位')
  assert.ok(src.includes('支持 QQ（SnowLuma / OneBot v11）、QQ 官方机器人、飞书、微信 ClawBot、企业微信、钉钉及通用桥多平台接入'), '插件描述需覆盖当前支持的多平台')
  assert.ok(src.includes('聊天、语音、表情包、生图、日记、群管等为内置能力'), '群管已内置，应在内置能力中列出')
  assert.ok(src.includes("const qqGroup = '1129642702'"), '交流群号应更新为 1129642702')
  assert.ok(!src.includes('1130575035'), '旧交流群号 1130575035 不应残留')
})

test('面板源码契约：「关于」页在「联系我们」上方展示「喜欢我们」赞助与点 Star 卡片', () => {
  const likeIdx = src.indexOf("title: '喜欢我们 ❤️'")
  const contactIdx = src.indexOf("title: '联系我们 💬'")
  assert.ok(likeIdx > 0, '缺「喜欢我们 ❤️」卡片')
  assert.ok(contactIdx > likeIdx, '「喜欢我们 ❤️」卡片需排在「联系我们 💬」卡片上方')
  assert.ok(src.includes("const afdian = 'https://afdian.com/a/aureth_lab'"), '缺 README 同款爱发电赞助地址')
  assert.ok(src.includes('href: afdian'), '缺爱发电赞助入口链接')
  assert.ok(src.includes('Star ⭐'), '缺 GitHub 仓库点 Star 引导')
  assert.ok(src.includes(" 人）🙌'"), '贡献者标题末尾需带相关图标')
  assert.ok(src.includes("fold('许可与鸣谢 📄'"), '许可与鸣谢标题末尾需带相关图标')
  const qqChipIdx = src.indexOf("key: 'qq'")
  const mailChipIdx = src.indexOf("key: 'mail'")
  assert.ok(src.includes("const contactEmail = 'help@aureth.org'"), '缺联系电子邮箱 help@aureth.org')
  assert.ok(src.includes("href: 'mailto:' + contactEmail"), '电子邮箱应支持 mailto 打开')
  assert.ok(qqChipIdx > 0 && mailChipIdx > qqChipIdx, '电子邮箱应排在 QQ 交流群后面')
})
