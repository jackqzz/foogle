"""纯 Python TOTP 实现（RFC 6238），用于根据 2fa 密钥生成 6 位动态验证码。"""
import base64
import hashlib
import hmac
import struct
import time


def generate_totp(secret, time_step=30, digits=6):
    """根据 base32 密钥生成当前 TOTP 验证码。返回 (code, 剩余秒数) 或 (None, 0)。"""
    if not secret:
        return None, 0
    try:
        # base32 密钥需要补齐 padding，且统一大写、去空格
        key = secret.strip().replace(" ", "").upper()
        key += "=" * ((8 - len(key) % 8) % 8)
        key_bytes = base64.b32decode(key)
    except Exception:
        return None, 0

    counter = int(time.time()) // time_step
    msg = struct.pack(">Q", counter)
    digest = hmac.new(key_bytes, msg, hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    code_int = struct.unpack(">I", digest[offset:offset + 4])[0] & 0x7FFFFFFF
    code = str(code_int % (10 ** digits)).zfill(digits)
    remaining = time_step - (int(time.time()) % time_step)
    return code, remaining
