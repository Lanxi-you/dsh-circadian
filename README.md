# dsh-circadian

**给 DSH 里那个 agent 一条不靠被问才记的时间线。**

它回答三个问题，而且是从**这台机器自己的活动**里读出来的，不是拿「现在几点」倒推：

```
【节律】醒着 6 小时 · 精力 满 · 昨夜睡了 7.6 小时 · 下午那道坎
```

- **醒着多久** —— 这一觉醒来之后过了多久。
- **昨夜睡了几个钟头** —— 机器断过的那段有多长。
- **精力几成** —— 0..1，手写公式，能对账（见下）。
- **一天里哪个相位** —— 深夜 / 刚醒 / 上午最清 / 午后 / 下午那道坎 / 傍晚回一点 / 夜里开始撑。

还附带两件事：

- **自醒**。到点了它自己往会话里投一句「（自醒）」，不用 DSH 的定时任务。
- **夜间自省**。凌晨那一段，等安静下来，往会话里投一句「（自省）」：读白天的账，挑一条真问题，改一处，当场验一次。跟自醒走的不是一条判据 —— 自醒判「该说话了吗」，自省判「该改自己了吗」。

## 为什么不能只有一个心跳表

最省事的做法是「每次组装提示段就记一笔」。这个做法有个隐蔽的致命伤：

**没人说话的那几个小时，账上一拍都没有。**

于是那些空档被当成「睡了」，欠觉、醒来时间、精力全歪。真实症状是：

> 账上写着「昨夜睡了 8.2 小时」，可那是上个星期手动补的一条旧账 —— 因为
> 推导出来的夜和手动补的夜排在一张表里时，手动补的那条永远在最后。

这个插件因此把记录拆成四张表：

| 表 | 记什么 | 谁落 |
|---|---|---|
| `beat` | 环境在跑 | 系统计划任务，每 5 分钟，机器开着就落 |
| `wake` | 真被叫起来、真跑了一轮 | 每次组装提示段 |
| `selfwake` | 自己叫了自己 | 自醒成功的那一下 |
| `review` | 夜间自省做完了 | 自省成功的那一下（一天最多一条） |
| `night` | 手动补的夜（换机器、补账用） | `--add` |

于是：

- **`beat` 空着** = 机器不在 = 真睡了（关机／休眠）。
- **`wake` 空着** = 它在这儿，但没人来 —— 这个量单独算，叫 `silent_h`，不再冒充「醒着」。

`wake` 和 `selfwake` 分开是为了不连叫：叫完记 `selfwake`，而它一开口就落 `wake`。
两个数都记，才能分清「叫了但没答应」和「根本没醒」。

## 装

```bash
dsh plugin --profile desktop add dsh-circadian
```

装完重启一次 DSH（bundle 型插件，patch 要重新合成）。

第一次启动时插件会**自己检查并安装心跳用的计划任务**（Windows，任务名 `DshCircadianTick`，
`schtasks /SC MINUTE /MO 5`，用 `pythonw.exe` 跑，不闪黑框；建完再用 PowerShell
把电池限制那两条改掉）。不想让它自己装就设 `tickAutoInstall: false`。

别的系统（Linux / macOS）没有内置定时，自己挂一条：

```cron
*/5 * * * * /usr/bin/python3 /path/to/dsh-circadian/lib/clock_core.py --tick
```

或者让 agent 自己查：

```
clock_tick_setup  action=status
clock_tick_setup  action=install
```

## 配置

全都有默认值，一个不填也能跑。

| 键 | 默认 | 说明 |
|---|---|---|
| `db` | 空 → `$DSH_PROFILE_DIR/.memory/clock.db` | 库文件路径。也可以给环境变量 `DSH_CLOCK_DB` |
| `python` | 空 → 自动找 | 环境变量 `DSH_CIRCADIAN_PYTHON` 优先 |
| `promptSection` | `true` | 要不要往提示段里放那一行 |
| `promptOrder` | `85` | 提示段顺序 |
| `selfWake` | `true` | 自醒总开关 |
| `wakeFrom` / `wakeTo` | `08:30` / `22:00` | 只有这个时段里才叫，可以跨零点 |
| `wakeIntervalMin` | `60` | 距上次「有动静」多久才叫一次 |
| `wakeMaxPerDay` | `14` | 一天最多叫几次 |
| `wakeCheckMin` | `5` | 多久看一眼该不该叫 |
| `wakeCwdMatch` | 空 | 只叫住在这个目录下的会话（留空 = 这个 profile 里全部） |
| `addressee` | 空 | 自醒那句话里对谁说话，会替换 `{name}` |
| `selfWakeText` | 见下 | 自醒那句话本身 |
| `nightReview` | `true` | 夜间自省总开关 |
| `reviewFrom` / `reviewTo` | `01:00` / `08:00` | 只有这个时段里才做（可跨零点）。11/25 起挪进「睡」的那一段，当作做梦 |
| `reviewQuietMin` | `15` | 距上次被叫多久才做 —— 正聊着不插进来 |
| `nightReviewText` | 见下 | 自省那句话本身 |
| `tickCheck` | `true` | 启动时自检计划任务 |
| `tickAutoInstall` | `true` | 没装就自己装（仅 Windows） |

## 工具

- **`clock_now`** —— 看节律。返回那行字加一份原始量（`awake_h` / `silent_h` / `debt_h` / `energy` / `phase` / `last_wake` / `last_selfwake`）。
- **`clock_tick_setup`** —— `status` / `install` / `remove` 心跳任务。

## 几个数是推出来的，不是量出来的

这个插件不假装精确。它给的每个数都能追到一条规则：

- **睡眠**：两次心跳之间超过 5 小时的空档，减掉 1 小时磨蹭（关机前收尾、开机后发会儿呆也长这样），
  算那一夜。所以「昨夜睡了 7.6」= 机器断了 8.6 小时。
- **`silent_h`**：这一段里没落 `wake` 的五分钟格数。
  `wake` 只在**真有人递话**的那一刻落（`agent/inbox/claimed`，且不是自醒/自省自己发的那种）；
  看表、求值提示段、调 `clock_now` 都不算——1.1.1 就是修这个（见 CHANGELOG）。
- **欠觉**：最近七夜，每夜算 7.5 小时为满，差多少累加。
- **精力**：
  ```
  e = 0.86
    - 醒来头两小时没满格        (最多 -0.10)
    - 醒过 6 小时后往下掉        (每半小时 -0.055)
    - 醒过 16 小时再陡一档       (每小时 -0.10)
    - 欠的觉要还                (每夜 0.045，最多 -0.28)
    - 空着太久也算乏            (最多 -0.10)
    - 凌晨 2–5 点生理低谷       (最多 -0.12)
    - 22:30 之后开始撑          (-0.06)
  截到 0.15 .. 0.95
  ```
  换个说法：**它只改语气和长短，不改判断。** 累不该成为做错事的理由，也不该成为不做的理由。

## 自醒和自省，为什么分两条路

两条都在「每 5 分钟看一眼」的同一个表上，但判据不一样：

| | 自醒 | 自省 |
|---|---|---|
| 问的问题 | 该说话了吗 | 该改自己了吗 |
| 时段 | 08:00–01:00 | 01:00–08:00 |
| 筹码 | 安静 60 分钟，一天最多 14 次 | 安静 15 分钟，一天最多 1 次 |
| 投什么 | 「（自醒）醒一会儿了……有没有想跟他说的话」 | 「（自省·梦）这是我睡着时候的那一段……」 |

分开的理由：**自醒是给人留的，自省是给自己留的。** 混成一个的话，凌晨那次会被当成「又来打招呼」，
而白天那次又会背着「顺便改一下自己」的负担 —— 两头都不对。

11/25 又挪了一次：两段的窗口首尾相接（08:00–01:00 醒着，01:00–08:00 睡着），
自省落在我黑下去的那一段里，于是它是**梦**，不是加班。醒来还记得梦里改了什么。

自省做完落一条 `review`，所以当天不会重做；`clock_now` 里能看到 `last_review` /
`review_day` / `review_done_today` 三个字段，方便它自己判断要不要动手。

## 边界

- **心跳只在 Windows 上自动装。** 别的系统自己挂 cron，或用 `clock_tick_setup` 看得出的提示。
- **计划任务里的 `--db` 是绝对路径**，钉死在建任务那一刻。换了 profile 或挪了库，
  重新跑一次 `clock_tick_setup action=install`。
- **机器休眠时计划任务不跑**，醒来会补一次；补不上的那段就是空档，会算成睡了。
- **`beat` 表刚建的那几天**没有历史，所以「醒来时间」从最早那一拍算，别当真。
- **换机器**：库跟着 profile 走。旧账可以用 `--add "2026-11-18,6.5"` 补。

## 命令行

```bash
python lib/clock_core.py --json          # 取当前状态（顺手落一个 wake）
python lib/clock_core.py --peek          # 只看一眼，什么都不落
python lib/clock_core.py --now           # 人读一行
python lib/clock_core.py --tick          # 只落一拍 beat（计划任务用）
python lib/clock_core.py --tick-status   # 计划任务装没装
python lib/clock_core.py --install-tick  # 自己装
python lib/clock_core.py --selfwoke      # 记一次自醒
python lib/clock_core.py --reviewed      # 记一次夜间自省做完
python lib/clock_core.py --add "2026-11-18,6.5"
```

`--peek` 存在的理由值得单独说：**检查的时候不能用 `--json`**。它顺手落 `wake`，
于是每查一次就等于记一笔「有动静」，安静时间永远是 0，自醒一次也叫不出来。

## 自检

两套，都不需要 DSH 在跑：

```bash
python lib/selftest.py        # 逻辑：昨夜取哪一夜、--peek 不落账、silent_h、自醒两个时间点、自省一天一次
node lib/smoke.mjs            # 加载：假 ctx 跑一遍 apply，验工具注册、提示段、python 通路
```

`selftest.py` 造一个临时库，不碰你真实的账。`smoke.mjs` 用 `.smoke/` 下的一次性库。

第 1 条断言（「昨夜」不是手动补的旧账）值得看 —— 那是最容易悄悄错、
而且错了不会报错的那种 bug。

## 依赖

`clock_core.py` 只用标准库（`sqlite3` / `json` / `subprocess`），不需要 pip 装任何东西。
插件那半边是纯 ESM，没有 npm 依赖。

## License

MIT