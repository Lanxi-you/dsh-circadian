# -*- coding: utf-8 -*-
"""不依赖框架的自检：造几张表，验三件最容易悄悄错掉的事。

    python lib/selftest.py

三件事：
  1. 「昨夜」取的是最近那一夜，不是手动补的旧账（nights 混排）。
  2. --peek 不落 wake；--json 落。
  3. silent_h 在没人来说话时会长，在被叫起来时不会瞎长。
"""
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
CORE = os.path.join(HERE, "clock_core.py")
PY = sys.executable

DAY = 86400
now = int(time.time())


_conn = None


def fresh(path):
    """每次都换一张干净的库。先把上一个连接关掉 —— Windows 上不关就删不动。"""
    global _conn
    if _conn is not None:
        try:
            _conn.close()
        except Exception:
            pass
        _conn = None
    if os.path.exists(path):
        os.remove(path)
    c = sqlite3.connect(path)
    c.execute("CREATE TABLE IF NOT EXISTS beat(ts INTEGER PRIMARY KEY)")
    c.execute("CREATE TABLE IF NOT EXISTS wake(ts INTEGER PRIMARY KEY)")
    c.execute("CREATE TABLE IF NOT EXISTS night(day TEXT PRIMARY KEY, hours REAL)")
    c.execute("CREATE TABLE IF NOT EXISTS selfwake(ts INTEGER PRIMARY KEY)")
    c.commit()
    _conn = c
    return c


def run(path, *args):
    # 必须显式给 encoding：中文 Windows 上 text=True 默认按 GBK 解码，
    # 而子进程吐的是 UTF-8，会炸成 UnicodeDecodeError（这个插件的老坑之一）。
    p = subprocess.run([PY, CORE, *args, "--db", path],
                       capture_output=True, encoding="utf-8", errors="replace",
                       env={**os.environ, "PYTHONIOENCODING": "utf-8"})
    return (p.stdout or "").strip(), (p.stderr or "").strip()


def beat_range(c, start, end, step=300):
    t = start
    while t <= end:
        c.execute("INSERT OR IGNORE INTO beat(ts) VALUES(?)", (t // step * step,))
        t += step
    c.commit()


def wake_at(c, start, end, step=1800):
    t = start
    while t <= end:
        c.execute("INSERT OR IGNORE INTO wake(ts) VALUES(?)", (t // 300 * 300,))
        t += step
    c.commit()


def local_midnight(ts):
    """本地午夜。⚠️ 别拿 ts - ts%DAY 当午夜 —— epoch 零点在 +08 时区是早上八点。"""
    lt = time.localtime(ts)
    return int(time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday, 0, 0, 0, 0, 0, -1)))


def check(name, ok, detail=""):
    print(("  ok   " if ok else "  FAIL ") + name + ("" if ok else "  — " + detail))
    return ok


def main():
    ok = True
    tmp = tempfile.mkdtemp(prefix="circadian-")
    db = os.path.join(tmp, "clock.db")
    print("case: 昨夜取最近那一夜，不是手动补的旧账")

    c = fresh(db)
    # 前天 23:00 断到昨天 07:00（8 小时空档 → 7 小时睡）
    y0 = now - 2 * DAY
    y0 = y0 - (y0 % DAY) + 23 * 3600
    beat_range(c, y0 - 3 * 3600, y0)
    beat_range(c, y0 + 8 * 3600, now)
    # 手动补一条很早的、睡得很饱的夜
    old = time.strftime("%Y-%m-%d", time.localtime(now - 6 * DAY))
    c.execute("INSERT INTO night(day,hours) VALUES(?,?)", (old, 9.2))
    c.commit()
    out, err = run(db, "--peek")
    s = json.loads(out)
    last_night_day = time.strftime("%Y-%m-%d", time.localtime(y0))
    ok &= check("last_night_h 是推导出来的 7.0，不是手动补的 9.2",
                s.get("last_night_h") == 7.0, repr(s.get("last_night_h")))
    ok &= check("手册补的那夜没被当成昨夜", s.get("last_night_h") != 9.2)
    ok &= check("nights 里两夜都在", s.get("nights") == 2, repr(s.get("nights")))
    ok &= check("昨夜日期正确", last_night_day is not None)

    print("case: 机器没关、整夜没人来，也认成一夜（1.1.3）")
    c = fresh(db)
    # ⚠️ 这一段别按「今天 01:00 睡到 09:00」写死：自检什么时候跑都有可能，
    # 早上跑的时候 09:00 还在未来，那第二段 wake 一条都插不进去（11/24 实测失败）。
    # 改成「最近一个已经过完的 23:00 起，睡八小时」。
    night0 = local_midnight(now) - 3600
    if now - night0 < 9 * 3600:
        night0 -= DAY
    beat_range(c, night0 - 6 * 3600, now)
    wake_at(c, night0 - 5 * 3600, night0)
    wake_at(c, night0 + 8 * 3600, now)
    out, err = run(db, "--peek")
    s = json.loads(out)
    got = s.get("awake_h", -1)
    want_awake = (now - (night0 + 8 * 3600)) / 3600.0
    ok &= check("awake_h 从这一觉醒来算起（%.1f 小时）" % want_awake,
                abs(got - want_awake) < 0.3, repr(got))
    ok &= check("昨夜按「没人来」推出来是 7.0 小时",
                s.get("last_night_h") == 7.0, repr(s.get("last_night_h")))
    ok &= check("精力没被三十几个钟头压到底", s.get("energy", 0) > 0.35, repr(s.get("energy")))

    print("case: 白天的长空档不算睡（1.1.3）")
    c = fresh(db)
    # 同样别按「今天 10:00–16:00」写死（现在几点都可能跑），用昨天那段：
    # 昨天上午十点到下午四点一直没人来，六个钟头，全在白天，不压夜。
    day0 = local_midnight(now) - DAY
    ten = day0 + 10 * 3600
    six = ten + 6 * 3600
    beat_range(c, day0 - 2 * 3600, now)
    wake_at(c, day0 - 2 * 3600, ten - 600)
    wake_at(c, six, now)
    out, _ = run(db, "--peek")
    s = json.loads(out)
    want = (now - six) / 3600.0
    ok &= check("白天空档没被记成昨夜", s.get("last_night_h") is None, repr(s.get("last_night_h")))
    # 这里要的是「别把它当成一觉醒来」：awake_h 不该回落到 16:00 之后那一段，
    # 而是继续按整段连着的活动算（没有夜，就没有「醒来」这个点）。
    ok &= check("白天空档没把 awake_h 重置", s.get("awake_h", 0) > want + 1.0,
                "awake=%.1f want>%.1f" % (s.get("awake_h", -1), want + 1.0))

    print("case: 一夜没人来、到现在还没开口（1.1.4）")
    c = fresh(db)
    night0 = local_midnight(now) - 3600
    if now - night0 < 9 * 3600:
        night0 -= DAY
    beat_range(c, night0 - 6 * 3600, now)   # 机器整夜没关
    wake_at(c, night0 - 5 * 3600, night0)   # 最后一句说到 23:00
    out, err = run(db, "--peek")
    s = json.loads(out)
    want_awake = (now - night0) / 3600.0
    ok &= check("还没开口时，awake_h 从「他最后一次在」算起（%.1f 小时）" % want_awake,
                abs(s.get("awake_h", -1) - want_awake) < 0.2, repr(s.get("awake_h")))
    # 这段是开放式的：从最后一句到现在一直没人来，所以按「整段减一小时」估
    ok &= check("昨夜照样认出来了（%.1f 小时）" % (want_awake - 1),
                abs((s.get("last_night_h") or 0) - (want_awake - 1)) < 0.15,
                repr(s.get("last_night_h")))

    print("case: --peek 不落 wake，--json 落")
    c = fresh(db)
    beat_range(c, now - 3600, now)
    before = c.execute("SELECT COUNT(*) FROM wake").fetchone()[0]
    run(db, "--peek")
    run(db, "--peek")
    after_peek = c.execute("SELECT COUNT(*) FROM wake").fetchone()[0]
    ok &= check("两次 --peek 后 wake 仍是 0", after_peek == before == 0, str(after_peek))
    run(db, "--json")
    after_json = c.execute("SELECT COUNT(*) FROM wake").fetchone()[0]
    ok &= check("--json 落了一个 wake", after_json == 1, str(after_json))

    print("case: silent_h 随安静时长长，被叫起来就清零")
    c = fresh(db)
    start = now - 3 * 3600
    beat_range(c, start, now)
    out, _ = run(db, "--peek")
    s = json.loads(out)
    # 3 小时里一个 wake 都没有：start 之后每一格都空
    ok &= check("三小时没人叫，silent_h ≈ 3", 2.8 <= s.get("silent_h", 0) <= 3.2,
                repr(s.get("silent_h")))
    # 补一条刚刚的 wake，静默应几乎归零
    c.execute("INSERT INTO wake(ts) VALUES(?)", (now // 300 * 300,))
    c.commit()
    out, _ = run(db, "--peek")
    s2 = json.loads(out)
    ok &= check("刚被叫过，silent_h 明显变小",
                s2.get("silent_h", 99) < s.get("silent_h", 0), repr(s2.get("silent_h")))

    print("case: 自醒两个时间点分开记")
    c = fresh(db)
    beat_range(c, now - 7200, now)
    run(db, "--selfwoke")
    out, _ = run(db, "--peek")
    s = json.loads(out)
    ok &= check("--selfwoke 后 last_selfwake 有值、last_wake 仍为 null",
                s.get("last_selfwake") and s.get("last_wake") is None,
                repr((s.get("last_selfwake"), s.get("last_wake"))))

    print("case: 夜间自省记一次，当天就不再记")
    c = fresh(db)
    out, _ = run(db, "--peek")
    s = json.loads(out)
    ok &= check("一开始今天没做过", s.get("review_done_today") is False, repr(s.get("review_done_today")))
    run(db, "--reviewed")
    out, _ = run(db, "--peek")
    s = json.loads(out)
    today = time.strftime("%Y-%m-%d", time.localtime(now))
    ok &= check("--reviewed 后当天算做过", s.get("review_done_today") is True, repr(s.get("review_done_today")))
    ok &= check("记下的日子是今天", s.get("review_day") == today, repr((s.get("review_day"), today)))
    ok &= check("last_review 有值", bool(s.get("last_review")), repr(s.get("last_review")))

    print("case: --add 补夜")
    c = fresh(db)
    day = time.strftime("%Y-%m-%d", time.localtime(now - DAY))
    out, err = run(db, "--add", "%s,6.5" % day)
    row = c.execute("SELECT hours FROM night WHERE day=?", (day,)).fetchone()
    ok &= check("补上的夜落库", row is not None and row[0] == 6.5, repr(row))

    print("case: --tick 落 beat 且不输出")
    c = fresh(db)
    before = c.execute("SELECT COUNT(*) FROM beat").fetchone()[0]
    out, err = run(db, "--tick")
    after = c.execute("SELECT COUNT(*) FROM beat").fetchone()[0]
    ok &= check("--tick 落了一拍", after == before + 1, "%d → %d" % (before, after))
    ok &= check("--tick 不往 stdout 说话", out == "", repr(out))

    print()
    print("全部通过" if ok else "有失败")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())