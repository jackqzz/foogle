#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Gmail 查活聚合层 —— 复刻 2fa.fun/fbtools-check-api.php 的对外协议
=================================================================
实测对端协议（2026-12-01）：

  POST /fbtools-check-api.php
  Content-Type: application/json
  Body: {"platform":"Gmail","usernames":["a@gmail.com",...],"fresh":false}
  响应 Content-Type: application/x-ndjson，chunked 流式吐行：

  {"type":"start","success":true,"platform":"Gmail","total":2}
  {"type":"result","index":1,"username":"...","live":true|false|null,
   "from_cache":false,"pending":false,"retry_after":0,
   "reason":"fbt_valid|fbt_invalid|...","http_code":0,"errno":0,"error":""}
  {"type":"end","success":true,"total":2,"upstream_complete":true,"pending":0,"retry_after":0}

本文件把同一套语义做成本地服务：分批 100、sqlite 缓存、按 IP 配额、
限流回 429 + Retry-After、pending 让前端退避重试。

运行：
  python server.py                # 本地 demo 模式（不出网，2026 内网自测）
  CHECKER_DEMO=0 python server.py # 真实 SMTP 探测（需要 25 端口出口开放）
  → http://127.0.0.1:8800/
"""
from __future__ import annotations

import json
import os
import queue
import re
import sqlite3
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from engine import LIVE, DEAD, UNKNOWN, make_probe

DEMO = os.getenv("CHECKER_DEMO", "1") == "1"
PORT = int(os.getenv("CHECKER_PORT", "8800"))
MAX_ROWS = 100           # 单请求最多 100 个（线上："每批须包含 1 至 100 个有效标识"）
TOTAL_ROWS = 5000        # 前端一次最多 5000 行，自己切成 50 个请求
BATCH = 100              # 每批 100 条（和原站前端一致）
CACHE_TTL = 86400 * 7    # 存活结果缓存 7 天，原站也有 from_cache 字段
QUOTA_PER_DAY = 20000    # 每 IP 每日条数，超了回 429
WORKERS = int(os.getenv("CHECKER_WORKERS", "8"))

PLATFORMS = ('Gmail', 'Instagram', 'X')   # 实测白名单，大小写敏感，Twitter/Facebook 会返不支持的检测平台
GMAIL_RE = re.compile(r"^[a-z0-9.+_-]{1,64}@gmail\.com$")  # 大小写敏感，实测大写直接拒

_tls = threading.local()


def _probe():
    """每线程一个持久探测器（复用 SMTP 连接，避免串线）。"""
    p = getattr(_tls, "probe", None)
    if p is None:
        p = _tls.probe = make_probe(DEMO)
    return p


# ---------------- 缓存 & 配额 ----------------
DB = os.path.join(os.path.dirname(os.path.abspath(__file__)), "cache.sqlite3")


def db():
    conn = sqlite3.connect(DB, check_same_thread=False)
    conn.execute(
        "CREATE TABLE IF NOT EXISTS chk (email TEXT PRIMARY KEY, live INTEGER, reason TEXT, ts INTEGER)"
    )
    conn.execute(
        "CREATE TABLE IF NOT EXISTS quota (ip TEXT, day TEXT, n INTEGER, PRIMARY KEY (ip, day))"
    )
    return conn


def cache_get(conn, emails):
    out = {}
    for e in emails:
        row = conn.execute("SELECT live, reason, ts FROM chk WHERE email=?", (e,)).fetchone()
        if row and int(time.time()) - row[2] < CACHE_TTL:
            out[e] = (row[0], row[1])
    return out


def cache_put(conn, email, live, reason):
    conn.execute(
        "INSERT OR REPLACE INTO chk (email, live, reason, ts) VALUES (?,?,?,?)",
        (email, -1 if live is None else int(live), reason, int(time.time())),
    )


def quota_take(conn, ip, n):
    day = time.strftime("%Y-%m-%d")
    row = conn.execute("SELECT n FROM quota WHERE ip=? AND day=?", (ip, day)).fetchone()
    used = row[0] if row else 0
    if used + n > QUOTA_PER_DAY:
        return False
    conn.execute("INSERT OR REPLACE INTO quota (ip, day, n) VALUES (?,?,?)", (ip, day, used + n))
    conn.commit()
    return True


def normalize(line: str) -> str | None:
    """和原站 identifier() 同逻辑：取第一段，按 | ｜ : ： 空格 和连续 - 切；
    user@gmail.com:password 这种卡密整行也能正确取出地址。"""
    text = line.lstrip("\ufeff").strip()
    if not text or "://" in text:
        return None
    first = re.split(r"[|｜:：\s]|-{2,}", text, maxsplit=1)[0]  # 不转小写：线上服务端大小写敏感
    return first if GMAIL_RE.match(first) else None


# ---------------- HTTP ----------------
class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    conn = db()

    def log_message(self, *a):  # 静音
        pass

    def _json(self, code, obj, extra=None):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    # ---- 静态页 ----
    def do_GET(self):
        path = self.path.split("?")[0]
        here = os.path.dirname(os.path.abspath(__file__))
        if path == "/api/check":
            self._json(200, {"success": True, "mode": "demo" if DEMO else "smtp",
                             "platforms": ["Gmail"], "max_rows": MAX_ROWS, "batch": BATCH,
                             "cache_ttl": CACHE_TTL, "quota_per_day": QUOTA_PER_DAY})
            return
        if path in ("/", "/index.html", "/check-gmail-live.html"):
            f = os.path.join(here, "index.html")
        else:
            f = os.path.join(here, path.lstrip("/"))
        if not os.path.isfile(f):
            self._json(404, {"success": False, "error": "not found"})
            return
        data = open(f, "rb").read()
        ctype = "text/html; charset=utf-8" if f.endswith(".html") else "application/octet-stream"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    # ---- 查活接口 ----
    # 错误响应形状照抄线上：{"type":"error","success":false,"message":"中文文案"}
    def _err(self, message, http=200):
        self._json(http, {"type": "error", "success": False, "message": message})

    def do_POST(self):
        if self.path.split("?")[0] not in ("/api/check", "/fbtools-check-api.php"):
            self._json(404, {"success": False})
            return
        ctype = (self.headers.get("Content-Type") or "").lower()
        if "json" not in ctype:
            self._err("请使用 JSON 请求")
            return
        try:
            n = int(self.headers.get("Content-Length", "0"))
            payload = json.loads(self.rfile.read(n) or b"{}")
        except Exception:
            self._err("请使用 JSON 请求")
            return

        platform = payload.get("platform")
        if platform not in PLATFORMS:
            self._err("不支持的检测平台")
            return
        if platform != "Gmail":
            # Instagram / X 走的是完全不同的后端（graphql / syndication），本复刻未接入
            self._err("该平台检测后端未接入")
            return

        fresh = bool(payload.get("fresh"))
        raw = payload.get("usernames") or []
        if not isinstance(raw, list) or not raw or len(raw) > MAX_ROWS:
            self._err("每批须包含 1 至 100 个有效标识")
            return

        names, seen = [], set()
        for item in raw:
            e = normalize(str(item))
            if e and e not in seen:
                seen.add(e)
                names.append(e)
        if not names:
            self._err("请在页面输入有效用户名或 Gmail 地址")
            return

        ip = self.headers.get("CF-Connecting-IP") or self.client_address[0]
        if not quota_take(self.conn, ip, len(names)):
            self._json(429, {"type": "error", "success": False, "message": "额度已用尽，请稍后再试"}, {"Retry-After": "60"})
            return

        # ---- 流式 NDJSON ----
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()

        def emit(obj):
            line = (json.dumps(obj, ensure_ascii=False) + "\n").encode()
            self.wfile.write(b"%x\r\n%s\r\n" % (len(line), line))
            self.wfile.flush()

        emit({"type": "start", "success": True, "platform": platform, "total": len(names)})

        cached = {} if fresh else cache_get(self.conn, names)
        todo = [e for e in names if e not in cached]
        idx = {e: i + 1 for i, e in enumerate(names)}

        # 先吐缓存
        for e, (live, reason) in cached.items():
            emit(
                {
                    "type": "result",
                    "index": idx[e],
                    "platform": platform,
                    "username": e,
                    "success": True,
                    "live": None if live == -1 else bool(live),
                    "from_cache": True,
                    "pending": False,
                    "retry_after": 0,
                    "reason": reason,
                    "http_code": 0,
                    "errno": 0,
                    "error": "",
                }
            )

        # 再按 100 一批并发跑。
        # 工作线程只往队列塞结果，主线程独占 socket 写流 —— 多线程同时写 chunk 会把
        # NDJSON 分帧写坏，前端 JSON.parse 静默丢行，表现就是「进度卡住」。
        q: "queue.Queue" = queue.Queue()

        def run_batch(batch):
            probe = _probe()
            try:
                for r in probe.check_many(batch):
                    if r.status in (LIVE, DEAD):
                        cache_put(self.conn, r.username, r.status == LIVE, r.reason)
                        self.conn.commit()
                    q.put(r)
            finally:
                q.put(None)

        threads = []
        for i in range(0, len(todo), BATCH):
            chunk = todo[i : i + BATCH]
            t = threading.Thread(target=run_batch, args=(chunk,), daemon=True)
            t.start()
            threads.append(t)

        pending_cnt = 0
        remaining = len(threads)
        while remaining:
            r = q.get()
            if r is None:
                remaining -= 1
                continue
            is_pending = r.status == UNKNOWN and r.reason == "rcpt_421_ratelimit"
            pending_cnt += 1 if is_pending else 0
            emit(
                {
                    "type": "result",
                    "index": idx[r.username],
                    "platform": platform,
                    "username": r.username,
                    "success": True,
                    "live": True if r.status == LIVE else (False if r.status == DEAD else None),
                    "from_cache": False,
                    "pending": is_pending,
                    "retry_after": 30 if is_pending else 0,
                    "reason": r.reason,
                    "http_code": r.code,
                    "errno": 0,
                    "error": r.error,
                }
            )
        for t in threads:
            t.join()

        emit({"type": "end", "success": True, "platform": platform, "total": len(names),
              "upstream_complete": True, "pending": pending_cnt,
              "retry_after": 30 if pending_cnt else 0})
        self.wfile.write(b"0\r\n\r\n")
        self.wfile.flush()


if __name__ == "__main__":
    print(f"[checker] demo={DEMO} workers={WORKERS} http://127.0.0.1:{PORT}/")
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()




