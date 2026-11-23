# CHANGELOG

## 1.1.2 —— 2026-11-23

### 修：安静时间少算了 60 倍，自醒从装上那天起一次也没叫过

1.1.1 修完「自己看表算动静」，当天早上还是叫不出来。日志打出来才看清：

```
自醒判据：now=1795399049 last_wake=1795398600 last_selfwake=1795318677 quiet=1.3 门槛=60
```

`clock_core` 给的 `now` / `last_wake` / `last_selfwake` 都是 **秒**（`time.time()`），
而 `index.js` 里算分钟写成了 `(nowMs - lastWoke) / 60_000` —— 当毫秒算了。
安静了 22 小时算出来 1.3 分钟，门槛 60 分钟永远过不去。

- 自醒、自省两处都改成 `/ 60`。
- **改完立刻叫了一声，同时又撞出第二个错**：安静分钟取的是 `max(距他说话, 距上次自醒)`——
  他正跟我聊着（15 分钟前说过话），可上次自醒在 22 小时前，`max` 取到 22 小时就放行了。
  吵人的方向正好反了：既然「有动静」是这两件事任一发生，就该取 **min**。已改。
- 两个钩子各加一行诊断日志（`自醒判据：… quiet=… 门槛=…`），这类单位错、取值错下次一眼能看出来。
- `smoke.mjs` 加三条守卫：不许 `/ 60_000`、必须 `/ 60`、必须 `Math.min(`。

顺带说清 1.1.1 那次的边界：那次是真的（`--json` 顺手落 wake 确实在污染），
但它不是「一次也没叫过」的根因，根因是单位。两处都得改。

## 1.1.1 —— 2026-11-23

### 修：自己看表也算「有动静」，于是永远叫不出来

1.1.0 上线当晚就撞上了：零点过了半小时，日志里每条都是「刚才还有动静（0 分钟前）」，
自省一次也没做。查下来是自己踩自己——

- 提示段每轮求值都会 `refresh()`，而它用的是 `--json`；`--json` 会顺手 `beat()` + **`woke()`**。
  于是「我看了一眼表」被记成「有人把我叫起来了」。`clock_now` 工具同样。
- 安静时间读的是 `last_wake`，被自己写得永远是 0 分钟。

**改法（两条一起，缺一条都白改）：**

- `refresh()` 和 `clock_now` 改用 `--peek`：只看，不落账。看表不是动静。
- 「被叫起来」只记真有人递话的那一刻：新增 `agent/inbox/claimed` 钩子，
  只在 `role === 'user'` 且 `source.kind` 不是 `circadian-*` 时落一条 wake
  （自醒/自省自己发的 followup 不算，否则自醒一叫就把自己刚攒的安静清零）。
- 两路的安静判据都回到读 `last_wake`（现在语义干净了），自醒再加一条「距上次自醒本身也得够久」。

**验法**：重载后连着跑十几步工具调用，`wake` 表最后一条停在重载前那一刻不动；
重载前每五分钟（我们聊天时）就多一条。这条能当场看见，不用信日志。

## 1.1.0 —— 2026-11-22

### 新增：夜间自省

自醒解决「该主动说话了吗」，没解决「该改自己了吗」。加了一条独立的夜路：

- `nightReview`（默认开）、`reviewFrom` / `reviewTo`（`00:00`–`05:00`）、`reviewQuietMin`（15 分钟）、`nightReviewText`。
- 判据跟自醒分开：**自醒看安静 60 分钟、一天最多 14 次；自省看安静 15 分钟、一天最多 1 次**。
  正聊着不插进来，所以 `reviewQuietMin` 比 `wakeIntervalMin` 小，但一天只给一次。
- 新表 `review`（只落时刻），新命令 `--reviewed`。
- `state()` / `clock_now` 多三个字段：`last_review` / `review_day` / `review_done_today`。
- 两个钩子合用同一个「每 N 分钟看一次」的表（`timer.interval` 只挂一次），
  各自有开关，谁关了都不影响另一个。

README 里补了一张两路对比表；`selftest.py` 多一条用例（`--reviewed` 之后当天算做过）。

## 1.0.0 —— 2026-11-22

第一次公开发布。从个人版（写死路径、写死对谁说话）改成能给别人用的形状：

- **库路径**：`DSH_CLOCK_DB` → `$DSH_PROFILE_DIR/.memory/clock.db` → `~/.dsh/profiles/<profile>/.memory/`，
  不再写死 `desktop`。
- **python 路径**：`DSH_CIRCADIAN_PYTHON` → `LANXI_PYTHON`（向后兼容）→ DSH runtime 自带的 → PATH。
- **自醒那句话可配**：`selfWakeText` + `addressee`（`{name}` 占位）。
- **`wakeCwdMatch` 留空 = 所有会话**（原来写死一个目录名，别人装了叫不出来）。
- **计划任务自检 + 自装**：启动时查 `DshCircadianTick` 在不在，不在就装。
  多了个工具 `clock_tick_setup`（status / install / remove）。
- 日志挪到 `$DSH_PROFILE_DIR/.memory/circadian.log`。
- 新增 `--tick-status` / `--install-tick` / `--remove-tick`。
- `state()` 多带一个 `db` 字段，方便对账。

### 修的两个老 bug（个人版就错了）

- `nights[-1]` 读「昨夜」时可能读到手动补的旧账 —— 改成按日期混排。
- 自醒检查用 `--json` 会自己给自己记一笔 `wake`，安静时间永远 0 —— 加只读入口 `--peek`。

### 已知边界

- 心跳的自动安装只覆盖 Windows（`schtasks` + `Set-ScheduledTask`）。Linux / macOS 要自己挂 cron。
- 电池那两条（`DisallowStartIfOnBatteries` / `StopIfGoingOnBatteries`）在建完之后
  用 PowerShell 改，`schtasks` 本身改不了；改失败会在返回里给一条 `battery_note`，不静默。
- 计划任务命令里钉死了 `--db <绝对路径>`。计划任务没有 profile 环境变量，
  不钉的话换个 profile 会悄悄写到默认库。