/* Google 账号管理系统 - 前端逻辑 */

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

let state = {
  tree: [],        // [{parent, children}]
  orphaned: [],    // 未归属子号
  stats: {},
  openIds: new Set(),  // 展开的母号 id
  selected: new Set(), // 批量选中的账号 id
  search: "",
};

/* ---------- 工具 ---------- */

function toast(msg) {
  const el = $("#toast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(el._timer);
  el._timer = setTimeout(() => (el.hidden = true), 2200);
}

async function api(path, opts = {}) {
  if (opts.body) {
    opts.headers = { "Content-Type": "application/json" };
    opts.body = JSON.stringify(opts.body);
  }
  const res = await fetch(path, opts);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "请求失败");
  return data;
}

function copyText(text, msg = "已复制") {
  navigator.clipboard.writeText(text).then(() => toast(msg));
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

const COPY_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;

/* ---------- 数据加载与渲染 ---------- */

async function loadAccounts() {
  const data = await api("/api/accounts");
  state.tree = data.tree;
  state.orphaned = data.orphaned;
  state.stats = data.stats;
  // 清理已不存在账号的选中状态
  const valid = new Set();
  state.tree.forEach((g) => {
    valid.add(g.parent.id);
    g.children.forEach((c) => valid.add(c.id));
  });
  state.orphaned.forEach((c) => valid.add(c.id));
  [...state.selected].forEach((id) => {
    if (!valid.has(id)) state.selected.delete(id);
  });
  render();
}

function matchSearch(acc) {
  if (!state.search) return true;
  const q = state.search.toLowerCase();
  return (acc.email || "").toLowerCase().includes(q) ||
         (acc.note || "").toLowerCase().includes(q) ||
         (acc.recovery_email || "").toLowerCase().includes(q);
}

function render() {
  $("#stat-parents").textContent = state.stats.parents || 0;
  $("#stat-children").textContent = state.stats.children || 0;
  $("#stat-total").textContent = state.stats.total || 0;

  const list = $("#account-list");
  list.querySelectorAll(".parent-card").forEach((el) => el.remove());

  let visibleCount = 0;

  for (const group of state.tree) {
    const p = group.parent;
    // 搜索时：母号匹配或子号有匹配才显示
    const matchedChildren = group.children.filter(matchSearch);
    const parentMatch = matchSearch(p);
    if (state.search && !parentMatch && matchedChildren.length === 0) continue;
    visibleCount++;

    const children = state.search ? (parentMatch ? group.children : matchedChildren) : group.children;
    list.appendChild(renderParentCard(p, children, group.children.length));
  }

  // 未归属子号
  const matchedOrphans = state.orphaned.filter(matchSearch);
  if (matchedOrphans.length > 0) {
    visibleCount++;
    list.appendChild(renderOrphanSection(matchedOrphans));
  }

  $("#empty-state").hidden = visibleCount > 0;
  updateBatchBar();
}

function renderParentCard(p, children, totalChildCount) {
  const card = document.createElement("div");
  card.className = "parent-card" + (state.openIds.has(p.id) || state.search ? " open" : "");
  const allChildrenSelected =
    children.length > 0 && children.every((c) => state.selected.has(c.id));

  card.innerHTML = `
    <div class="parent-head" data-toggle="${p.id}">
      <input type="checkbox" class="acc-check" data-select="${p.id}" title="选择该母号" ${state.selected.has(p.id) ? "checked" : ""}>
      <svg class="caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="m9 18 6-6-6-6"/></svg>
      <span class="badge badge-parent">母号</span>
      <span class="acc-email">${esc(p.email)}</span>
      <button class="copy-btn" data-copy="${esc(p.email)}" title="复制邮箱">${COPY_ICON}</button>
      <span class="badge badge-count">${totalChildCount} 子号</span>
      ${p.note ? `<span class="acc-note">${esc(p.note)}</span>` : ""}
      <span class="head-spacer"></span>
      <div class="head-actions">
        <button class="btn btn-sm" data-edit="${p.id}">编辑</button>
        <button class="btn btn-sm btn-danger" data-del="${p.id}" data-email="${esc(p.email)}" data-is-parent="1">删除</button>
      </div>
    </div>
    <div class="children-table">
      <table>
        <thead>
          <tr>
            <th style="width:34px"><input type="checkbox" class="acc-check" data-select-all title="全选本组子号" ${allChildrenSelected ? "checked" : ""}></th>
            <th>子号邮箱</th>
            <th>密码</th>
            <th>辅助邮箱</th>
            <th>2FA 验证码</th>
            <th style="width:90px; text-align:right">操作</th>
          </tr>
        </thead>
        <tbody>
          ${children.length === 0
            ? `<tr><td colspan="6" style="color:#4a5165; text-align:center; padding:18px">暂无子号 — 可通过「批量导入」归入该母号</td></tr>`
            : children.map(renderChildRow).join("")}
        </tbody>
      </table>
    </div>
  `;
  return card;
}

function renderChildRow(c) {
  return `
    <tr class="${state.selected.has(c.id) ? "row-selected" : ""}">
      <td><input type="checkbox" class="acc-check" data-select="${c.id}" ${state.selected.has(c.id) ? "checked" : ""}></td>
      <td>
        <span class="cell-email">${esc(c.email)}</span>
        <button class="copy-btn" data-copy="${esc(c.email)}" title="复制邮箱">${COPY_ICON}</button>
        ${c.note ? `<span class="acc-note" title="备注">[${esc(c.note)}]</span>` : ""}
      </td>
      <td>
        ${c.password
          ? `<span class="cell-mono" title="${esc(c.password)}">${esc(c.password)}</span>
             <button class="copy-btn" data-copy="${esc(c.password)}" title="复制密码">${COPY_ICON}</button>`
          : `<span class="cell-empty">—</span>`}
      </td>
      <td>
        ${c.recovery_email
          ? `<span class="cell-mono">${esc(c.recovery_email)}</span>`
          : `<span class="cell-empty">—</span>`}
      </td>
      <td>
        ${c.totp_secret
          ? `<button class="totp-btn" data-totp="${c.id}">获取验证码</button>`
          : `<span class="totp-none">无 2FA</span>`}
      </td>
      <td>
        <div class="row-actions">
          <button class="btn btn-sm" data-edit="${c.id}">编辑</button>
          <button class="btn btn-sm btn-danger" data-del="${c.id}" data-email="${esc(c.email)}">删除</button>
        </div>
      </td>
    </tr>
  `;
}

function renderOrphanSection(orphans) {
  const card = document.createElement("div");
  card.className = "parent-card open orphan-section";
  const allSelected = orphans.length > 0 && orphans.every((c) => state.selected.has(c.id));
  card.innerHTML = `
    <div class="parent-head">
      <span style="width:16px"></span>
      <span class="badge badge-orphan">未归属</span>
      <span style="color:var(--text-dim); font-size:13px">以下子号尚未归属任何母号</span>
      <span class="badge badge-count">${orphans.length}</span>
    </div>
    <div class="children-table" style="display:block">
      <table>
        <thead>
          <tr>
            <th style="width:34px"><input type="checkbox" class="acc-check" data-select-all title="全选本组子号" ${allSelected ? "checked" : ""}></th>
            <th>子号邮箱</th>
            <th>密码</th>
            <th>辅助邮箱</th>
            <th>2FA 验证码</th>
            <th style="width:90px; text-align:right">操作</th>
          </tr>
        </thead>
        <tbody>${orphans.map(renderChildRow).join("")}</tbody>
      </table>
    </div>
  `;
  return card;
}

/* ---------- 事件委托：列表区 ---------- */

$("#account-list").addEventListener("click", async (e) => {
  // 勾选框点击不触发卡片展开/收起
  if (e.target.closest("input.acc-check")) return;

  const copyBtn = e.target.closest("[data-copy]");
  if (copyBtn) {
    e.stopPropagation();
    copyText(copyBtn.dataset.copy);
    return;
  }

  const editBtn = e.target.closest("[data-edit]");
  if (editBtn) {
    e.stopPropagation();
    openEditModal(Number(editBtn.dataset.edit));
    return;
  }

  const delBtn = e.target.closest("[data-del]");
  if (delBtn) {
    e.stopPropagation();
    const isParent = delBtn.dataset.isParent === "1";
    const hint = isParent
      ? `确定删除母号 ${delBtn.dataset.email} 吗？\n其下子号不会被删除，但会变成「未归属」状态。`
      : `确定删除子号 ${delBtn.dataset.email} 吗？`;
    if (confirm(hint)) {
      await api(`/api/accounts/${delBtn.dataset.del}`, { method: "DELETE" });
      toast("已删除");
      loadAccounts();
    }
    return;
  }

  const totpBtn = e.target.closest("[data-totp]");
  if (totpBtn) {
    e.stopPropagation();
    handleTotp(totpBtn);
    return;
  }

  const toggle = e.target.closest("[data-toggle]");
  if (toggle) {
    const id = Number(toggle.dataset.toggle);
    const card = toggle.closest(".parent-card");
    if (state.openIds.has(id)) {
      state.openIds.delete(id);
      card.classList.remove("open");
    } else {
      state.openIds.add(id);
      card.classList.add("open");
    }
  }
});

/* ---------- 批量选择 ---------- */

function updateBatchBar() {
  const n = state.selected.size;
  $("#batch-count").textContent = n;
  $("#batch-bar").hidden = n === 0;
}

// 勾选框变化（事件委托在列表容器上）
$("#account-list").addEventListener("change", (e) => {
  const cb = e.target.closest("input.acc-check");
  if (!cb) return;

  if (cb.hasAttribute("data-select-all")) {
    // 全选/取消本表所有子号
    const table = cb.closest("table");
    table.querySelectorAll("tbody input[data-select]").forEach((box) => {
      box.checked = cb.checked;
      const id = Number(box.dataset.select);
      if (cb.checked) state.selected.add(id);
      else state.selected.delete(id);
      const tr = box.closest("tr");
      if (tr) tr.classList.toggle("row-selected", cb.checked);
    });
  } else if (cb.dataset.select) {
    const id = Number(cb.dataset.select);
    if (cb.checked) state.selected.add(id);
    else state.selected.delete(id);
    const tr = cb.closest("tr");
    if (tr && tr.tagName === "TR" && tr.parentElement.tagName === "TBODY") {
      tr.classList.toggle("row-selected", cb.checked);
    }
    // 同步本表全选框状态
    const table = cb.closest("table");
    if (table) {
      const allBox = table.querySelector("[data-select-all]");
      const boxes = table.querySelectorAll("tbody input[data-select]");
      if (allBox && boxes.length) {
        allBox.checked = [...boxes].every((b) => b.checked);
      }
    }
  }
  updateBatchBar();
});

function selectedIds() {
  return [...state.selected];
}

function isChildAccount(id) {
  for (const g of state.tree) {
    if (g.children.some((c) => c.id === id)) return true;
  }
  return state.orphaned.some((c) => c.id === id);
}

// 全选（当前界面可见的账号）
$("#batch-select-all").addEventListener("click", () => {
  const boxes = document.querySelectorAll("#account-list input[data-select]");
  const allChecked = boxes.length > 0 && [...boxes].every((b) =>
    state.selected.has(Number(b.dataset.select))
  );
  boxes.forEach((b) => {
    const id = Number(b.dataset.select);
    if (allChecked) state.selected.delete(id);
    else state.selected.add(id);
  });
  render();
});

// 清空选择
$("#batch-clear").addEventListener("click", () => {
  state.selected.clear();
  render();
});

// 批量改归属
$("#batch-assign-btn").addEventListener("click", async () => {
  const childCount = selectedIds().filter(isChildAccount).length;
  if (childCount === 0) {
    toast("选中项里没有子号，改归属只对子号生效");
    return;
  }
  $("#a-count").textContent = childCount;
  await refreshParentOptions($("#a-parent"));
  openModal("#modal-assign");
});

$("#btn-do-assign").addEventListener("click", async () => {
  const parentVal = $("#a-parent").value;
  try {
    const result = await api("/api/batch/assign", {
      method: "POST",
      body: {
        ids: selectedIds(),
        parent_id: parentVal ? Number(parentVal) : null,
      },
    });
    let msg = `已更新 ${result.updated} 个子号的归属`;
    if (result.skipped > 0) msg += `，跳过 ${result.skipped} 个（母号不生效）`;
    toast(msg);
    $("#modal-assign").hidden = true;
    state.selected.clear();
    loadAccounts();
  } catch (err) {
    toast(err.message);
  }
});

// 批量导出选中（直接复制到剪贴板）
$("#batch-export-btn").addEventListener("click", async () => {
  try {
    const data = await api("/api/batch/export", {
      method: "POST",
      body: { ids: selectedIds() },
    });
    if (!data.text) {
      toast("选中项无可导出内容");
      return;
    }
    copyText(data.text, `已复制 ${data.count} 个账号到剪贴板`);
  } catch (err) {
    toast(err.message);
  }
});

// 批量删除
$("#batch-delete-btn").addEventListener("click", async () => {
  const ids = selectedIds();
  const parentCount = ids.filter((id) => !isChildAccount(id)).length;
  let hint = `确定删除选中的 ${ids.length} 个账号吗？`;
  if (parentCount > 0) {
    hint += `\n其中包含 ${parentCount} 个母号 — 删除后其名下子号将变为「未归属」（不会被删除）。`;
  }
  if (!confirm(hint)) return;
  try {
    const result = await api("/api/batch/delete", {
      method: "POST",
      body: { ids },
    });
    toast(`已删除 ${result.deleted} 个账号`);
    state.selected.clear();
    loadAccounts();
  } catch (err) {
    toast(err.message);
  }
});

/* ---------- 2FA ---------- */

async function handleTotp(btn) {
  const id = btn.dataset.totp;
  try {
    const data = await api(`/api/totp/${id}`);
    btn.textContent = data.code;
    btn.classList.add("copied");
    copyText(data.code, `验证码 ${data.code} 已复制`);
    // 倒计时结束后恢复按钮
    setTimeout(() => {
      btn.textContent = "获取验证码";
      btn.classList.remove("copied");
    }, Math.min(data.remaining, 30) * 1000);
  } catch (err) {
    toast(err.message);
  }
}

/* ---------- 搜索 / 展开全部 ---------- */

$("#search").addEventListener("input", (e) => {
  state.search = e.target.value.trim();
  render();
});

$("#expand-all").addEventListener("change", (e) => {
  if (e.target.checked) {
    state.tree.forEach((g) => state.openIds.add(g.parent.id));
  } else {
    state.openIds.clear();
  }
  render();
});

/* ---------- 弹窗通用 ---------- */

function openModal(id) { $(id).hidden = false; }
function closeModal(el) { el.closest(".modal-mask").hidden = true; }

document.addEventListener("click", (e) => {
  const closer = e.target.closest("[data-close]");
  if (closer) closeModal(closer);
  if (e.target.classList.contains("modal-mask")) e.target.hidden = true;
});

/* ---------- 新增 / 编辑账号 ---------- */

async function refreshParentOptions(selectEl) {
  const parents = await api("/api/parents");
  const first = selectEl.querySelector("option");
  selectEl.innerHTML = "";
  if (first) selectEl.appendChild(first);
  for (const p of parents) {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = `${p.email}（${p.child_count} 子号）`;
    selectEl.appendChild(opt);
  }
}

function currentFormRole() {
  return document.querySelector('input[name="f-role"]:checked').value;
}

$$('input[name="f-role"]').forEach((r) =>
  r.addEventListener("change", () => {
    $("#f-parent-row").style.display = currentFormRole() === "child" ? "" : "none";
  })
);

async function openAddModal() {
  $("#modal-account-title").textContent = "新增账号";
  $("#f-id").value = "";
  $("#f-email").value = "";
  $("#f-password").value = "";
  $("#f-recovery").value = "";
  $("#f-totp").value = "";
  $("#f-note").value = "";
  document.querySelector('input[name="f-role"][value="child"]').checked = true;
  $("#f-parent-row").style.display = "";
  await refreshParentOptions($("#f-parent"));
  openModal("#modal-account");
}

function findAccount(id) {
  for (const g of state.tree) {
    if (g.parent.id === id) return g.parent;
    const c = g.children.find((x) => x.id === id);
    if (c) return c;
  }
  return state.orphaned.find((x) => x.id === id);
}

async function openEditModal(id) {
  const acc = findAccount(id);
  if (!acc) return;
  $("#modal-account-title").textContent = "编辑账号";
  $("#f-id").value = acc.id;
  $("#f-email").value = acc.email || "";
  $("#f-password").value = acc.password || "";
  $("#f-recovery").value = acc.recovery_email || "";
  $("#f-totp").value = acc.totp_secret || "";
  $("#f-note").value = acc.note || "";
  document.querySelector(`input[name="f-role"][value="${acc.role}"]`).checked = true;
  $("#f-parent-row").style.display = acc.role === "child" ? "" : "none";
  await refreshParentOptions($("#f-parent"));
  if (acc.role === "child" && acc.parent_id) $("#f-parent").value = acc.parent_id;
  openModal("#modal-account");
}

$("#btn-add").addEventListener("click", openAddModal);

$("#btn-save-account").addEventListener("click", async () => {
  const id = $("#f-id").value;
  const role = currentFormRole();
  const payload = {
    email: $("#f-email").value.trim(),
    password: $("#f-password").value.trim(),
    recovery_email: $("#f-recovery").value.trim(),
    totp_secret: $("#f-totp").value.trim(),
    note: $("#f-note").value.trim(),
    role,
    parent_id: role === "child" && $("#f-parent").value ? Number($("#f-parent").value) : null,
  };
  if (!payload.email) {
    toast("邮箱不能为空");
    return;
  }
  try {
    if (id) {
      await api(`/api/accounts/${id}`, { method: "PUT", body: payload });
      toast("已保存");
    } else {
      await api("/api/accounts", { method: "POST", body: payload });
      toast("已添加");
    }
    $("#modal-account").hidden = true;
    loadAccounts();
  } catch (err) {
    toast(err.message);
  }
});

/* ---------- 批量导入 ---------- */

$$('input[name="i-role"]').forEach((r) =>
  r.addEventListener("change", () => {
    const role = document.querySelector('input[name="i-role"]:checked').value;
    $("#i-parent-row").style.display = role === "child" ? "" : "none";
  })
);

$("#btn-import").addEventListener("click", async () => {
  $("#import-result").hidden = true;
  await refreshParentOptions($("#i-parent"));
  openModal("#modal-import");
});

$("#btn-do-import").addEventListener("click", async () => {
  const text = $("#i-text").value;
  if (!text.trim()) {
    toast("请粘贴账号数据");
    return;
  }
  const role = document.querySelector('input[name="i-role"]:checked').value;
  try {
    const result = await api("/api/import", {
      method: "POST",
      body: {
        text,
        role,
        parent_id: role === "child" && $("#i-parent").value ? Number($("#i-parent").value) : null,
      },
    });
    const box = $("#import-result");
    let html = `成功导入 <b>${result.added}</b> 个账号`;
    if (result.duplicated.length) {
      html += `<br><span class="warn">跳过重复 ${result.duplicated.length} 个：${esc(result.duplicated.slice(0, 5).join(", "))}${result.duplicated.length > 5 ? " …" : ""}</span>`;
    }
    if (result.invalid.length) {
      html += `<br><span class="err">无效行 ${result.invalid.length} 个：${esc(result.invalid.slice(0, 3).join(" / "))}${result.invalid.length > 3 ? " …" : ""}</span>`;
    }
    box.innerHTML = html;
    box.hidden = false;
    loadAccounts();
  } catch (err) {
    toast(err.message);
  }
});

/* ---------- 导出 ---------- */

async function loadExport() {
  const scope = $("#e-scope").value;
  const parentId = $("#e-parent").value;
  $("#e-parent-row").hidden = scope !== "by_parent";
  try {
    const data = await api(`/api/export?scope=${scope}${scope === "by_parent" && parentId ? `&parent_id=${parentId}` : ""}`);
    $("#e-text").value = data.text;
    $("#e-count").textContent = `共 ${data.count} 个账号`;
  } catch (err) {
    toast(err.message);
  }
}

$("#btn-export").addEventListener("click", async () => {
  await refreshParentOptions($("#e-parent"));
  // e-parent 没有默认首项，补一个
  openModal("#modal-export");
  loadExport();
});

$("#e-scope").addEventListener("change", loadExport);
$("#e-parent").addEventListener("change", loadExport);

$("#btn-copy-export").addEventListener("click", () => {
  const text = $("#e-text").value;
  if (!text) {
    toast("没有可复制的导出内容");
    return;
  }
  copyText(text, "导出内容已复制到剪贴板");
});

/* ---------- 启动 ---------- */

loadAccounts();
