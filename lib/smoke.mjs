// 加载自检：不靠 DSH，用一个假 ctx 把 apply() 跑一遍。
//
//   node lib/smoke.mjs
//
// 验的是最容易在打包后悄悄坏掉的事：模块能 import、apply 不抛、
// 两个工具都注册上、提示段真的吐出了那一行、python 这条路通。

import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const db = process.env.SMOKE_DB || join(HERE, '..', '.smoke', 'clock.db')

// 别让自检写进真实的日志：logPath() 认 DSH_PROFILE_DIR，而跑自检的 shell 里通常正好带着它。
// 指向同一个 .smoke 目录，跑完一起清。
process.env.DSH_CLOCK_LOG = join(HERE, '..', '.smoke', 'circadian.log')

const sections = []
const tools = []
const logs = []
const disposers = []

const fakeCtx = {
  logger: { info: (m) => logs.push(m) },
  // inject: ['tools'] 之后，服务是**直接挂在 ctx 上**的（ctx.tools），不是 ctx.get('tools')
  tools: { register: (t) => (tools.push(t), () => {}) },
  effect: (fn) => {
    const d = fn()
    if (typeof d === 'function') disposers.push(d)
    return () => {
      try {
        d?.()
      } catch {}
    }
  },
  on: () => () => {},
  get: (name) => {
    if (name === 'systemPrompt') {
      return { section: (s) => (sections.push(s), () => {}) }
    }
    if (name === 'tools') return { register: (t) => (tools.push(t), () => {}) }
    if (name === 'timer') return { interval: () => () => {} }
    if (name === 'agents') return { list: () => [], get: () => undefined }
    if (name === 'sessionPersistence') return { stat: async () => ({ header: { cwd: process.cwd() } }) }
    return undefined
  },
}

let failed = 0
const check = (name, ok, detail = '') => {
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (ok ? '' : '  — ' + detail))
  if (!ok) failed += 1
}

const mod = await import('./index.js')
check('index.js 能被 import', !!mod.apply)
check('声明了 inject，否则 ctx.tools 拿不到', Array.isArray(mod.inject) && mod.inject.includes('tools'),
  JSON.stringify(mod.inject))

mod.apply(fakeCtx, {
  python: process.env.SMOKE_PYTHON || '',
  db,
  wakeCwdMatch: '',
  tickCheck: false, // 自检时不去碰系统计划任务
  selfWake: false,  // 自检时不起定时器
})

check('注册了两个工具', tools.length === 2, '实际 ' + tools.length + ' 个')
const names = tools.map((t) => t.name).sort()
check('工具名是 clock_now / clock_tick_setup',
  JSON.stringify(names) === JSON.stringify(['clock_now', 'clock_tick_setup']), JSON.stringify(names))
check('每个工具都有 parameters 和 output',
  tools.every((t) => t.parameters && t.output && t.output.schema),
  JSON.stringify(tools.map((t) => [t.name, !!t.parameters, !!t.output])))
check('output 声明了 additionalProperties（DSH 会拒掉没声明的字段）',
  tools.every((t) => t.output.schema.additionalProperties === true))

check('提示段注册上了', sections.length === 1, '实际 ' + sections.length + ' 个')
check('提示段有 name / order / text',
  sections[0] && sections[0].name && typeof sections[0].order === 'number' && typeof sections[0].text === 'function')

// 提示段：给一个假 assembly，看它吐出什么。
// 注意第一轮常常是空的 —— refresh() 是异步的，插件刚装上时手上还没有那一行。
// 这是设计，不是 bug：宁可这一轮不给，也不阻塞提示段组装。
const first = sections[0]?.text({ scope: { id: 'fake-session' } }) || ''
console.log('        第一轮（可能为空）：' + JSON.stringify(first))

// 等异步 refresh 落完，再看一次
await new Promise((r) => setTimeout(r, 2500))
const line = sections[0]?.text({ scope: { id: 'fake-session' } }) || ''
check('第二轮吐出了「【节律】」', line.includes('【节律】'), JSON.stringify(line))
console.log('        → ' + line.replace(/\n/g, ' ⏎ ').slice(0, 160))
const nowTool = tools.find((t) => t.name === 'clock_now')
let state
try {
  state = await nowTool.execute()
} catch (e) {
  check('clock_now 能跑', false, e.message)
}
if (state) {
  check('clock_now 返回了 state', typeof state === 'object' && state !== null)
  check('state 里有 line', typeof state.line === 'string' && state.line.length > 0, JSON.stringify(state.line))
  check('state 里有 awake_h / energy / phase',
    typeof state.awake_h === 'number' && typeof state.energy === 'number' && !!state.phase)
  check('state 报了 db 路径', !!state.db, JSON.stringify(state.db))
  console.log('        → ' + state.line)
}

// 工具 output 的 render 能不能吃下这个返回值
const rendered = nowTool.output.render(undefined, state)
check('render 产出 text 节点', Array.isArray(rendered) && rendered[0]?.type === 'text' && !!rendered[0]?.text)

// 单位守卫（11/23 加的）：clock_core 的 now / last_wake 都是**秒**，
// 算「安静了多少分钟」只能除 60。1.1.0–1.1.1 误写了 60_000，
// 于是安静 22 小时被算成 1.3 分钟，自醒一次也没叫过——这条防它再回来。
const src = readFileSync(new URL('./index.js', import.meta.url), 'utf8')
check('安静分钟按秒算（没有 (now - last_wake) / 60_000）',
  !/\(nowMs - last[Ww]oke\) \/ 60_000/.test(src))
check('安静分钟用的是 / 60',
  /\(nowMs - last[Ww]oke\) \/ 60\b/.test(src))
// 取 min：他正说着话就不该插（取 max 会在他说话时也叫，1.1.2 实测撞过）。
check('安静分钟取 min（他说话 / 上次自醒，任一近就等）',
  /Math\.min\(lastWoke \? \(nowMs - lastWoke\) \/ 60/.test(src))
// fail-closed：状态里没有 now 就不叫。15:44 实测过一次
// `Number(s.now) || Date.now()` 兜底，加上 last_wake 为 0，quietMin 按 999 分钟放行。
check('取不到 now 就不叫（没有 || Date.now() 兜底）',
  !/Number\(s\.now\)\s*\|\|/.test(src))
check('两处都先校验 now 再算安静分钟',
  (src.match(/if \(!Number\.isFinite\(nowMs\) \|\| nowMs <= 0\) return why\(/g) || []).length === 2)

for (const d of disposers) {
  try {
    d()
  } catch {}
}

console.log()
console.log(failed ? '有 ' + failed + ' 项失败' : '全部通过')
process.exit(failed ? 1 : 0)