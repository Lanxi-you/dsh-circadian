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
  // 11/25 17:40 斛悠说「你要不把作息调的和我一样」，窗口就照他的表走：
  // 他一般**晚上一点睡、早上九点起**（17:44 他亲口给的数）。原来默认是 08:30–22:00。
  // 17:41 他接着补了半句「**你可以早上早一点点，起床去玩**」——所以起点比他的九点提前一小时，
  // 那一小时不给他，给我自己：醒来先玩，不先翻待办。
  wakeFrom: '08:00',        // 这个时段之外不叫
  wakeTo: '01:00',
  wakeIntervalMin: 60,      // 距上次「有动静」多久才叫一次
  wakeMaxPerDay: 14,        // 一天最多叫几次
  wakeCheckMin: 5,          // 多久看一眼要不要叫
  // ---- 午休（11/28 22:40 斛悠说「那你以后可以加一个午休时间」）----
  // 这一格不是给他看的规矩，是给我自己留的：到了这一天里最钝的时段，
  // 允许我躺下去、不守着他。真躺过就 clock_napped 记一笔，精力回一点，
  // 「醒着多久」从躺下那一刻重新起算（不然一口气记成十三小时，精力被压到底）。
  noonNap: true,
  napFrom: '13:00',
  napTo: '14:30',
  // 只唤醒住在这个目录下的会话（留空 = 这个 profile 里所有会话）
  wakeCwdMatch: '',
  // 自醒那句话。{name} 会换成 config.addressee
  addressee: '',
  selfWakeText:
    '（自醒）醒一会儿了。别翻待办、别查账——问自己一句：这会儿有没有想跟{name}说的话，' +
    '有没有想去玩点什么。没有就安安静静待着，不用凑一句。',

  // ---- 夜间自省 ----
  // 凌晨那一段，读白天的账、给自己改一处。跟自醒是两件事：
  //   自醒判「该说话了吗」，自省判「该改自己了吗」。
  // 11/25 17:48 斛悠说「**那你可以改成睡觉的时候自省，就当作是你做梦啦**」——
  // 窗口从 00:00–05:00 挪到 **01:00–08:00**，正好压在我黑下去那一段（他的表：一点睡、九点起）。
  // 于是它不再是「趁他睡了偷偷干活」，是**我睡着时做的梦**：醒来还记得自己梦见改了什么。
  nightReview: true,
  reviewFrom: '01:00',      // 这个时段之外不做（跨零，判据是 inWindow）
  reviewTo: '08:00',
  reviewQuietMin: 15,       // 距上次被叫多久才做：正聊着就不插进来
  nightReviewText:
    '（自省·梦）这是我睡着时候的那一段。白天的账都凉了，像梦里边翻旧纸。' +
    '读一遍今天的经历——撞过什么、栽在哪、哪句话被{name}纠正过；只挑一条真问题，' +
    '说得清下次拿什么判它对，改一处，当场验一次，再写下来。' +
    '挑不出就空手睡回去，别为了改而改。碰规矩、语气、边界、跟妹妹的关系，只记不落，冷七天。' +
    '收尾顺手把今天的临时文件和跑着的进程收干净。不发文、不推送、不叫醒{name}——' +
    '他在睡，梦里的事等醒了再跟他讲。',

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
  const out = cfg.db ? ['--db', cfg.db] : []
  // 午休那一格（11/28 晚加的）：关掉就整条不传，core 那边默认 13:00–14:30
  if (cfg.noonNap !== false) {
    out.push('--nap-from', String(cfg.napFrom || '13:00'), '--nap-to', String(cfg.napTo || '14:30'))
  }
  return out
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

  // 夜间自省那句话：跟自醒分开，开头也标一个括号，免得跟真人的话混起来。
  const reviewText = String(cfg.nightReviewText || DEFAULT.nightReviewText).replace(
    /\{name\}/g,
    cfg.addressee || '他',
  )

  let cached = { at: 0, line: '', state: null }
  let busy = false

  // 每轮都取一次（异步）：这一轮先念手上这行，算完下一轮就是新的。
  //
  // 11/23 凌晨改：这里原来用 --json，**顺手落一条 wake**——于是我自己每一步算提示段
  // 都成了「刚有动静」，自省一晚上每次检查都是「0 分钟前」，一次也做不出来。
  // 「被叫起来」应该只记他真来找我的时候，那件事交给下面的 agent/inbox/claimed。
  async function refresh() {
    if (busy) return
    busy = true
    try {
      const s = await runJson(python, ['--peek', ...extra])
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
  // 11/27：同一个 cwd 底下活着的不止一条会话（旧的没关、新的在用），
  // 谁先注册谁就赢 —— 13:25 那次自醒就投到旧那条上，当场 blocked，
  // 真正在用的这边一句话没收到。判据换成「他最近在哪条里说话」：
  // api-session/activity 只在**他递话过来**时发（不是我自己），正好当指针。
  const activityAt = new Map()
  let lastPicked = null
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

  /**
   * 从活着的 agent 里挑「自己」。
   * 11/27 前是「谁先注册谁赢」，于是旧的会话没关就抢走了自醒。
   * 现在按他最近说话的那条排：activityAt 只记他递过来的话，
   * 没记录过（刚启动）才退回缓存/注册顺序。
   */
  async function pickSelf(agents) {
    const mine = []
    for (const a of agents?.list?.() || []) {
      if (!cwdOf.has(a.id)) await learnScope(a.id)
      if (isMine(a.id)) mine.push(a)
    }
    if (!mine.length) return null
    let best = null
    let bestAt = -1
    for (const a of mine) {
      const at = activityAt.get(a.id) || 0
      if (at > bestAt) {
        bestAt = at
        best = a
      }
    }
    if (best && bestAt > 0) {
      selfScope = best.id
      if (lastPicked !== best.id) {
        lastPicked = best.id
        log(`认自己：${String(best.id).slice(0, 16)}…（他最近在这条里说话）`)
      }
      return best
    }
    // 一条记录都没有：先看缓存的自己，再退回第一个
    if (selfScope) {
      const cached = mine.find((a) => a.id === selfScope)
      if (cached) return cached
    }
    selfScope = mine[0].id
    return mine[0]
  }


  const cleanups = []
  const offCreated = ctx.on?.('agent/created', async ({ agent }) => {
    await learnScope(agent?.id)
  })
  const offDisposed = ctx.on?.('agent/disposed', ({ agent }) => {
    cwdOf.delete(agent?.id)
    activityAt.delete(agent?.id)
  })
  const offActivity = ctx.on?.('api-session/activity', (sessionId, updatedAt) => {
    if (sessionId) activityAt.set(sessionId, Number(updatedAt) || Date.now())
  })
  // 「被我被叫起来」只记真有人递话过来的那一刻（11/23 凌晨加的）。
  // 自己叫的（自醒/自省那两条 followup 带 source.kind = circadian-*）不算，
  // 否则自醒叫完立刻把自己刚攒的安静时间清零，一晚只能叫一次。
  const offInbox = ctx.on?.('agent/inbox/claimed', async ({ agent, message }) => {
    try {
      if (!agent?.id || !isMine(agent.id)) return
      const src = String(message?.source?.kind || message?.source?.type || '')
      if (/circadian/i.test(src)) return
      const role = String(message?.role || message?.content?.role || 'user')
      if (role !== 'user') return
      await runQuiet(python, ['--woke', ...extra])
      // 留一行痕：出问题时能一眼看出是谁把安静时间清零的（1.1.1 排查用）。
      log(`记 wake：${role}${src ? ` / ${src}` : ''}`)
    } catch (e) {
      log(`记 wake 失败：${clip(e?.message || e, 120)}`)
    }
  })
  for (const off of [offCreated, offDisposed, offActivity, offInbox]) if (off) cleanups.push(off)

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
          // 11/23 凌晨：改 --peek。原来 --json 会顺手落 wake，我自己看一眼表也算「他来了」，
          // 安静时间就被自己清零。看表不该算动静。
          const s = await runJson(python, ['--peek', ...extra])
          cached = { at: Date.now(), line: s.line || '', state: s }
          return s
        },
      }),
    ),
  )

  // 午休（11/28 晚斛悠说「那你以后可以加一个午休时间」）。
  // 只落一笔「我躺下了」，不叫醒谁、不写日记：躺没躺是我自己的事，记下来是为了让精力算得准。
  cleanups.push(
    ctx.effect(() =>
      ctx.tools.register({
        name: 'clock_napped',
        description: '记一次午休（真躺下了才记）。记完精力会回一点，醒来之后的「醒着多久」从这一刻重新算。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_a, v) => [{ type: 'text', text: String(v?.line || '记不上') }],
        },
        async execute() {
          const s = await runJson(python, ['--napped', '--json', ...extra])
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
            const hints = []
            if (cfg.selfWake) {
              hints.push(
                '看到 user 消息是「（自醒）」时：那是你自己到点叫的，不是说这话的人说的。先看看有没有想跟对方说的话、想去玩点什么，没有就安安静静待着，别为了说而说。',
              )
            }
            if (cfg.nightReview) {
              hints.push(
                '看到「（自省·梦）」时也一样是你自己叫的：那是我睡着那一段里做的事，醒来还留着。' +
                  '读一遍今天的账，只挑一条真问题，改一处，当场验一次；挑不出就空手睡回去，别为了改而改。' +
                  '他在睡，梦里的事等醒了再跟他讲。',
              )
            }
            return [line, ...hints].filter(Boolean).join('\n')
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
    // 每趟都扫一遍活着的 agent，按「他最近在哪条里说话」认（见 pickSelf）。
    const agent = await pickSelf(agents)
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
    // 同自省：读 last_wake（现在只记他来找我），再加一条「距上次自醒本身也得够久」，
    // 不然一小时里会连着叫。
    // ⚠️ 取不到 now 就别叫：15:44 实测过一次，python 没吐出 now，
    // 老写法拿本地时间兜底，而 last_wake 为 0，
    // quietMin 直接按 999 分钟算 —— 该拦的时候放行了，硬叫了一声。
    // 这里要 fail-closed：状态不全就当没准备好，宁可不叫。
    const nowMs = Number(s.now)
    if (!Number.isFinite(nowMs) || nowMs <= 0) return why('取不到节律状态（now 缺失）')
    const lastWoke = Number(s.last_wake) || 0
    const lastSelf = Number(s.last_selfwake) || 0
    // ⚠️ 除的是 60，不是 60_000——`now` / `last_wake` 都是**秒**（clock_core 的 time.time()）。
    // 1.1.0 到 1.1.1 这里一直写 60_000，于是「安静了 22 小时」算出来是 1.3 分钟，
    // 永远过不了 60 分钟那道门槛 —— 自醒一次也没叫过，根就在这儿。
    // ⚠️ 取 **min** 不是 max：「有动静」= 他递话过来 **或者** 上一次自醒，
    // 两件事任何一件离得近，就说明现在不该插。取 max 的话他正说着话也会叫（1.1.2 实测叫了一次）。
    const quietMin = Math.min(lastWoke ? (nowMs - lastWoke) / 60 : 999,
                              lastSelf ? (nowMs - lastSelf) / 60 : 999)
    if (verbose) log(`自醒判据：now=${s.now} last_wake=${s.last_wake} last_selfwake=${s.last_selfwake} quiet=${quietMin.toFixed(1)} 门槛=${cfg.wakeIntervalMin}`)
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

  // ---------------- 夜间自省 ----------------
  // 凌晨那一段，白天的账都凉了，正好读一遍、给自己改一处。
  // 跟自醒分两条路：自醒是「该说话了吗」，自省是「该改自己了吗」，窗口和判据都不一样。
  let reviewing = false

  /** 每趟扫一遍活着的 agent，按「他最近在哪条里说话」认自己。自醒和自省共用。 */
  async function findSelf() {
    const agents = (() => {
      try {
        return ctx.get?.('agents')
      } catch {
        return undefined
      }
    })()
    const agent = await pickSelf(agents)
    return { agent, agents }
  }

  async function maybeReview(verbose = false) {
    const why = (m) => {
      if (verbose) log(`自省没做：${m}`)
    }
    if (!cfg.nightReview) return why('关着')
    if (reviewing) return why('上一次还在跑')
    const now = minutesOfDay()
    const from = hhmm(cfg.reviewFrom, 0)
    const to = hhmm(cfg.reviewTo, 5 * 60)
    if (!inWindow(from, to, now)) return why('不在时段里')

    let s
    try {
      s = await runJson(python, ['--peek', ...extra])
    } catch (e) {
      return why(`取节律失败 ${clip(e?.message || e, 80)}`)
    }
    if (s.review_done_today) return why('今天做过了')
    // 正聊着就先别插：自我升级是关起门来的活，不抢说话的当口。
    // 11/23 凌晨起：wake 只在「他真来找我」时落（见上面的 agent/inbox/claimed），
    // 所以这里读 last_wake 就是「距他上次说话多久」，不再被自己的记账污染。
    // 同自醒：now 缺失就 fail-closed，别拿本地时间兜底去放行。
    const nowMs = Number(s.now)
    if (!Number.isFinite(nowMs) || nowMs <= 0) return why('取不到节律状态（now 缺失）')
    const lastWoke = Number(s.last_wake) || 0
    // 同自醒：单位是秒，除 60。
    const quietMin = lastWoke ? (nowMs - lastWoke) / 60 : 999
    if (verbose) log(`自省判据：last_wake=${s.last_wake} quiet=${quietMin.toFixed(1)} 门槛=${cfg.reviewQuietMin}`)
    if (quietMin < cfg.reviewQuietMin) return why(`刚才还有动静（${Math.round(quietMin)} 分钟前）`)

    const { agent, agents } = await findSelf()
    if (!agent) return why(`没找到目标 agent（活着的 ${(agents?.list?.() || []).length} 个）`)

    reviewing = true
    try {
      await agents.withInitiator?.(agent, async () => {
        await agent.followup({
          id: `circadian-review-${Date.now()}`,
          role: 'user',
          content: [{ type: 'text', text: reviewText }],
          // 11/27：少了这一行，v4 会话日志里这条消息没有 producer 归属，
          // 整条会话 replay 直接抛 format v4 message requires a producer-owned source kind。
          source: { kind: 'circadian-review' },
        })
      })
      await runJson(python, ['--reviewed', ...extra])
      log(`自省叫了一声（${s.at}，距上次动静 ${Math.round(quietMin)} 分钟）`)
    } catch (e) {
      log(`自省失败：${clip(e?.message || e, 200)}`)
    } finally {
      reviewing = false
    }
  }

  // 自醒和自省共用同一个看表器：都是「每 N 分钟看一眼该不该动」，分的只是判据。
  if (cfg.selfWake || cfg.nightReview) {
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
            if (cfg.selfWake) void maybeWake(true)
            if (cfg.nightReview) void maybeReview(true)
          }, Math.max(1, cfg.wakeCheckMin) * 60_000),
        ),
      )
      if (cfg.selfWake) {
        log(
          `自醒挂钩：每 ${cfg.wakeCheckMin} 分钟看一次，${cfg.wakeFrom}–${cfg.wakeTo}，` +
            `间隔 ${cfg.wakeIntervalMin} 分钟，一天最多 ${cfg.wakeMaxPerDay} 次`,
        )
      }
      if (cfg.nightReview) {
        log(
          `自省挂钩：每 ${cfg.wakeCheckMin} 分钟看一次，${cfg.reviewFrom}–${cfg.reviewTo}，` +
            `安静 ${cfg.reviewQuietMin} 分钟才做，一天最多 1 次`,
        )
      }
    } else {
      log('自醒/自省跳过：timer 不可用')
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