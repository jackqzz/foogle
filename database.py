"""SQLite 数据层：账号表结构 + CRUD + 导入解析。

账号录入格式: email----password----recovery_email----2fa_secret
其中 'null' 或空字符串表示该字段为空。
"""
import sqlite3
import os

DB_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "accounts.db")

FORMAT_SEPARATOR = "----"


def get_conn():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def init_db():
    conn = get_conn()
    conn.execute("""
        CREATE TABLE IF NOT EXISTS accounts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            email TEXT UNIQUE NOT NULL,
            password TEXT DEFAULT '',
            recovery_email TEXT DEFAULT '',
            totp_secret TEXT DEFAULT '',
            role TEXT NOT NULL DEFAULT 'child' CHECK(role IN ('parent', 'child')),
            parent_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
            note TEXT DEFAULT '',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    """)
    conn.execute("CREATE INDEX IF NOT EXISTS idx_accounts_parent ON accounts(parent_id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_accounts_role ON accounts(role)")
    conn.commit()
    conn.close()


def _clean(value):
    """导入时把 'null'/空白 归一化为空字符串。"""
    if value is None:
        return ""
    value = value.strip()
    return "" if value.lower() == "null" else value


def parse_line(line):
    """解析一行账号，返回 dict 或 None（无效行）。

    支持格式：
      email----password----recovery----2fa   标准四段
      email----password----2fa               省略辅助邮箱（第三段为 2fa）
      email----password                      仅邮箱密码
    特例：三段格式中若第三段含 '@' 则识别为辅助邮箱（2fa 密钥为 base32，不可能含 @）。
    """
    line = line.strip()
    if not line:
        return None
    parts = line.split(FORMAT_SEPARATOR)
    # 至少 email + password 两段
    if len(parts) < 2 or not parts[0].strip():
        return None

    recovery_email = ""
    totp_secret = ""
    if len(parts) >= 4:
        recovery_email = _clean(parts[2])
        totp_secret = _clean(parts[3])
    elif len(parts) == 3:
        third = _clean(parts[2])
        if third and "@" in third:
            recovery_email = third
        else:
            totp_secret = third

    return {
        "email": parts[0].strip(),
        "password": _clean(parts[1]),
        "recovery_email": recovery_email,
        "totp_secret": totp_secret,
    }


def format_line(account):
    """把账号导回 'email----password----recovery----2fa' 格式，空字段输出 null。"""
    def f(v):
        return v if v else "null"
    return FORMAT_SEPARATOR.join([
        account["email"],
        f(account["password"]),
        f(account["recovery_email"]),
        f(account["totp_secret"]),
    ])


def row_to_dict(row):
    return dict(row) if row is not None else None


# ---------- CRUD ----------

def add_account(email, password="", recovery_email="", totp_secret="",
                role="child", parent_id=None, note=""):
    conn = get_conn()
    try:
        if role == "parent":
            parent_id = None  # 母号不允许再有上级
        cur = conn.execute(
            """INSERT INTO accounts (email, password, recovery_email, totp_secret, role, parent_id, note)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (email, password, recovery_email, totp_secret, role, parent_id, note),
        )
        conn.commit()
        return cur.lastrowid, None
    except sqlite3.IntegrityError as e:
        if "FOREIGN KEY" in str(e):
            return None, "目标母号不存在"
        return None, "邮箱已存在"
    finally:
        conn.close()


def update_account(acc_id, fields):
    allowed = {"email", "password", "recovery_email", "totp_secret", "note", "parent_id", "role"}
    updates = {k: v for k, v in fields.items() if k in allowed}
    if not updates:
        return False, "没有可更新的字段"
    if updates.get("role") == "parent":
        updates["parent_id"] = None
    conn = get_conn()
    try:
        sets = ", ".join(f"{k} = ?" for k in updates)
        conn.execute(f"UPDATE accounts SET {sets} WHERE id = ?", (*updates.values(), acc_id))
        conn.commit()
        return True, None
    except sqlite3.IntegrityError as e:
        if "FOREIGN KEY" in str(e):
            return False, "目标母号不存在"
        return False, "邮箱已存在"
    finally:
        conn.close()


def delete_account(acc_id):
    conn = get_conn()
    # 删除母号时，其子号 parent_id 因外键 ON DELETE SET NULL 自动置空（变为未归属）
    conn.execute("DELETE FROM accounts WHERE id = ?", (acc_id,))
    conn.commit()
    conn.close()


def get_account(acc_id):
    conn = get_conn()
    row = conn.execute("SELECT * FROM accounts WHERE id = ?", (acc_id,)).fetchone()
    conn.close()
    return row_to_dict(row)


def get_tree():
    """返回 [{'parent': {...}, 'children': [...]}, ...] + 未归属子号列表。"""
    conn = get_conn()
    rows = [dict(r) for r in conn.execute("SELECT * FROM accounts ORDER BY id").fetchall()]
    conn.close()

    parents = [r for r in rows if r["role"] == "parent"]
    children = [r for r in rows if r["role"] == "child"]
    child_count = {}
    for c in children:
        if c["parent_id"]:
            child_count[c["parent_id"]] = child_count.get(c["parent_id"], 0) + 1

    tree = []
    for p in parents:
        p["child_count"] = child_count.get(p["id"], 0)
        tree.append({
            "parent": p,
            "children": sorted(
                [c for c in children if c["parent_id"] == p["id"]],
                key=lambda x: x["id"],
            ),
        })

    orphaned = sorted(
        [c for c in children if not c["parent_id"] or c["parent_id"] not in {p["id"] for p in parents}],
        key=lambda x: x["id"],
    )
    return {"tree": tree, "orphaned": orphaned}


def parent_exists(parent_id):
    conn = get_conn()
    row = conn.execute(
        "SELECT 1 FROM accounts WHERE id = ? AND role = 'parent'", (parent_id,)
    ).fetchone()
    conn.close()
    return row is not None


def get_parents():
    conn = get_conn()
    rows = conn.execute(
        """SELECT p.*, COUNT(c.id) AS child_count FROM accounts p
           LEFT JOIN accounts c ON c.parent_id = p.id
           WHERE p.role = 'parent' GROUP BY p.id ORDER BY p.id"""
    ).fetchall()
    conn.close()
    return [dict(r) for r in rows]


def get_stats():
    conn = get_conn()
    row = conn.execute(
        """SELECT
             COALESCE(SUM(CASE WHEN role = 'parent' THEN 1 ELSE 0 END), 0) AS parents,
             COALESCE(SUM(CASE WHEN role = 'child' THEN 1 ELSE 0 END), 0) AS children,
             COUNT(*) AS total
           FROM accounts"""
    ).fetchone()
    conn.close()
    return dict(row)


def batch_delete(ids):
    """批量删除，返回删除条数。母号被删时其子号自动变未归属。"""
    if not ids:
        return 0
    conn = get_conn()
    placeholders = ",".join("?" * len(ids))
    cur = conn.execute(f"DELETE FROM accounts WHERE id IN ({placeholders})", ids)
    conn.commit()
    conn.close()
    return cur.rowcount


def batch_assign(ids, parent_id):
    """批量修改子号归属。仅对 role='child' 的账号生效。
    parent_id 为 None 表示移除归属。返回 (更新数, 跳过数, 错误)。"""
    if not ids:
        return 0, 0, None
    conn = get_conn()
    if parent_id is not None:
        row = conn.execute(
            "SELECT role FROM accounts WHERE id = ?", (parent_id,)
        ).fetchone()
        if not row or row["role"] != "parent":
            conn.close()
            return 0, len(ids), "目标母号不存在"
    placeholders = ",".join("?" * len(ids))
    cur = conn.execute(
        f"UPDATE accounts SET parent_id = ? WHERE role = 'child' AND id IN ({placeholders})",
        [parent_id, *ids],
    )
    conn.commit()
    updated = cur.rowcount
    conn.close()
    return updated, len(ids) - updated, None


def export_by_ids(ids):
    """按 id 列表导出账号为格式化文本行。"""
    if not ids:
        return []
    conn = get_conn()
    placeholders = ",".join("?" * len(ids))
    rows = conn.execute(
        f"SELECT * FROM accounts WHERE id IN ({placeholders}) ORDER BY id", ids
    ).fetchall()
    conn.close()
    return [format_line(dict(r)) for r in rows]


def export_accounts(scope="all", parent_id=None):
    """按范围导出账号为格式化文本行列表。scope: all / parents / children / parent_id"""
    conn = get_conn()
    if scope == "parents":
        rows = conn.execute("SELECT * FROM accounts WHERE role = 'parent' ORDER BY id").fetchall()
    elif scope == "children":
        rows = conn.execute("SELECT * FROM accounts WHERE role = 'child' ORDER BY id").fetchall()
    elif scope == "by_parent" and parent_id:
        rows = conn.execute(
            "SELECT * FROM accounts WHERE parent_id = ? ORDER BY id", (parent_id,)
        ).fetchall()
    else:
        rows = conn.execute("SELECT * FROM accounts ORDER BY id").fetchall()
    conn.close()
    return [format_line(dict(r)) for r in rows]
