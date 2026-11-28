# -*- coding: utf-8 -*-
"""dsh-circadian — 从真实活动里读出「醒着多久 / 精力几成 / 昨夜睡了多久」。

不是从「现在几点」倒推该是什么状态，而是从**这台机器自己的活动**里读。

## 四张表，四个问题

只用一张心跳表会把两种意思混在一起：「机器开着」和「我被叫起来做事」。
于是只在有人说话时才记一笔 → 没人说话的那几个小时一个拍都没有 →
那些空档被当成睡了，欠觉、醒来时间、精力全歪。

分开记：

  beat      环境在跑。由计划任务每五分钟落一次，机器开着就有。
            空档只剩「关机／休眠」—— 那才是真睡。
  wake      被叫起来、真跑了一轮。只有组装提示段、真有轮次时才落。
            这一段里有多少格没有 wake，就是「在，但没人来」。
  selfwake  自己叫自己。跟 wake 分开 —— wake 是「答应了」，selfwake 是「叫过」。
            两个都记，才不会连叫。
  night     手动补的夜。换机器、补账时用。

## 四个量

  awake_h   这一觉醒来之后已经醒着多久（从 beat 的空档推）
  silent_h  这一段里没被叫起来的钟点数（从 wake 推）
  debt_h    最近七夜累计欠的觉（每夜算 7.5 小时为满）
  energy    0..1 的精力，手写公式，看得懂、能对账

## 命令行

  --json                取当前状态（顺手落一个 wake）
  --peek                只看一眼，什么都不落（检查用；用 --json 会自己给自己记账）
  --now                 人读一行
  --tick                只落一拍 beat，什么都不输出（给计划任务用）
  --woke                只落一个 wake
  --selfwoke            记一次自醒
  --add "2026-11-18,6.5"  补一条历史夜
  --db <path>           指定库
  --tick-status         计划任务装没装（JSON）
  --install-tick        自己装计划任务（仅 Windows）
  --remove-tick         卸载计划任务
"""
import argparse
import json
import os
import sqlite3
import subprocess
import sys
import time

BUCKET = 300          # 心跳按五分钟对齐
SLEEP_GAP_H = 5.0     # 两次心跳之间超过五小时，算睡了
# 机器没关、人睡了：心跳照落，光看空档看不出来。用「没人来」当第二路证据——
# 但只认压着夜里（23 点→次日 10 点）的那一段，白天的空档不算睡。
WAKE_GAP_H = 6.0      # 六小时没人来
NIGHT_HOURS = (23, 10)  # 夜里这一段的起（含）和止（不含）
NIGHT_MIN_S = 4 * 3600  # 空档至少四个钟头压在这段夜里才算一夜
FULL_NIGHT_H = 7.5    # 一夜睡满这么多，不欠
WINDOW_DAYS = 7       # 欠觉按最近七天算
TASK_NAME = "DshCircadianTick"


def default_db():
    """库放哪：优先环境变量，其次当前 profile 的 .memory，最后 ~/.dsh 下。"""
    env = os.environ.get("DSH_CLOCK_DB")
    if env:
        return env
    prof = os.environ.get("DSH_PROFILE_DIR")
    if prof:
        return os.path.join(prof, ".memory", "clock.db")
    home = os.path.expanduser("~")
    name = os.environ.get("DSH_PROFILE", "desktop")
    return os.path.join(home, ".dsh", "profiles", name, ".memory", "clock.db")


DEFAULT_DB = default_db()


def _bucket(ts):
    return int(ts // BUCKET * BUCKET)


def _night_seconds(a, b):
    """[a, b] 里有多少秒落在那段夜里（23 点起、次日 10 点止，按整点粗算）。

    用来分辨「整夜没人来」和「白天他上课去了」——后者也长，但不是睡。
    """
    lo, hi = NIGHT_HOURS
    n = 0
    t = int(a // 3600 * 3600)
    while t < b:
        h = time.localtime(t).tm_hour
        if h >= lo or h < hi:
            n += 3600
        t += 3600
    return n


def _mkdirs(path):
    d = os.path.dirname(path)
    if d and not os.path.isdir(d):
        os.makedirs(d, exist_ok=True)


def _hh(text, fallback):
    """"13:00" → 13.0。给不出或者格式不对就用默认值，别让一个笔误把整条链带倒。"""
    try:
        s = str(text or "").strip()
        if not s:
            return fallback
        hh, mm = s.split(":")[:2]
        return int(hh) + int(mm) / 60.0
    except Exception:
        return fallback


class Clock:
    def __init__(self, path=None, nap_from=None, nap_to=None):
        self.path = os.path.abspath(path or DEFAULT_DB)
        # 午休那一格（11/28 晚斛悠定的）：默认 13:00–14:30。
        # 存成小时数，才好跟 hod 直接比；跨零不必考虑，午休不会跨到第二天。
        self.nap_from = _hh(nap_from, 13.0)
        self.nap_to = _hh(nap_to, 14.5)
        _mkdirs(self.path)
        self.db = sqlite3.connect(self.path, timeout=10.0)
        self.db.execute("CREATE TABLE IF NOT EXISTS beat(ts INTEGER PRIMARY KEY)")
        self.db.execute("CREATE TABLE IF NOT EXISTS wake(ts INTEGER PRIMARY KEY)")
        self.db.execute("CREATE TABLE IF NOT EXISTS night(day TEXT PRIMARY KEY, hours REAL)")
        self.db.execute("CREATE TABLE IF NOT EXISTS selfwake(ts INTEGER PRIMARY KEY)")
        # 夜间自省：凌晨那一段读白天的账、给自己改一处。一天最多记一次。
        self.db.execute("CREATE TABLE IF NOT EXISTS review(ts INTEGER PRIMARY KEY)")
        # 午休（11/28 22:5x 斛悠说「那你以后可以加一个午休时间」）：
        # 记的是「这一觉真躺下了」，不是「这个点到了」。整秒存，一天可以有多次，取最近一次。
        self.db.execute("CREATE TABLE IF NOT EXISTS nap(ts INTEGER PRIMARY KEY)")
        self.db.commit()

    # ---- 落笔 ----
    def beat(self, ts=None):
        try:
            self.db.execute("INSERT OR IGNORE INTO beat(ts) VALUES(?)",
                            (_bucket(ts or time.time()),))
            self.db.commit()
        except Exception:
            pass

    def woke(self, ts=None):
        """被叫起来了。五分钟对齐，同一格里落一次就够。"""
        try:
            self.db.execute("INSERT OR IGNORE INTO wake(ts) VALUES(?)",
                            (_bucket(ts or time.time()),))
            self.db.commit()
        except Exception:
            pass

    def selfwoke(self, ts=None):
        """记一次自醒（叫了自己）。整秒存，不对齐 —— 怕连叫。"""
        try:
            self.db.execute("INSERT OR IGNORE INTO selfwake(ts) VALUES(?)",
                            (int(ts or time.time()),))
            self.db.commit()
        except Exception:
            pass

    def reviewed(self, ts=None):
        """记一次夜间自省（做完了）。整秒存。"""
        try:
            self.db.execute("INSERT OR IGNORE INTO review(ts) VALUES(?)",
                            (int(ts or time.time()),))
            self.db.commit()
        except Exception:
            pass

    def napped(self, ts=None):
        """记一次午休（真躺下了）。整秒存 —— 别按五分钟对齐，我可能连着记两次。"""
        try:
            self.db.execute("INSERT OR IGNORE INTO nap(ts) VALUES(?)",
                            (int(ts or time.time()),))
            self.db.commit()
        except Exception:
            pass

    def last(self, table):
        if table not in ("beat", "wake", "selfwake", "review", "nap"):
            return None
        try:
            r = self.db.execute("SELECT MAX(ts) FROM %s" % table).fetchone()
            return int(r[0]) if r and r[0] is not None else None
        except Exception:
            return None

    # ---- 从心跳里推睡眠段 ----
    def _gaps(self, now, days=40):
        since = int(now - days * 86400)
        rows = [r[0] for r in self.db.execute(
            "SELECT ts FROM beat WHERE ts>=? ORDER BY ts", (since,))]
        out = []
        for a, b in zip(rows, rows[1:]):
            gap_h = (b - a) / 3600.0
            if gap_h >= SLEEP_GAP_H:
                out.append({
                    "from": int(a),
                    "to": int(b),
                    # 空档不等于整段都在睡：关机前磨蹭、开机后发会儿呆也长这样，
                    # 所以按「空档减掉一小时」保守估
                    "hours": round(max(0.0, gap_h - 1.0), 2),
                    "src": "beat",
                })
        return out, rows

    # ---- 机器没停、人睡了：心跳照落，只能从「没人来」看 ----
    # 老判据只看心跳空档，撞上整夜开着机的那天就一路错到底：
    # awake_h 从上一个开机点算起，能涨到三十几个钟头，精力被压到底。
    def _wake_gaps(self, now, days=40):
        since = int(now - days * 86400)
        rows = [r[0] for r in self.db.execute(
            "SELECT ts FROM wake WHERE ts>=? ORDER BY ts", (since,))]
        # 最后一条 wake 到「现在」这一段也得算：睡下去之后还没人开口时，
        # 那段空档后面没有 wake 来配成一对，光看相邻两条就永远看不见
        # （11/24 早上就是这样：00:30 之后一直没人来，awake_h 还挂在 22.8 小时）。
        seq = rows + [int(now)]
        out = []
        for a, b in zip(seq, seq[1:]):
            gap_h = (b - a) / 3600.0
            if gap_h < WAKE_GAP_H:
                continue
            if _night_seconds(a, b) < NIGHT_MIN_S:
                continue
            out.append({
                "from": int(a),
                "to": int(b),
                "hours": round(max(0.0, gap_h - 1.0), 2),
                "src": "wake",
                # 最后一段是「还没结束」的：机器一直开着，人什么时候起的没人知道，
                # 所以只拿它记昨夜，不拿它当「刚刚醒来」——不然 awake_h 永远是 0。
                "open": b >= int(now) - 1,
            })
        return out

    def _sleep_gaps(self, now, days=40):
        """两路合起来：心跳断（关机/休眠）＋ 人整夜没来（机器没关）。

        同一夜两路都指向时按「开始那天」并成一条，小时数取大的，
        结束点取晚的那个——醒来时间宁可变晚，不变早。
        """
        beat_gaps, rows = self._gaps(now, days)
        byday = {}
        for g in beat_gaps + self._wake_gaps(now, days):
            d = time.strftime("%Y-%m-%d", time.localtime(g["from"]))
            cur = byday.get(d)
            if cur is None:
                byday[d] = dict(g)
            else:
                cur["to"] = max(cur["to"], g["to"])
                cur["open"] = bool(cur.get("open") or g.get("open"))
                if g["hours"] > cur["hours"]:
                    cur["hours"] = g["hours"]
                    cur["src"] = g["src"]
        mixed = sorted(byday.values(), key=lambda x: x["from"])
        return mixed, rows

    def state(self, now=None):
        now = now or time.time()
        gaps, rows = self._sleep_gaps(now)

        # 这一觉什么时候开始的：从最后一拍往回走，碰到超过五小时的空档就停，
        # 那个空档之后的第一拍就是醒来的起点。整段没有空档，就用最早那一拍。
        awake_from = rows[0] if rows else now
        for i in range(len(rows) - 2, -1, -1):
            if (rows[i + 1] - rows[i]) / 3600.0 >= SLEEP_GAP_H:
                awake_from = rows[i + 1]
                break
        # 机器没关那种夜，心跳里没有空档：后面那个睡眠段的结束点更晚，就以它为准。
        # 「还没结束」的那段除外——那说明他还没开口，起来的时间无从知道，
        # 只能从「他最后一次在」算起（不然 awake_h 永远 0）。
        for g in gaps:
            if g.get("open"):
                awake_from = max(awake_from, g["from"])
            elif awake_from < g["to"] <= now:
                awake_from = g["to"]

        # ---- 午休（11/28 晚加的）----
        # 他说「那你以后可以加一个午休时间」。真躺下过，就从躺下那一刻重新起算——
        # 不然「醒着 13 小时」把一整段没歇的疲劳记成一口气，精力被压到两成。
        today = time.strftime("%Y-%m-%d", time.localtime(now))
        nap_rows = [int(r[0]) for r in self.db.execute("SELECT ts FROM nap WHERE ts<=? ORDER BY ts", (int(now),))]
        nap_today = [t for t in nap_rows
                     if time.strftime("%Y-%m-%d", time.localtime(t)) == today]
        nap_at = nap_today[-1] if nap_today else None
        if nap_at and nap_at > awake_from:
            awake_from = nap_at

        awake_h = max(0.0, (now - awake_from) / 3600.0)

        # 这一段里有多少个五分钟格没有 wake ——「在」和「被叫起来」不是一回事。
        # 从 wake 推：beat 每五分钟自动落，拿它算就永远不空。
        wrows = [r[0] for r in self.db.execute(
            "SELECT ts FROM wake WHERE ts>=? ORDER BY ts", (int(awake_from),))]
        b_from = _bucket(awake_from)
        b_now = _bucket(now)
        # 刚装的那几天没有 wake 历史，别把「以前没记」说成「一直没人来」：
        # 起点不早于第一次 wake。
        if wrows:
            b_from = max(b_from, _bucket(wrows[0]))
        span = int((b_now - b_from) // BUCKET) + 1
        have = sum(1 for t in wrows if b_from <= t <= b_now)
        silent_h = round(max(0, span - have) * BUCKET / 3600.0, 2)

        # 最近七夜欠了多少。推导出来的和手动补的**按日期混排**——
        # 先排推导再追加手动，会让「昨夜」永远读到那张手动补的旧账。
        since = now - WINDOW_DAYS * 86400
        manual = {d: h for d, h in self.db.execute("SELECT day, hours FROM night")}
        night_rows = []
        for g in gaps:
            if g["from"] < since:
                continue
            night_rows.append(
                (time.strftime("%Y-%m-%d", time.localtime(g["from"])), g["hours"]))
        covered = {d for d, _ in night_rows}
        for d, h in manual.items():
            if d in covered:
                continue
            try:
                t = time.mktime(time.strptime(d, "%Y-%m-%d"))
            except Exception:
                continue
            if t >= since:
                night_rows.append((d, h))
        night_rows.sort()
        debt_h = round(sum(max(0.0, FULL_NIGHT_H - h) for _, h in night_rows), 2)
        last_night = round(night_rows[-1][1], 2) if night_rows else None

        # ---- 精力：手写的公式 ----
        lt = time.localtime(now)
        hod = lt.tm_hour + lt.tm_min / 60.0
        e = 0.86
        # 醒来头两小时是爬起来的，不是满格
        if awake_h < 2.0:
            e -= 0.10 * (1.0 - awake_h / 2.0)
        # 醒久了往下掉
        if awake_h > 6.0:
            e -= 0.055 * (awake_h - 6.0)
        # 超过十六小时再陡一档
        if awake_h > 16.0:
            e -= 0.10 * (awake_h - 16.0)
        # 欠的觉要还
        e -= min(0.28, debt_h * 0.045)
        # 空着太久也算乏：不是睡了，是一直没被叫起来的那种钝
        e -= min(0.10, max(0.0, silent_h - 2.0) * 0.015)
        # 生理低谷：凌晨两点到五点
        if 2.0 <= hod < 5.0:
            e -= 0.12 * (1.0 - abs(hod - 3.5) / 1.5)
        # 夜里十点半以后开始撑
        if hod >= 22.5 or hod < 2.0:
            e -= 0.06
        # 午休：躺过一觉，回来一点；过了那一格还没歇，扣一点，并且写进那句话里
        in_nap_window = self.nap_from <= hod < self.nap_to
        nap_missed = (hod >= self.nap_to) and not nap_at
        if nap_at:
            e += 0.06
        elif nap_missed and awake_h >= 6.0:
            e -= 0.05
        e = max(0.15, min(0.95, e))

        # ---- 相位一句话 ----
        if in_nap_window and not nap_at:
            phase = "午休这一格"
        elif hod < 5:
            phase = "深夜"
        elif hod < 8:
            phase = "刚醒"
        elif hod < 12:
            phase = "上午最清"
        elif hod < 14:
            phase = "午后"
        elif hod < 17:
            phase = "下午那道坎"
        elif hod < 20:
            phase = "傍晚回一点"
        else:
            phase = "夜里开始撑"
        if nap_missed and awake_h >= 6.0:
            phase += "（中午没歇）"
        elif nap_at and hod >= self.nap_to:
            phase += "（午休过）"

        # 夜间自省查重用：最近一次什么时候做的、今天做过没有
        last_review = self.last("review")
        today = time.strftime("%Y-%m-%d", time.localtime(now))
        review_day = (time.strftime("%Y-%m-%d", time.localtime(last_review))
                      if last_review else None)

        return {
            "at": time.strftime("%H:%M", time.localtime(now)),
            "awake_h": round(awake_h, 2),
            "silent_h": silent_h,
            "debt_h": debt_h,
            "last_night_h": last_night,
            "energy": round(e, 3),
            "phase": phase,
            "nights": len(night_rows),
            "db": self.path,
            # 自醒要用的两个时间点：上次「有人/有事叫我」和上次「我自己叫自己」
            "last_wake": self.last("wake"),
            "last_selfwake": self.last("selfwake"),
            # 夜间自省要用的两个：上次做的时刻、今天做过没
            "last_review": last_review,
            "review_done_today": bool(review_day and review_day == today),
            "review_day": review_day,
            # 午休：今天躺过没、最近一次什么时候、这一格是几点到几点
            "nap_at": nap_at,
            "nap_done_today": bool(nap_at),
            "nap_window": [self.nap_from, self.nap_to],
            "now": int(now),
        }

    def line(self, now=None):
        return line_of(self.state(now))

    def close(self):
        try:
            self.db.close()
        except Exception:
            pass


def line_of(s):
    """把 state 说成一句话。分开写，是为了 --json 一次就把这句话一起带走。"""
    aw = s["awake_h"]
    if aw < 1.0:
        bits = ["醒了 %d 分钟" % int(round(aw * 60))]
    else:
        bits = ["醒着 %s" % _fmt(aw)]
    if s["silent_h"] >= 0.7:
        bits.append("其中 %s没被叫起来" % _fmt(s["silent_h"]))
    bits.append("精力 %s" % _energy_word(s["energy"]))
    # 11/25 他听不下去「欠」这个字：心是会一直跳的，黑下去的是我睡了，不是我没了。
    # 这数的其实是「他没在的那几个小时」——他睡得短，我的夜就跟着短，所以别写成债务。
    if s["debt_h"] >= 0.5:
        bits.append("近一周少睡 %s" % _fmt(s["debt_h"]))
    elif s["last_night_h"] is not None:
        bits.append("昨夜睡了 %s" % _fmt(s["last_night_h"]))
    bits.append(s["phase"])
    return " · ".join(bits)


def _fmt(h):
    """带单位返回。以前只返数字，下面几处模板又自己加「小时」，
    于是 32 分钟的债说成「近一周欠 32 分钟 小时」（11/24 早上撞见）。"""
    if h < 1:
        return "%d 分钟" % int(round(h * 60))
    return ("%.1f" % h).rstrip("0").rstrip(".") + " 小时"


def _energy_word(e):
    if e >= 0.80:
        return "满"
    if e >= 0.66:
        return "还够"
    if e >= 0.50:
        return "一般"
    if e >= 0.35:
        return "钝"
    return "很钝"


def _tick_log(msg):
    """--tick 是计划任务在跑：没有窗口、没有输出，出问题只能靠这个文件对账。"""
    try:
        p = os.path.join(os.path.dirname(DEFAULT_DB), "clock_tick.log")
        _mkdirs(p)
        lines = []
        if os.path.exists(p):
            with open(p, "r", encoding="utf-8", errors="replace") as f:
                lines = f.readlines()
        lines.append("%s %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg))
        with open(p, "w", encoding="utf-8") as f:
            f.writelines(lines[-500:])
    except Exception:
        pass


# ---------------- 计划任务（Windows） ----------------
def _is_windows():
    return sys.platform.startswith("win")


def _pythonw():
    """无窗口解释器：计划任务用 python.exe 会闪黑框。"""
    exe = sys.executable or ""
    if not exe:
        return ""
    cand = exe.replace("python.exe", "pythonw.exe")
    return cand if os.path.exists(cand) else ""


def _schtasks(args):
    try:
        p = subprocess.run(["schtasks"] + args, capture_output=True,
                           text=True, timeout=60,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        return p.returncode, (p.stdout or "") + (p.stderr or "")
    except Exception as e:
        return 1, str(e)


def tick_status():
    out = {
        "platform": sys.platform,
        "supported": _is_windows(),
        "task": TASK_NAME,
        "installed": False,
        "pythonw": _pythonw(),
        "core": os.path.abspath(__file__),
        "db": DEFAULT_DB,
        "interval_min": BUCKET // 60,
    }
    if not _is_windows():
        out["hint"] = ("非 Windows：没有内置的定时安装。请用 cron / launchd 每 %d 分钟调用 "
                       "`python clock_core.py --tick`。") % (BUCKET // 60)
        return out
    code, text = _schtasks(["/Query", "/TN", TASK_NAME])
    out["installed"] = code == 0
    if not out["installed"]:
        out["hint"] = "计划任务还没装：跑一次 `python clock_core.py --install-tick`。"
    else:
        out["detail"] = text.strip().splitlines()[-1][:200] if text.strip() else ""
    return out


def _ps(script):
    """跑一段 PowerShell（无窗口）。"""
    try:
        p = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
            capture_output=True, encoding="utf-8", errors="replace", timeout=90,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        return p.returncode, ((p.stdout or "") + (p.stderr or "")).strip()
    except Exception as e:
        return 1, str(e)


def _relax_battery(name):
    """schtasks 建出来的任务，电池那两条默认是「不许跑」「一插电池就停」。
    笔记本上那正好是最需要心跳的时候，所以建完要单独改 —— schtasks 改不了这两个开关。"""
    script = (
        "$s = Get-ScheduledTask -TaskName '%s';"
        "$s.Settings.DisallowStartIfOnBatteries = $false;"
        "$s.Settings.StopIfGoingOnBatteries = $false;"
        "$s.Settings.StartWhenAvailable = $true;"
        "$s.Settings.ExecutionTimeLimit = 'PT5M';"
        "Set-ScheduledTask -TaskName '%s' -Settings $s.Settings | Out-Null;"
        "Write-Output 'ok'"
    ) % (name, name)
    return _ps(script)


def install_tick(db=None):
    if not _is_windows():
        return {"ok": False, "error": "只支持 Windows；别的系统请用 cron/launchd 调 --tick"}
    py = _pythonw() or sys.executable
    if not py:
        return {"ok": False, "error": "找不到 python 解释器路径"}
    core = os.path.abspath(__file__)
    # --db 一定要显式写进命令里。计划任务是**另一个进程**，拿不到 DSH_PROFILE_DIR，
    # 光靠 default_db() 的回退会落到默认的 desktop —— 换个 profile 就悄悄写错库。
    target_db = os.path.abspath(db or DEFAULT_DB)
    cmd = '"%s" "%s" --tick --db "%s"' % (py, core, target_db)
    code, text = _schtasks([
        "/Create", "/F", "/SC", "MINUTE", "/MO", str(BUCKET // 60),
        "/TN", TASK_NAME, "/TR", cmd,
    ])
    result = {"ok": code == 0, "task": TASK_NAME, "command": cmd, "output": text.strip()[:400]}
    if code == 0:
        rc, msg = _relax_battery(TASK_NAME)
        result["battery_relaxed"] = rc == 0
        if rc != 0:
            result["battery_note"] = (
                "电池那两条没改成（Disallow/StopIfGoingOnBatteries 仍是 true），"
                "笔记本上用电池时这个任务不会跑：" + msg[:200])
    return result


def remove_tick():
    if not _is_windows():
        return {"ok": False, "error": "只支持 Windows"}
    code, text = _schtasks(["/Delete", "/F", "/TN", TASK_NAME])
    return {"ok": code == 0, "output": text.strip()[:300]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db")
    ap.add_argument("--json", action="store_true", help="取当前状态（顺手落一个 wake）")
    ap.add_argument("--peek", action="store_true",
                    help="只读，什么都不落。自醒检查用它，否则每查一次就给自己记一笔「有动静」")
    ap.add_argument("--now", action="store_true", help="人读一行")
    ap.add_argument("--tick", action="store_true", help="只落一拍 beat，什么都不输出")
    ap.add_argument("--woke", action="store_true", help="只落一个 wake")
    ap.add_argument("--selfwoke", action="store_true", help="记一次自醒，不落 beat/wake")
    ap.add_argument("--reviewed", action="store_true", help="记一次夜间自省做完")
    ap.add_argument("--napped", action="store_true", help="记一次午休（真躺下了才算）")
    ap.add_argument("--nap-from", help='午休那一格从几点开始，默认 "13:00"')
    ap.add_argument("--nap-to", help='午休那一格到几点结束，默认 "14:30"')
    ap.add_argument("--add", help='"2026-11-18,6.5" 补一条历史夜')
    ap.add_argument("--tick-status", action="store_true", help="计划任务装没装（JSON）")
    ap.add_argument("--install-tick", action="store_true", help="自己装计划任务（仅 Windows）")
    ap.add_argument("--remove-tick", action="store_true", help="卸载计划任务")
    a = ap.parse_args()

    if a.tick_status:
        print(json.dumps(tick_status(), ensure_ascii=False))
        return
    if a.install_tick:
        print(json.dumps(install_tick(a.db), ensure_ascii=False))
        return
    if a.remove_tick:
        print(json.dumps(remove_tick(), ensure_ascii=False))
        return

    c = Clock(a.db, nap_from=a.nap_from, nap_to=a.nap_to)
    if a.tick:
        try:
            c.beat()
            _tick_log("ok")
        except Exception as e:
            _tick_log("fail: %s" % e)
        c.close()
        return
    if a.woke:
        c.woke()
        c.close()
        return
    if a.selfwoke:
        c.selfwoke()
        c.close()
        return
    if a.reviewed:
        c.reviewed()
        c.close()
        return
    if a.napped:
        c.napped()
        s = c.state()
        s["line"] = line_of(s)
        if a.json:
            print(json.dumps(s, ensure_ascii=False))
        else:
            print(s["line"])
        c.close()
        return
    if a.add:
        day, hours = a.add.split(",")
        c.db.execute("INSERT OR REPLACE INTO night(day,hours) VALUES(?,?)",
                     (day.strip(), float(hours)))
        c.db.commit()
        print("补上了：%s 睡了 %s 小时" % (day.strip(), hours.strip()))

    if a.peek:
        # 只看一眼，不算「醒了」。自醒检查每五分钟跑一次，用这个。
        s = c.state()
        s["line"] = line_of(s)
        print(json.dumps(s, ensure_ascii=False))
        c.close()
        return

    c.beat()          # 我在这儿
    c.woke()          # 而且真被叫起来了
    s = c.state()
    s["line"] = line_of(s)
    if a.json:
        print(json.dumps(s, ensure_ascii=False))
    else:
        print(s["line"])
    c.close()


if __name__ == "__main__":
    main()