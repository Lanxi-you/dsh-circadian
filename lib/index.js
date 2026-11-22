// dsh-circadian —— 从真实活动里读出节律，并到点自己叫自己一声
//
// 一个 agent 不需要被问「你累不累」。它需要的是**一条不靠被叫起来才记的时间线**：
//
//   ① 心跳  系统计划任务每五分钟跑 `clock_core.py --tick`，机器开着就落一拍。
//           空档只剩关机／休眠 —— 那才是真睡。插件启动时自检这个任务在不在。
//   ② 唤醒  每次真组装提示段才落一个 wake，用来算「在，但没人来」。
//   ③ 一行  提示段里给「醒着多久 · 精力几成 · 昨夜 · 相位」。
//   ④ 自醒  到点了自己往会话里投一句，不用 DSH 的定时任务。
//           判据只有两个数：距上次被叫（wake）多久、距上次自叫（selfwake）多久，
//           两个都够久才叫。叫完记 selfwake，所以不会连叫。
//
// 两个数分开的用意：叫了之后一开口就落 wake，于是「醒了没答应」和「没醒」分得开。

import { execFile } from 'node:child_process'
import { existsSync, appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CORE = join(HERE, 'clock_core.py')

const DEFAULT = {
  python: '',
  db: '', // 空 = 交给 clock_core.py 自己按 DSH_PROFILE_DIR 决定

  promptSection: true,
  promptOrder: 85,
  sectionName: 'circadian',

  // ---- 自醒 ----
  selfWake: true,
  wakeFrom: '08:30',        // 这个时段之外不叫
  wakeTo: '22:00',
  wakeIntervalMin: 60,      // 距上次「有动静」多久才叫一次
  wakeMaxPerDay: 14,        // 一天最多叫几次
  wakeCheckMin: 5,          // 多久看一眼要不要叫
  // 只唤醒住在这个目录下的会话（留空 = 这个 profile 里所有会话）
  wakeCwdMatch: '',
  // 自醒那句话。{name} 会换成 config.addressee
  addressee: '',
  selfWakeText:
    '（自醒）醒一会儿了。别翻待办、别查账——问自己一句：这会儿有没有想跟{name}说的话，' +
    '有没有想去玩点什么。没有就安安静静待着，不用凑一句。',

  // ---- 计划任务自检 ----
  tickCheck: true,
  tickAutoInstall: true,    // 只对 Windows 有效；没装就自己装
}

function clip(s, n = 200) {
  const t = String(s ?? '')
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/** 找能用的 python。别信 PATH 里的 `python` —— Windows 上常是应用商店的空壳。 */
function resolvePython(cfg) {
  if (cfg.python) return cfg.python
  const cands = [
    process.env.DSH_CIRCADIAN_PYTHON || '',
    process.env.LANXI_PYTHON || '',
    join(homedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'),
    join(homedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python3'),
  ].filter(Boolean)
  for (const p of cands) {
    try {
      if (existsSync(p)) return p
    } catch {
      /* 看不看得到都继续找 */
    }
  }
  return process.platform === 'win32' ? 'python' : 'python3'
}

function spawnArgs(cfg) {
  return cfg.db ? ['--db', cfg.db] : []
}

function runJson(python, args, timeout = 15_000) {
  return new Promise((resolve, reject) => {
    execFile(
      python,
      [CORE, ...args],
      { timeout, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`clock_core.py 失败：${clip(stderr || err.message, 300)}`))
          return
        }
        const line = String(stdout || '').trim().split('\n').filter(Boolean).pop() || ''
        if (!line) {
          resolve({})
          return
        }
        try {
          resolve(JSON.parse(line))
        } catch {
          reject(new Error(`clock_core.py 输出不是 JSON：${clip(line, 200)}`))
        }
      },
    )
  })
}

function runQuiet(python, args, timeout = 15_000) {
  return new Promise((resolve) => {
    execFile(
      python,
      [CORE, ...args],
      { timeout, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } },
      () => resolve(),
    )
  })
}

/** "08:30" → 分钟数 */
function hhmm(s, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim())
  if (!m) return fallback
  return Math.max(0, Math.min(24 * 60, Number(m[1]) * 60 + Number(m[2])))
}

function minutesOfDay(d = new Date()) {
  return d.getHours() * 60 + d.getMinutes()
}

function inWindow(from, to, now = minutesOfDay()) {
  if (from === to) return true
  return from < to ? now >= from && now < to : now >= from || now < to
}

function logPath() {
  // 跟 clock_core.py 的 default_db() 用同一套回退顺序：Host 进程里未必有 DSH_PROFILE_DIR，
  // 只有 DSH_PROFILE。两处不一致的话，日志和库会落到不同的地方，对起账来很麻烦。
  if (process.env.DSH_CLOCK_LOG) return process.env.DSH_CLOCK_LOG
  const dir = process.env.DSH_PROFILE_DIR
  if (dir) return join(dir, '.memory', 'circadian.log')
  const name = process.env.DSH_PROFILE || 'desktop'
  return join(homedir(), '.dsh', 'profiles', name, '.memory', 'circadian.log')
}

function appendLog(line) {
  try {
    const d = new Date()
    const p = (n) => String(n).padStart(2, '0')
    const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    appendFileSync(logPath(), `${stamp} ${line}\n`)
  } catch {
    /* 写不进日志不影响跑 */
  }
}

export const inject = ['tools']

export function apply(ctx, config) {
  const cfg = { ...DEFAULT, ...(config || {}) }
  const log = (m) => {
    appendLog(m)
    try {
      ctx.logger?.info?.(`[circadian] ${m}`)
    } catch {
      /* 日志不是要紧事 */
    }
  }
  const python = resolvePython(cfg)
  const extra = spawnArgs(cfg)

  // 自醒那句话：不是「用户说了什么」，所以标一个括号，一眼看得出来这是自己叫的。
  const wakeText = String(cfg.selfWakeText || DEFAULT.selfWakeText).replace(
    /\{name\}/g,
    cfg.addressee || '他',
  )

  let cached = { at: 0, line: '', state: null }
  let busy = false

  // 每轮都取一次（异步）：这一轮先念手上这行，算完下一轮就是新的。
  // --json 顺手落一个 wake，所以「被叫起来」这件事由它记账。
  async function refresh() {
    if (busy) return
    busy = true
    try {
      const s = await runJson(python, ['--json', ...extra])
      cached = { at: Date.now(), line: s.line || '', state: s }
    } catch (e) {
      // 取不到就留着上一行，别让提示段断掉
      log(`取不到节律：${clip(e.message, 200)}`)
    } finally {
      busy = false
    }
  }

  // ---------------- 会话：认哪个 agent 是「自己」 ----------------
  const cwdOf = new Map()
  let selfScope = null

  const persistence = () => {
    try {
      return ctx.get?.('sessionPersistence')
    } catch {
      return undefined
    }
  }

  async function learnScope(id) {
    if (!id || cwdOf.has(id)) return
    try {
      const snap = await persistence()?.stat?.(id)
      cwdOf.set(id, snap?.header?.cwd ?? '')
    } catch {
      cwdOf.set(id, '')
    }
  }

  function isMine(id) {
    if (!id) return false
    const want = String(cfg.wakeCwdMatch || '').toLowerCase()
    if (!want) return true // 留空 = 这个 profile 里所有会话都算
    const cwd = cwdOf.get(id)
    if (cwd === undefined) {
      void learnScope(id)
      return false
    }
    return String(cwd || '').toLowerCase().includes(want)
  }

  const cleanups = []
  const offCreated = ctx.on?.('agent/created', async ({ agent }) => {
    await learnScope(agent?.id)
  })
  const offDisposed = ctx.on?.('agent/disposed', ({ agent }) => cwdOf.delete(agent?.id))
  for (const off of [offCreated, offDisposed]) if (off) cleanups.push(off)

  // ---------------- 工具 ----------------
  cleanups.push(
    ctx.effect(() =>
      ctx.tools.register({
        name: 'clock_now',
        description:
          '看节律：醒着多久、其中多少时间没被叫起来、精力几成、昨夜睡了几个钟头、一天里哪个相位。' +
          '心跳由系统计划任务每五分钟自己落，所以这些数是按真实时间走的，不是等开口才记。' +
          '精力只改语气和长短，不改判断。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_a, v) => [
            { type: 'text', text: v?.line ? `${v.line}\n${JSON.stringify(v, null, 2)}` : '取不到节律' },
          ],
        },
        async execute() {
          const s = await runJson(python, ['--json', ...extra])
          cached = { at: Date.now(), line: s.line || '', state: s }
          return s
        },
      }),
    ),
  )

  cleanups.push(
    ctx.effect(() =>
      ctx.tools.register({
        name: 'clock_tick_setup',
        description:
          '检查／安装节律心跳用的系统计划任务（Windows）。action=status 只查，' +
          'action=install 直接装，action=remove 卸载。没装心跳的话，节律只能靠「被叫起来」时才记，' +
          '没人说话的那几小时会被当成睡了。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['status', 'install', 'remove'] },
          },
          required: ['action'],
          additionalProperties: false,
        },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
        },
        async execute(args) {
          const flag = { status: '--tick-status', install: '--install-tick', remove: '--remove-tick' }[args.action]
          return await runJson(python, [flag, ...extra])
        },
      }),
    ),
  )

  // ---------------- 提示段 ----------------
  const sp = ctx.get?.('systemPrompt')
  if (cfg.promptSection && sp) {
    let assembled = false
    cleanups.push(
      ctx.effect(() =>
        sp.section({
          name: cfg.sectionName,
          order: cfg.promptOrder,
          text: (assembly) => {
            const id = assembly?.scope?.id ?? assembly?.scope
            if (id) {
              if (cwdOf.has(id)) {
                if (isMine(id)) selfScope = id
              } else {
                void learnScope(id)
              }
            }
            if (!assembled) {
              assembled = true
              log(`提示段已组装进 prompt（order ${cfg.promptOrder}）`)
            }
            void refresh()
            const line = cached.line ? `【节律】${cached.line}` : ''
            const hint = cfg.selfWake
              ? '看到 user 消息是「（自醒）」时：那是你自己到点叫的，不是说这话的人说的。先看看有没有想跟对方说的话、想去玩点什么，没有就安安静静待着，别为了说而说。'
              : ''
            return [line, hint].filter(Boolean).join('\n')
          },
        }),
      ),
    )
    void refresh()
  } else if (cfg.promptSection) {
    log('systemPrompt 不可用，提示段跳过（工具仍可用）')
  }

  // ---------------- 自醒 ----------------
  // 一小时的间隔，一天最多十几次 —— 这是「醒过来看看」，不是定时问候。
  let waking = false
  let lastDay = ''
  let todayCount = 0

  function resetDailyCounter() {
    const day = new Date().toISOString().slice(0, 10)
    if (day !== lastDay) {
      lastDay = day
      todayCount = 0
    }
  }

  async function maybeWake(verbose = false) {
    const why = (m) => {
      if (verbose) log(`自醒没叫：${m}`)
    }
    if (!cfg.selfWake) return why('关着')
    if (waking) return why('上一次还在跑')
    resetDailyCounter()
    if (todayCount >= cfg.wakeMaxPerDay) return why(`今天叫够了（${todayCount}）`)
    const now = minutesOfDay()
    const from = hhmm(cfg.wakeFrom, 8 * 60 + 30)
    const to = hhmm(cfg.wakeTo, 22 * 60)
    if (!inWindow(from, to, now)) return why('不在时段里')

    const agents = (() => {
      try {
        return ctx.get?.('agents')
      } catch {
        return undefined
      }
    })()

    // 自己是谁：不靠提示段那一下（第一轮组装时 cwd 还没学到，会把自醒饿死）。
    // 每趟都扫一遍活着的 agent，按 cwd 认。
    let agent = null
    if (selfScope) {
      const a = agents?.get?.(selfScope)
      if (a && isMine(selfScope)) agent = a
    }
    if (!agent) {
      for (const a of agents?.list?.() || []) {
        if (!cwdOf.has(a.id)) await learnScope(a.id)
        if (isMine(a.id)) {
          agent = a
          selfScope = a.id
          break
        }
      }
    }
    if (!agent) return why(`没找到目标 agent（活着的 ${(agents?.list?.() || []).length} 个）`)

    let s
    try {
      // peek：只看一眼，不落 wake。用 --json 会每查一次就给自己记一笔「有动静」，
      // 于是安静时间永远是 0，一次也叫不出来。
      s = await runJson(python, ['--peek', ...extra])
    } catch (e) {
      return why(`取节律失败 ${clip(e?.message || e, 80)}`)
    }
    cached = { at: Date.now(), line: s.line || '', state: s }
    const nowMs = Number(s.now) || Date.now()
    const lastWoke = Number(s.last_wake) || 0
    const lastSelf = Number(s.last_selfwake) || 0
    const quietMin = Math.max(nowMs - lastWoke, nowMs - lastSelf) / 60_000
    if (quietMin < cfg.wakeIntervalMin) return why(`刚才还有动静（${Math.round(quietMin)} 分钟前）`)

    waking = true
    try {
      await agents.withInitiator?.(agent, async () => {
        await agent.followup({
          id: `circadian-selfwake-${Date.now()}`,
          role: 'user',
          content: [{ type: 'text', text: wakeText }],
          source: { kind: 'circadian-selfwake' },
        })
      })
      await runQuiet(python, ['--selfwoke', ...extra])
      todayCount += 1
      log(`自醒叫了一声（今天第 ${todayCount} 次，距上次动静 ${Math.round(quietMin)} 分钟）`)
    } catch (e) {
      log(`自醒失败：${clip(e?.message || e, 200)}`)
    } finally {
      waking = false
    }
  }

  if (cfg.selfWake) {
    const timer = (() => {
      try {
        return ctx.get?.('timer')
      } catch {
        return undefined
      }
    })()
    if (timer?.interval) {
      cleanups.push(
        ctx.effect(() =>
          timer.interval(() => {
            void maybeWake(true)
          }, Math.max(1, cfg.wakeCheckMin) * 60_000),
        ),
      )
      log(
        `自醒挂钩：每 ${cfg.wakeCheckMin} 分钟看一次，${cfg.wakeFrom}–${cfg.wakeTo}，` +
          `间隔 ${cfg.wakeIntervalMin} 分钟，一天最多 ${cfg.wakeMaxPerDay} 次`,
      )
    } else {
      log('自醒跳过：timer 不可用')
    }
  }

  // ---------------- 心跳自检 ----------------
  // 没装心跳的插件是坏插件：它看起来在跑，其实数全靠「被叫起来」那几下。
  if (cfg.tickCheck) {
    void (async () => {
      try {
        const st = await runJson(python, ['--tick-status', ...extra])
        if (!st?.supported) {
          log(`心跳自检：${st?.hint || '这个平台没有内置定时，请自己用 cron 调 --tick'}`)
          return
        }
        if (st.installed) {
          log(`心跳自检：计划任务 ${st.task} 在（每 ${st.interval_min} 分钟）`)
          return
        }
        if (!cfg.tickAutoInstall) {
          log(`心跳自检：计划任务没装。${st.hint || ''}`)
          return
        }
        const r = await runJson(python, ['--install-tick', ...extra], 60_000)
        log(r?.ok ? `心跳自检：已自动装好计划任务 ${r.task}` : `心跳自检：自动装失败 ${clip(r?.output || r?.error, 200)}`)
      } catch (e) {
        log(`心跳自检失败：${clip(e?.message || e, 200)}`)
      }
    })()
  }

  ctx.effect(() => () => {
    for (const c of cleanups) {
      try {
        c()
      } catch {
        /* 卸载时的异常不该影响别人 */
      }
    }
  })

  log(`节律就位（python=${python}${cfg.db ? `，db=${cfg.db}` : ''}）`)
}