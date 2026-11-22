# CHANGELOG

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