#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Gmail 查活引擎 —— SMTP RCPT TO 存在性探测
==========================================
原理
----
Gmail 的地址在注册后永不复用，所以「地址可投递」≈「账号存在」。
直连 gmail-smtp-in.l.google.com:25，在 RCPT TO 阶段 Google 就给出判定：

    250 2.1.5 OK                      -> live    地址存在
    550-5.1.1 ... does not exist      -> dead    地址从未注册
    4xx / 421 / 连接失败              -> unknown 限流或网络问题，不判失效

关键：只有 5.1.1 才判 dead。550 的 5.7.1（IP 信誉/垃圾邮件）绝不能当失效，
否则整批结果全错——这也是各家查活站「未知」分类存在的原因。

工程要点
--------
1. 一条 TCP 连接里连续发多个 RCPT（默认 40），比一条连接一个地址快 30 倍以上。
2. 出口 IP 信誉决定准确率。大厂云默认封 25 端口；住宅 IP / 小 VPS / 25 开放的机器才行。
3. 每 IP 有软阈值，超了回 421/450，要退避换 IP，不要硬刚。
4. MAIL FROM 用自己真实拥有 SPF 的域名，否则 Google 在 MAIL FROM 阶段就 550。
"""
from __future__ import annotations

import os
import random
import smtplib
import socket
import time
from dataclasses import dataclass

GMAIL_MX = (
    "gmail-smtp-in.l.google.com",
    "alt1.gmail-smtp-in.l.google.com",
    "alt2.gmail-smtp-in.l.google.com",
    "alt3.gmail-smtp-in.l.google.com",
    "alt4.gmail-smtp-in.l.google.com",
)
HELO_DOMAIN = os.getenv("CHECKER_HELO", "checker.example.com")
MAIL_FROM = os.getenv("CHECKER_FROM", "probe@example.com")
RCPT_PER_CONN = int(os.getenv("CHECKER_RCPT_PER_CONN", "40"))
CONN_TIMEOUT = float(os.getenv("CHECKER_TIMEOUT", "15"))

LIVE, DEAD, UNKNOWN = "live", "dead", "unknown"


@dataclass
class Result:
    username: str
    status: str
    code: int = 0
    reason: str = ""
    error: str = ""


def _classify(code: int, msg: str) -> tuple[str, str]:
    text = msg.lower()
    if code in (250, 251):
        return LIVE, "rcpt_ok"
    if code in (550, 551, 553):
        # 只有 5.1.1 是「地址不存在」，其它 5xx 一律未知
        if "5.1.1" in text or "does not exist" in text or "user unknown" in text:
            return DEAD, "rcpt_5_1_1"
        return UNKNOWN, f"rcpt_{code}_not_existence"
    if code in (450, 451, 452):
        return UNKNOWN, f"rcpt_{code}_greylist"
    if code == 421:
        return UNKNOWN, "rcpt_421_ratelimit"
    return UNKNOWN, f"rcpt_{code}"


class GmailSmtpProbe:
    """一条连接批量 RCPT 的 Gmail 存在性探测器。"""

    def __init__(self, source_ip: str | None = None, rcpt_per_conn: int = RCPT_PER_CONN):
        self.source_ip = source_ip  # 多 IP 机器可绑定不同源地址
        self.rcpt_per_conn = rcpt_per_conn
        self._smtp: smtplib.SMTP | None = None

    # ---------- 连接管理 ----------
    def _connect(self) -> smtplib.SMTP:
        last = None
        for host in random.sample(GMAIL_MX, len(GMAIL_MX)):
            try:
                s = smtplib.SMTP(timeout=CONN_TIMEOUT, local_hostname=HELO_DOMAIN)
                if self.source_ip:
                    src = (self.source_ip, 0)
                    s._host = host  # 仅供 smtplib 内部记录
                    sock = socket.create_connection((host, 25), CONN_TIMEOUT, source_address=src)
                    s.sock, s.file = sock, sock.makefile("rb")
                    s.getreply()  # 220
                else:
                    s.connect(host, 25)
                s.ehlo()
                s.docmd("MAIL", f"FROM:<{MAIL_FROM}>")
                return s
            except Exception as e:  # noqa: BLE001
                last = e
                try:
                    s.close()  # type: ignore[has-type]
                except Exception:  # noqa: BLE001
                    pass
                continue
        raise ConnectionError(f"all MX failed: {last}")

    def _reset_mail(self) -> None:
        assert self._smtp is not None
        self._smtp.docmd("RSET")
        self._smtp.docmd("MAIL", f"FROM:<{MAIL_FROM}>")

    def close(self) -> None:
        if self._smtp:
            try:
                self._smtp.quit()
            except Exception:  # noqa: BLE001
                pass
            self._smtp = None

    # ---------- 判定 ----------
    def check(self, addr: str) -> Result:
        addr = addr.strip().lower()
        for attempt in (1, 2):
            try:
                if self._smtp is None:
                    self._smtp = self._connect()
                code, raw = self._smtp.rcpt(addr)
                msg = raw.decode("utf-8", "replace") if isinstance(raw, bytes) else str(raw)
                status, reason = _classify(code, msg)
                if status == LIVE or status == DEAD:
                    return Result(addr, status, code, reason)
                if code == 421:
                    self.close()  # 被限速，重连换线路
                if attempt == 1 and status == UNKNOWN and code in (421, 450, 451, 452):
                    time.sleep(2 + random.random() * 3)
                    continue
                return Result(addr, status, code, reason)
            except Exception as e:  # noqa: BLE001
                self.close()
                if attempt == 2:
                    return Result(addr, UNKNOWN, 0, "conn_error", repr(e))
        return Result(addr, UNKNOWN, 0, "unreachable")

    def check_many(self, addrs: list[str]):
        """分批复用连接，逐条 yield Result。"""
        for i, addr in enumerate(addrs):
            if i and i % self.rcpt_per_conn == 0:
                # 换一条新连接，避免单连接 RCPT 过多被重点标记
                self.close()
                time.sleep(0.5 + random.random())
            yield self.check(addr)
        self.close()


class DemoProbe:
    """本地联调用：不出网，按地址哈希给稳定结果，方便跑通服务端/前端。"""

    def check_many(self, addrs: list[str]):
        for a in addrs:
            h = sum(a.encode()) % 10
            if h < 5:
                yield Result(a, LIVE, 250, "demo_valid")
            elif h < 8:
                yield Result(a, DEAD, 550, "demo_5_1_1")
            else:
                yield Result(a, UNKNOWN, 421, "rcpt_421_ratelimit")


def make_probe(demo: bool = False):
    return DemoProbe() if demo else GmailSmtpProbe()


if __name__ == "__main__":
    import sys

    targets = sys.argv[1:] or ["john@gmail.com"]
    for r in make_probe().check_many(targets):
        print(f"{r.username:<42} {r.status:<8} {r.code:<4} {r.reason} {r.error}")
