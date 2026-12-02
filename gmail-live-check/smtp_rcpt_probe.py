#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Gmail 存活检测 - SMTP RCPT TO 探针
原理：直接投递到 gmail-smtp-in.l.google.com:25，在 RCPT TO 阶段 Google 会返回
      250  -> 该地址存在（可投递）
      550-5.1.1 -> 该地址不存在 (The email account that you tried to reach does not exist)
用法： python smtp_rcpt_probe.py john@gmail.com a@gmail.com
"""
import smtplib
import socket
import sys

MX = "gmail-smtp-in.l.google.com"


def check(addr, sender="noreply@example.com", timeout=15):
    """返回 (status, code, message)"""
    try:
        sock = socket.create_connection((MX, 25), timeout=timeout)
    except OSError as e:
        return "connect_error", 0, str(e)
    try:
        s = smtplib.SMTP()
        s.sock = sock
        s.file = sock.makefile("rb")
        code, msg = s.getreply()                      # 220 mx.google.com ESMTP
        s.ehlo_or_helo_if_needed()
        s.docmd("MAIL FROM:<%s>" % sender)            # 250 2.1.0 OK
        code, msg = s.docmd("RCPT TO:<%s>" % addr)    # <-- 判定点
        try:
            s.docmd("RSET")
            s.quit()
        except Exception:
            pass
        msg = msg.decode("utf-8", "replace") if isinstance(msg, bytes) else str(msg)
        if code == 250:
            return "live", code, msg
        if code in (550, 551, 553):
            return "dead", code, msg
        return "unknown", code, msg
    finally:
        try:
            sock.close()
        except Exception:
            pass


if __name__ == "__main__":
    for a in sys.argv[1:]:
        st, code, msg = check(a)
        print(f"{a:<42} {st:<14} {code}  {msg}")
