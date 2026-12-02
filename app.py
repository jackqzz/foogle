"""Google 账号管理系统 - Flask 后端。

母号/子号两层级结构：一个母号下挂多个子号。
账号格式: email----password----recovery_email----2fa_secret
"""
from flask import Flask, jsonify, request, render_template

import database as db
from totp import generate_totp

app = Flask(__name__)
db.init_db()


# ---------- 页面 ----------

@app.route("/")
def index():
    return render_template("index.html")


# ---------- 查询 ----------

@app.route("/api/accounts")
def api_accounts():
    """获取完整层级树：母号 + 各母号下的子号 + 未归属子号。"""
    data = db.get_tree()
    data["stats"] = db.get_stats()
    return jsonify(data)


@app.route("/api/parents")
def api_parents():
    return jsonify(db.get_parents())


# ---------- 新增 ----------

@app.route("/api/accounts", methods=["POST"])
def api_add_account():
    d = request.get_json(force=True)
    email = (d.get("email") or "").strip()
    if not email:
        return jsonify({"error": "邮箱不能为空"}), 400
    role = d.get("role", "child")
    if role not in ("parent", "child"):
        return jsonify({"error": "role 必须是 parent 或 child"}), 400
    parent_id = d.get("parent_id") if role == "child" else None
    acc_id, err = db.add_account(
        email=email,
        password=d.get("password", ""),
        recovery_email=d.get("recovery_email", ""),
        totp_secret=d.get("totp_secret", ""),
        role=role,
        parent_id=parent_id,
        note=d.get("note", ""),
    )
    if err:
        return jsonify({"error": err}), 409
    return jsonify({"id": acc_id, "ok": True})


# ---------- 批量导入 ----------

@app.route("/api/import", methods=["POST"])
def api_import():
    """批量导入。body: {text, role, parent_id?}
    每行格式: email----password----recovery_email----2fa_secret
    辅助邮箱可省略: email----password----2fa_secret
    返回成功/失败/重复明细。
    """
    d = request.get_json(force=True)
    text = d.get("text", "")
    role = d.get("role", "child")
    parent_id = d.get("parent_id") if role == "child" else None

    # 前置校验：归属母号必须存在，避免逐行失败
    if parent_id is not None and not db.parent_exists(parent_id):
        return jsonify({"error": "目标母号不存在或已被删除，请重新选择"}), 400

    added, duplicated, invalid = [], [], []
    for line in text.splitlines():
        parsed = db.parse_line(line)
        if parsed is None:
            if line.strip():
                invalid.append(line.strip())
            continue
        acc_id, err = db.add_account(role=role, parent_id=parent_id, **parsed)
        if err:
            duplicated.append(parsed["email"])
        else:
            added.append(parsed["email"])

    return jsonify({
        "added": len(added),
        "duplicated": duplicated,
        "invalid": invalid,
    })


# ---------- 编辑 / 删除 ----------

@app.route("/api/accounts/<int:acc_id>", methods=["PUT"])
def api_update_account(acc_id):
    d = request.get_json(force=True)
    ok, err = db.update_account(acc_id, d)
    if not ok:
        return jsonify({"error": err}), 400
    return jsonify({"ok": True})


@app.route("/api/accounts/<int:acc_id>", methods=["DELETE"])
def api_delete_account(acc_id):
    db.delete_account(acc_id)
    return jsonify({"ok": True})


# ---------- 批量操作 ----------

def _parse_ids(d):
    ids = d.get("ids", [])
    if not isinstance(ids, list):
        return []
    return [int(i) for i in ids if isinstance(i, (int, float)) or (isinstance(i, str) and i.isdigit())]


@app.route("/api/batch/delete", methods=["POST"])
def api_batch_delete():
    ids = _parse_ids(request.get_json(force=True))
    deleted = db.batch_delete(ids)
    return jsonify({"deleted": deleted})


@app.route("/api/batch/assign", methods=["POST"])
def api_batch_assign():
    """批量改归属。body: {ids: [...], parent_id: 母号id 或 null(移除归属)}
    仅对子号生效，母号会被跳过。
    """
    d = request.get_json(force=True)
    ids = _parse_ids(d)
    parent_id = d.get("parent_id")
    if parent_id is not None:
        parent_id = int(parent_id)
    updated, skipped, err = db.batch_assign(ids, parent_id)
    if err:
        return jsonify({"error": err}), 400
    return jsonify({"updated": updated, "skipped": skipped})


@app.route("/api/batch/export", methods=["POST"])
def api_batch_export():
    ids = _parse_ids(request.get_json(force=True))
    lines = db.export_by_ids(ids)
    return jsonify({"text": "\n".join(lines), "count": len(lines)})


# ---------- 导出 ----------

@app.route("/api/export")
def api_export():
    """导出为原始文本格式。query: scope=all|parents|children|by_parent, parent_id"""
    scope = request.args.get("scope", "all")
    parent_id = request.args.get("parent_id", type=int)
    lines = db.export_accounts(scope=scope, parent_id=parent_id)
    return jsonify({"text": "\n".join(lines), "count": len(lines)})


# ---------- 2FA 验证码 ----------

@app.route("/api/totp/<int:acc_id>")
def api_totp(acc_id):
    acc = db.get_account(acc_id)
    if not acc:
        return jsonify({"error": "账号不存在"}), 404
    code, remaining = generate_totp(acc["totp_secret"])
    if code is None:
        return jsonify({"error": "该账号没有有效的 2FA 密钥"}), 400
    return jsonify({"code": code, "remaining": remaining})


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=8899, debug=True)
