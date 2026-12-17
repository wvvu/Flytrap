// 成员与邮箱分配管理（列表 -> 二级详情 Tab + 弹窗新建）。
import { AUDIT_ACTION_NAMES } from "./constants.js";
import { state } from "./state.js";
import { adminScopeSelect } from "./dom.js";
import { request } from "./net.js";
import { askConfirm, copyText, explain, toast } from "./ui.js";
import { formatFullTime, formatShortTime, generateRandomPassword } from "./util.js";

const LEGACY_AUDIT_ACTIONS = new Set(["user_alloc_add", "user_alloc_update", "user_alloc_remove"]);

function clearCreateUserFeedback() {
  state.lastCreatedCredentials = "";
  const credBox = document.querySelector("#uc-credential-box");
  const credText = document.querySelector("#uc-credential-text");
  if (credBox) credBox.hidden = true;
  if (credText) credText.textContent = "";
  setFormError(document.querySelector("#uc-form-error"), "");
}

export function resetUsersForAccount() {
  state.usersList = [];
  state.usersQuery = "";
  state.hasMembers = false;
  state.selectedUserId = "";
  state.creatingUser = false;
  clearCreateUserFeedback();
  const form = document.querySelector("#user-create-form");
  if (form) form.reset();
  const quotaEl = document.querySelector("#uc-quota");
  if (quotaEl) quotaEl.value = "100";
  const queryEl = document.querySelector("#users-q");
  if (queryEl) queryEl.value = "";
  const note = document.querySelector("#users-list-note");
  if (note) {
    note.hidden = true;
    note.textContent = "";
  }
  document.querySelector("#users-cards-host")?.replaceChildren();
  closeUserDetail();
  closeCreateUserView();
}

function setFormError(el, message) {
  if (!el) return;
  el.hidden = !message;
  el.textContent = message || "";
}

function usersSectionOpen() {
  return state.settingsOpen && state.currentSettingsSection === "users";
}

export async function loadUsersPage() {
  if (!state.isAdmin) return;
  populateDomainSelect(document.querySelector("#uc-mb-domain"));
  try {
    const res = await request("/v1/users");
    state.usersList = Array.isArray(res.items) ? res.items : [];
    state.hasMembers = state.usersList.length > 0;
    syncAdminScopeOptions();
    if (!usersSectionOpen()) return;
    renderUsersStream();
    if (state.selectedUserId) {
      const found = state.usersList.find((u) => u.id === state.selectedUserId);
      if (found) {
        renderUserDetail(found);
        return;
      }
    }
    closeUserDetail();
  } catch (err) {
    toast("读取成员列表失败: " + explain(err));
  }
}

export function syncAdminScopeOptions() {
  if (!adminScopeSelect) return;
  const prev = state.adminScope || "mine";
  adminScopeSelect.replaceChildren();
  const optMine = document.createElement("option");
  optMine.value = "mine";
  optMine.textContent = state.sessionUserId === "owner" ? "视角：本号与未分配" : "视角：仅本号邮箱";
  const optAll = document.createElement("option");
  optAll.value = "all";
  optAll.textContent = "视角：全站全部邮件";
  adminScopeSelect.append(optMine, optAll);

  for (const user of state.usersList) {
    const opt = document.createElement("option");
    opt.value = "user:" + user.id;
    const label = user.displayName ? `${user.displayName} (${user.username})` : user.username;
    opt.textContent = `成员：${label}`;
    adminScopeSelect.append(opt);
  }

  const exists = [...adminScopeSelect.options].some((o) => o.value === prev);
  state.adminScope = exists ? prev : "mine";
  adminScopeSelect.value = state.adminScope;
}

function populateDomainSelect(selectEl) {
  if (!selectEl) return;
  const current = selectEl.value;
  selectEl.replaceChildren();
  for (const domain of state.settingsDomains) {
    const opt = document.createElement("option");
    opt.value = domain;
    opt.textContent = domain;
    selectEl.append(opt);
  }
  if (current && state.settingsDomains.includes(current)) {
    selectEl.value = current;
  }
}

export function renderUsersStream() {
  const host = document.querySelector("#users-cards-host");
  const note = document.querySelector("#users-list-note");
  if (!host) return;
  if (!usersSectionOpen()) return;
  host.replaceChildren();
  const q = state.usersQuery.trim().toLowerCase();
  const filtered = state.usersList.filter((u) => {
    if (!q) return true;
    const boxes = (u.mailboxes || []).map((b) => b.address).join(" ");
    const hay = `${u.username} ${u.displayName || ""} ${u.recoveryEmail || ""} ${boxes}`.toLowerCase();
    return hay.includes(q);
  });

  if (note) {
    if (state.usersList.length === 0) {
      note.hidden = false;
      note.textContent = "尚未创建成员账号，点击右上角「新建账号」开通。";
    } else if (filtered.length === 0) {
      note.hidden = false;
      note.textContent = "没有匹配的成员";
    } else {
      note.hidden = true;
      note.textContent = "";
    }
  }
  host.hidden = filtered.length === 0;
  for (const user of filtered) {
    host.append(createUserListRow(user));
  }
}

export function renderMemberMailboxes() {
  const host = document.querySelector("#member-allocations-host");
  const quotaEl = document.querySelector("#member-quota-line");
  if (!host) return;
  const quota = state.quotaSendPerDay;
  if (quotaEl) {
    if (quota == null) quotaEl.textContent = "今日发信额度随账号设置。";
    else if (quota <= 0) quotaEl.textContent = "今日发信额度为 0，仅收信。";
    else quotaEl.textContent = `今日已发 ${state.sentToday}/${quota}，按 UTC 日重置。`;
  }
  host.replaceChildren();
  const boxes = Array.isArray(state.allocatedMailboxes) ? state.allocatedMailboxes : [];
  if (boxes.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty-inline";
    empty.textContent = "还没有分配邮箱。";
    host.append(empty);
    return;
  }
  for (const box of boxes) {
    const row = document.createElement("div");
    row.className = "entity-row";
    const copy = document.createElement("div");
    copy.className = "entity-copy";
    const addr = document.createElement("div");
    addr.className = "entity-title mono-cell";
    addr.textContent = box.address || `${box.localpart}@${box.domain}`;
    const meta = document.createElement("div");
    meta.className = "entity-sub";
    const send = box.canSend !== false ? "可收发" : "仅收信";
    let kind = `精确邮箱（含 ${box.localpart}+tag）`;
    if (box.localpart === "*") kind = "整域接管";
    else if (typeof box.localpart === "string" && box.localpart.endsWith("*")) kind = "前缀通配";
    meta.textContent = `${kind} · ${send}`;
    copy.append(addr, meta);
    row.append(copy);
    host.append(row);
  }
}

function createUserListRow(user) {
  const row = document.createElement("button");
  row.type = "button";
  row.className = "entity-row";
  row.dataset.id = user.id;

  const main = document.createElement("div");
  main.className = "entity-main";

  const avatar = document.createElement("span");
  avatar.className = "avatar-sm";
  const labelText = user.displayName || user.username || "U";
  avatar.textContent = (Array.from(labelText.trim())[0] || "U").toUpperCase();

  const copy = document.createElement("div");
  copy.className = "entity-copy";

  const title = document.createElement("div");
  title.className = "entity-title";
  const nameSpan = document.createElement("span");
  nameSpan.textContent = user.displayName ? `${user.displayName} · ${user.username}` : user.username;
  title.append(nameSpan);

  if (user.role === "admin") {
    const tag = document.createElement("span");
    tag.className = "status-tag";
    tag.textContent = "管理员";
    title.append(tag);
  }
  if (user.status === "disabled") {
    const dis = document.createElement("span");
    dis.className = "status-tag is-danger";
    dis.textContent = "已停用";
    title.append(dis);
  }

  const boxes = Array.isArray(user.mailboxes) ? user.mailboxes : [];
  const sameAsTitle = !user.displayName && boxes.length === 1 && boxes[0].address === user.username;
  const stats = user.stats || { totalMessages: 0, unreadMessages: 0, sentToday: 0 };
  const parts = [];
  if (!sameAsTitle) {
    parts.push(boxes.length > 0 ? boxes.map((b) => b.address).join(", ") : "尚未分配邮箱");
  }
  parts.push(`收件 ${stats.totalMessages}（未读 ${stats.unreadMessages}）`);
  parts.push(`今日已发 ${stats.sentToday}/${user.quotaSendPerDay}`);

  const sub = document.createElement("div");
  sub.className = "entity-sub";
  sub.textContent = parts.join(" · ");

  copy.append(title, sub);
  main.append(avatar, copy);

  const right = document.createElement("div");
  right.className = "entity-right";
  const chevron = document.createElement("span");
  chevron.textContent = "管理 ›";
  right.append(chevron);

  row.append(main, right);
  row.addEventListener("click", () => selectUser(user.id));
  return row;
}

export function openCreateUserView() {
  state.creatingUser = true;
  state.selectedUserId = "";
  clearCreateUserFeedback();
  populateDomainSelect(document.querySelector("#uc-mb-domain"));
  const listView = document.querySelector("#users-list-view");
  const detailWrap = document.querySelector("#user-detail-wrap");
  const createView = document.querySelector("#user-create-view");
  if (listView) listView.hidden = true;
  if (detailWrap) detailWrap.hidden = true;
  if (createView) createView.hidden = false;
  document.querySelector("#uc-username")?.focus();
}

export function closeCreateUserView() {
  state.creatingUser = false;
  const createView = document.querySelector("#user-create-view");
  const listView = document.querySelector("#users-list-view");
  if (createView) createView.hidden = true;
  if (listView && !state.selectedUserId) listView.hidden = false;
}

export function closeUserDetail() {
  state.selectedUserId = "";
  const listView = document.querySelector("#users-list-view");
  const detailWrap = document.querySelector("#user-detail-wrap");
  if (listView) listView.hidden = false;
  if (detailWrap) {
    detailWrap.replaceChildren();
    detailWrap.hidden = true;
  }
}

export function selectUser(userId) {
  const user = state.usersList.find((u) => u.id === userId);
  if (!user) return;
  state.selectedUserId = userId;
  renderUserDetail(user);
}

export function fillCreateRandomPassword() {
  const input = document.querySelector("#uc-password");
  if (input) input.value = generateRandomPassword(14);
}

export async function submitCreateUser() {
  const username = document.querySelector("#uc-username")?.value.trim() || "";
  const displayName = document.querySelector("#uc-display-name")?.value.trim() || "";
  const password = document.querySelector("#uc-password")?.value || "";
  const role = document.querySelector("#uc-role")?.value === "admin" ? "admin" : "member";
  const quotaRaw = document.querySelector("#uc-quota")?.value.trim() || "100";
  const recoveryEmail = document.querySelector("#uc-recovery")?.value.trim() || "";
  const mbLocal = document.querySelector("#uc-mb-local")?.value.trim().toLowerCase() || "";
  const mbDomain = document.querySelector("#uc-mb-domain")?.value.trim().toLowerCase() || "";
  const notes = document.querySelector("#uc-notes")?.value.trim() || "";

  const errEl = document.querySelector("#uc-form-error");
  setFormError(errEl, "");
  if (!username || password.length < 8) {
    const message = "请填写账号且密码至少 8 位";
    setFormError(errEl, message);
    toast(message);
    return;
  }
  const quotaSendPerDay = Number.parseInt(quotaRaw, 10);
  if (Number.isNaN(quotaSendPerDay) || quotaSendPerDay < 0 || quotaSendPerDay > 10000) {
    const message = "每日发信上限需在 0 到 10000 之间";
    setFormError(errEl, message);
    toast(message);
    return;
  }

  const payload = {
    username,
    password,
    displayName: displayName || null,
    recoveryEmail: recoveryEmail || null,
    role,
    quotaSendPerDay,
    notes: notes || null,
  };
  if (mbDomain && !state.settingsDomains.includes(mbDomain)) {
    const message = "这个域名不在收信列表里";
    setFormError(errEl, message);
    toast(message);
    return;
  }
  if (mbLocal && mbDomain) {
    payload.initialMailbox = {
      localpart: mbLocal,
      domain: mbDomain,
      displayName: displayName || null,
      canSend: true,
    };
  }

  const btn = document.querySelector("#btn-uc-submit");
  if (btn) btn.disabled = true;
  try {
    const res = await request("/v1/users", { method: "POST", body: payload });
    const created = res.user;
    const allocatedLine =
      created.mailboxes && created.mailboxes.length > 0
        ? `专属邮箱：${created.mailboxes.map((b) => b.address).join(", ")}`
        : "专属邮箱：待分配";
    state.lastCreatedCredentials = [
      `登录地址：${window.location.origin}`,
      `登录账号：${created.username}`,
      `初始密码：${password}`,
      allocatedLine,
    ].join("\n");

    const credBox = document.querySelector("#uc-credential-box");
    const credText = document.querySelector("#uc-credential-text");
    if (credText) credText.textContent = state.lastCreatedCredentials;
    if (credBox) credBox.hidden = false;

    setFormError(errEl, "");
    const form = document.querySelector("#user-create-form");
    if (form) form.reset();
    const quotaEl = document.querySelector("#uc-quota");
    if (quotaEl) quotaEl.value = "100";

    toast("账号已创建");
    await refreshUsersDataOnly();
  } catch (err) {
    const message = "创建失败: " + explain(err);
    setFormError(errEl, message);
    toast(message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

export function copyCreatedCredentials() {
  if (!state.lastCreatedCredentials) return;
  void copyText(state.lastCreatedCredentials, "开户凭证已复制");
}

async function refreshUsersDataOnly() {
  const res = await request("/v1/users");
  state.usersList = Array.isArray(res.items) ? res.items : [];
  state.hasMembers = state.usersList.length > 0;
  syncAdminScopeOptions();
  if (!usersSectionOpen()) return;
  renderUsersStream();
}

function requiresOwnerForUser(user) {
  return user.role === "admin" && state.sessionUserId !== "owner" && user.id !== state.sessionUserId;
}

function buildSettingRow(name, desc, controlEl, options = {}) {
  const row = document.createElement("div");
  row.className = "setting-row";
  const copy = document.createElement("div");
  copy.className = "setting-copy";
  const title = document.createElement("div");
  title.className = options.danger ? "setting-name is-danger" : "setting-name";
  title.textContent = name;
  copy.append(title);
  if (desc) {
    const descEl = document.createElement("div");
    descEl.className = "setting-desc";
    descEl.textContent = desc;
    copy.append(descEl);
  }
  const ctrl = document.createElement("div");
  ctrl.className = options.auto ? "setting-control is-auto" : options.wide ? "setting-control is-wide" : "setting-control";
  if (Array.isArray(controlEl)) ctrl.append(...controlEl);
  else ctrl.append(controlEl);
  row.append(copy, ctrl);
  return row;
}

export function renderUserDetail(user, activeTab = "profile") {
  const listView = document.querySelector("#users-list-view");
  const wrap = document.querySelector("#user-detail-wrap");
  if (!wrap) return;
  if (listView) listView.hidden = true;
  wrap.hidden = false;
  wrap.replaceChildren();

  const ownerOnly = requiresOwnerForUser(user);
  const boxes = Array.isArray(user.mailboxes) ? user.mailboxes : [];

  const backBtn = document.createElement("button");
  backBtn.type = "button";
  backBtn.className = "crumb-back";
  backBtn.textContent = "← 成员与权限";
  backBtn.addEventListener("click", () => {
    closeUserDetail();
    renderUsersStream();
  });

  const head = document.createElement("header");
  head.className = "settings-head";
  const headText = document.createElement("div");
  const h1 = document.createElement("h1");
  h1.textContent = user.displayName ? `${user.displayName} (${user.username})` : user.username;
  const sub = document.createElement("p");
  sub.className = "muted";
  const lastSeen = user.lastLoginAt ? `最近登录 ${formatFullTime(user.lastLoginAt)}` : "尚未登录";
  const stats = user.stats || { totalMessages: 0, unreadMessages: 0, sentToday: 0, totalSent: 0 };
  sub.textContent = `${lastSeen} · 收件 ${stats.totalMessages} 封 · 累计发出 ${stats.totalSent} 封`;
  headText.append(h1, sub);

  const toggleStatusBtn = document.createElement("button");
  toggleStatusBtn.type = "button";
  toggleStatusBtn.className = user.status === "active" ? "btn-sm btn-danger-ghost" : "btn-sm";
  toggleStatusBtn.textContent = user.status === "active" ? "停用账号" : "恢复启用";
  toggleStatusBtn.disabled = ownerOnly;
  if (ownerOnly) toggleStatusBtn.title = "仅主管理员可管理协同管理员";
  toggleStatusBtn.addEventListener("click", () => void toggleUserStatus(user, toggleStatusBtn, activeTab));
  head.append(headText, toggleStatusBtn);

  // 二级分段 Tab：基本资料 / 邮箱分配 / 安全与记录
  const tabsBar = document.createElement("div");
  tabsBar.className = "seg-tabs";
  const tabDefs = [
    { id: "profile", label: "基本资料" },
    { id: "boxes", label: `邮箱分配 (${boxes.length})` },
    { id: "security", label: "安全与记录" },
  ];

  const panels = {
    profile: buildProfileTab(user, ownerOnly),
    boxes: buildBoxesTab(user, boxes, ownerOnly),
    security: buildSecurityTab(user, ownerOnly),
  };

  for (const def of tabDefs) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "seg-tab" + (def.id === activeTab ? " active" : "");
    btn.textContent = def.label;
    btn.addEventListener("click", () => {
      tabsBar.querySelectorAll(".seg-tab").forEach((t) => t.classList.remove("active"));
      btn.classList.add("active");
      for (const [k, panel] of Object.entries(panels)) {
        panel.hidden = k !== def.id;
      }
    });
    tabsBar.append(btn);
  }

  for (const [k, panel] of Object.entries(panels)) {
    panel.hidden = k !== activeTab;
  }

  wrap.append(backBtn, head, tabsBar, panels.profile, panels.boxes, panels.security);
}

function buildProfileTab(user, ownerOnly) {
  const panel = document.createElement("div");
  const list = document.createElement("div");
  list.className = "setting-list";

  const nameInput = document.createElement("input");
  nameInput.value = user.displayName || "";
  nameInput.maxLength = 40;
  nameInput.placeholder = "可空";

  const recInput = document.createElement("input");
  recInput.value = user.recoveryEmail || "";
  recInput.maxLength = 254;
  recInput.placeholder = "可空";

  const roleSelect = document.createElement("select");
  roleSelect.style.width = "136px";
  const optMember = document.createElement("option");
  optMember.value = "member";
  optMember.textContent = "普通成员";
  const optAdmin = document.createElement("option");
  optAdmin.value = "admin";
  optAdmin.textContent = "管理员";
  roleSelect.append(optMember, optAdmin);
  roleSelect.value = user.role;

  const quotaInput = document.createElement("input");
  quotaInput.className = "field-narrow";
  quotaInput.inputMode = "numeric";
  quotaInput.value = String(user.quotaSendPerDay ?? 100);
  quotaInput.title = "每日发信上限";

  const notesInput = document.createElement("input");
  notesInput.value = user.notes || "";
  notesInput.maxLength = 500;
  notesInput.placeholder = "仅管理员可见";

  list.append(
    buildSettingRow("显示名称", "对外发信时的默认发件人称呼。", nameInput),
    buildSettingRow("密保邮箱", "用于自助接收重置密码验证码。", recInput),
    buildSettingRow("角色与每日发信上限", "普通成员仅访问已分配邮箱。", [roleSelect, quotaInput], { auto: true }),
    buildSettingRow("管理备注", "", notesInput),
  );

  const actions = document.createElement("div");
  actions.className = "setting-actions-bar";
  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "btn-fit";
  saveBtn.textContent = "保存资料";
  saveBtn.disabled = ownerOnly;
  if (ownerOnly) saveBtn.title = "仅主管理员可管理协同管理员";
  saveBtn.addEventListener("click", async () => {
    const qVal = Number.parseInt(quotaInput.value.trim(), 10);
    if (Number.isNaN(qVal) || qVal < 0 || qVal > 10000) {
      toast("每日发信上限无效");
      return;
    }
    saveBtn.disabled = true;
    try {
      const res = await request("/v1/users/" + encodeURIComponent(user.id), {
        method: "PATCH",
        body: {
          displayName: nameInput.value.trim() || null,
          recoveryEmail: recInput.value.trim() || null,
          role: roleSelect.value === "admin" ? "admin" : "member",
          quotaSendPerDay: qVal,
          notes: notesInput.value.trim() || null,
        },
      });
      toast("成员资料已更新");
      await refreshUsersDataOnly();
      renderUserDetail(res.user, "profile");
    } catch (err) {
      toast("更新失败: " + explain(err));
    } finally {
      saveBtn.disabled = ownerOnly;
    }
  });
  actions.append(saveBtn);

  panel.append(list, actions);
  return panel;
}

function buildBoxesTab(user, boxes, ownerOnly) {
  const panel = document.createElement("div");

  const list = document.createElement("div");
  list.className = "setting-list";
  if (boxes.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty-inline";
    empty.textContent = "暂未分配邮箱。";
    list.append(empty);
  } else {
    for (const box of boxes) {
      list.append(createAllocationRow(user, box));
    }
  }

  const addTitle = document.createElement("div");
  addTitle.className = "section-title";
  addTitle.textContent = "分配新邮箱";

  const addBox = document.createElement("div");
  addBox.className = "setting-list";

  const localInput = document.createElement("input");
  localInput.className = "field-narrow";
  localInput.placeholder = "前缀或 *";
  localInput.maxLength = 64;

  const atSign = document.createElement("span");
  atSign.className = "muted";
  atSign.textContent = "@";

  const domainSelect = document.createElement("select");
  domainSelect.className = "field-select-fit";
  populateDomainSelect(domainSelect);

  const aliasInput = document.createElement("input");
  aliasInput.placeholder = "发件称呼，可空";
  aliasInput.maxLength = 40;

  const addBoxBtn = document.createElement("button");
  addBoxBtn.type = "button";
  addBoxBtn.className = "btn-fit";
  addBoxBtn.textContent = "分配";
  addBoxBtn.disabled = ownerOnly;
  if (ownerOnly) addBoxBtn.title = "仅主管理员可管理协同管理员";

  const allocError = document.createElement("p");
  allocError.className = "form-error";
  allocError.hidden = true;

  addBoxBtn.addEventListener("click", async () => {
    const lp = localInput.value.trim().toLowerCase();
    const dm = domainSelect.value.trim().toLowerCase();
    setFormError(allocError, "");
    if (!lp || !dm) {
      const message = "请填写邮箱前缀与域名";
      setFormError(allocError, message);
      toast(message);
      return;
    }
    if (!state.settingsDomains.includes(dm)) {
      const message = "这个域名不在收信列表里";
      setFormError(allocError, message);
      toast(message);
      return;
    }
    addBoxBtn.disabled = true;
    try {
      await request("/v1/users/" + encodeURIComponent(user.id) + "/mailboxes", {
        method: "POST",
        body: {
          localpart: lp,
          domain: dm,
          displayName: aliasInput.value.trim() || null,
          canSend: true,
        },
      });
      toast("邮箱已分配");
      await refreshUsersDataOnly();
      const refreshed = state.usersList.find((u) => u.id === user.id);
      if (refreshed) renderUserDetail(refreshed, "boxes");
    } catch (err) {
      const message = "分配失败: " + explain(err);
      setFormError(allocError, message);
      toast(message);
    } finally {
      addBoxBtn.disabled = ownerOnly;
    }
  });

  addBox.append(
    buildSettingRow("地址规则", "支持精确邮箱（含 +tag）、前缀通配或 * 整域。", [localInput, atSign, domainSelect], { auto: true }),
    buildSettingRow("发件称呼", "可选，留空沿用成员显示名称。", [aliasInput, addBoxBtn], { wide: true }),
  );

  panel.append(list, addTitle, addBox, allocError);
  return panel;
}

function buildSecurityTab(user, ownerOnly) {
  const panel = document.createElement("div");

  const list = document.createElement("div");
  list.className = "setting-list";

  const newPassInput = document.createElement("input");
  newPassInput.type = "text";
  newPassInput.placeholder = "至少 8 位新密码";
  newPassInput.maxLength = 200;

  const genBtn = document.createElement("button");
  genBtn.type = "button";
  genBtn.className = "btn-sm";
  genBtn.textContent = "随机";
  genBtn.addEventListener("click", () => {
    newPassInput.value = generateRandomPassword(14);
  });

  const resetPassBtn = document.createElement("button");
  resetPassBtn.type = "button";
  resetPassBtn.className = "btn-fit";
  resetPassBtn.textContent = "重置";
  resetPassBtn.disabled = ownerOnly;
  if (ownerOnly) resetPassBtn.title = "仅主管理员可管理协同管理员";
  resetPassBtn.addEventListener("click", async () => {
    const val = newPassInput.value;
    if (val.length < 8) {
      toast("新密码至少 8 位");
      return;
    }
    resetPassBtn.disabled = true;
    try {
      await request("/v1/users/" + encodeURIComponent(user.id) + "/password", {
        method: "PUT",
        body: { next: val },
      });
      await copyText(val, "密码已重置并复制到剪贴板");
      newPassInput.value = "";
    } catch (err) {
      toast("重置密码失败: " + explain(err));
    } finally {
      resetPassBtn.disabled = ownerOnly;
    }
  });

  const cannotRevokeSessions = user.role === "admin" && state.sessionUserId !== "owner";
  const revokeBtn = document.createElement("button");
  revokeBtn.type = "button";
  revokeBtn.className = "btn-sm";
  revokeBtn.textContent = "注销全部会话";
  revokeBtn.disabled = cannotRevokeSessions;
  if (cannotRevokeSessions) revokeBtn.title = "仅主管理员可管理协同管理员";
  revokeBtn.addEventListener("click", async () => {
    if (!(await askConfirm(`立即退出 ${user.username} 在所有设备上的登录？`))) return;
    revokeBtn.disabled = true;
    try {
      const res = await request("/v1/users/" + encodeURIComponent(user.id) + "/sessions/revoke", {
        method: "POST",
        body: {},
      });
      const count = Number(res.count) || 0;
      toast(count > 0 ? `已退出 ${count} 个活跃会话` : "该账号当前没有活跃会话");
    } catch (err) {
      toast("操作失败: " + explain(err));
    } finally {
      revokeBtn.disabled = cannotRevokeSessions;
    }
  });

  const delBtn = document.createElement("button");
  delBtn.type = "button";
  delBtn.className = "btn-sm btn-danger";
  delBtn.textContent = "删除账号";
  delBtn.disabled = ownerOnly;
  if (ownerOnly) delBtn.title = "仅主管理员可管理协同管理员";
  delBtn.addEventListener("click", () => void handleRemoveUser(user));

  list.append(
    buildSettingRow("重置登录密码", "生效后立即使该账号已有会话失效。", [newPassInput, genBtn, resetPassBtn], { wide: true }),
    buildSettingRow("强制下线", "注销该账号在所有设备上的登录态。", revokeBtn, { auto: true }),
    buildSettingRow("删除此账号", "移除登录凭证与邮箱分配，历史原文保留。", delBtn, { auto: true, danger: true }),
  );

  // 操作审计记录
  const auditHead = document.createElement("div");
  auditHead.className = "section-heading";
  const auditTitle = document.createElement("h3");
  auditTitle.textContent = "操作记录";
  const actionSelect = document.createElement("select");
  actionSelect.className = "field-select-fit";
  actionSelect.title = "按动作筛选";
  const allOpt = document.createElement("option");
  allOpt.value = "";
  allOpt.textContent = "全部动作";
  actionSelect.append(allOpt);
  for (const [action, label] of Object.entries(AUDIT_ACTION_NAMES)) {
    if (LEGACY_AUDIT_ACTIONS.has(action)) continue;
    const opt = document.createElement("option");
    opt.value = action;
    opt.textContent = label;
    actionSelect.append(opt);
  }
  auditHead.append(auditTitle, actionSelect);

  const wrapTable = document.createElement("div");
  wrapTable.className = "audit-table-wrap";
  const table = document.createElement("table");
  table.className = "data-table compact-table";
  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const label of ["时间", "操作账号", "动作", "目标 / 详情"]) {
    const th = document.createElement("th");
    th.textContent = label;
    headRow.append(th);
  }
  thead.append(headRow);
  const tbody = document.createElement("tbody");
  table.append(thead, tbody);
  wrapTable.append(table);

  actionSelect.addEventListener("change", () => {
    void loadMemberAudit(user.username, actionSelect.value, tbody);
  });

  panel.append(list, auditHead, wrapTable);
  void loadMemberAudit(user.username, "", tbody);
  return panel;
}

function renderAuditTable(tbody, items) {
  tbody.replaceChildren();
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 4;
    td.className = "muted";
    td.textContent = "暂无审计记录";
    tr.append(td);
    tbody.append(tr);
    return;
  }
  for (const row of list) {
    const tr = document.createElement("tr");
    const tdAt = document.createElement("td");
    tdAt.className = "mono-cell";
    tdAt.textContent = formatShortTime(row.at);
    tdAt.title = formatFullTime(row.at);

    const tdActor = document.createElement("td");
    tdActor.textContent = row.actor || "—";

    const tdAct = document.createElement("td");
    tdAct.textContent = AUDIT_ACTION_NAMES[row.action] || row.action;

    const tdTarget = document.createElement("td");
    tdTarget.className = "muted mono-cell";
    const detailClean = row.detail ? String(row.detail).replace(/^"|"$/g, "") : "";
    tdTarget.textContent = [row.target, detailClean].filter(Boolean).join(" · ") || "—";

    tr.append(tdAt, tdActor, tdAct, tdTarget);
    tbody.append(tr);
  }
}

async function loadMemberAudit(username, action, tbody) {
  if (state.sessionRole !== "admin") return;
  try {
    const params = new URLSearchParams();
    params.set("actor", username);
    params.set("limit", "60");
    if (action) params.set("action", action);
    const res = await request("/v1/audit?" + params.toString());
    if (!tbody.isConnected) return;
    renderAuditTable(tbody, res.items);
  } catch (err) {
    if (!tbody.isConnected) return;
    toast("刷新审计记录失败: " + explain(err));
  }
}

function createAllocationRow(user, box) {
  const ownerOnly = requiresOwnerForUser(user);
  const row = document.createElement("div");
  row.className = "entity-row";

  const copy = document.createElement("div");
  copy.className = "entity-copy";
  const addr = document.createElement("div");
  addr.className = "entity-title mono-cell";
  addr.textContent = box.address;
  const meta = document.createElement("div");
  meta.className = "entity-sub";
  const scopeNote =
    box.localpart === "*"
      ? "整域接收"
      : typeof box.localpart === "string" && box.localpart.endsWith("*")
        ? "前缀通配"
        : `精确邮箱（含 ${box.localpart}+tag）`;
  const extras = [scopeNote];
  if (!box.dkimSigned) extras.push("无 DKIM");
  if (box.displayName) extras.push(`称呼：${box.displayName}`);
  meta.textContent = extras.join(" · ");
  copy.append(addr, meta);

  const right = document.createElement("div");
  right.className = "step-actions";

  const sendLabel = document.createElement("label");
  sendLabel.className = "chk";
  const sendChk = document.createElement("input");
  sendChk.type = "checkbox";
  sendChk.checked = box.canSend !== false;
  sendChk.disabled = ownerOnly;
  sendChk.addEventListener("change", async () => {
    try {
      await request(
        `/v1/users/${encodeURIComponent(user.id)}/mailboxes/${encodeURIComponent(box.id)}`,
        { method: "PATCH", body: { canSend: sendChk.checked } },
      );
      toast(sendChk.checked ? "已允许发信" : "已禁止对外发信");
      await refreshUsersDataOnly();
    } catch (err) {
      sendChk.checked = !sendChk.checked;
      toast("修改失败: " + explain(err));
    }
  });
  const sendSpan = document.createElement("span");
  sendSpan.textContent = "可发信";
  sendLabel.append(sendChk, sendSpan);

  const revokeBtn = document.createElement("button");
  revokeBtn.type = "button";
  revokeBtn.className = "btn-sm btn-danger-ghost";
  revokeBtn.textContent = "收回";
  revokeBtn.disabled = ownerOnly;
  revokeBtn.addEventListener("click", async () => {
    if (!(await askConfirm(`收回 ${box.address} 的归属权？已看见的历史信留在库里。`))) return;
    revokeBtn.disabled = true;
    try {
      await request(
        `/v1/users/${encodeURIComponent(user.id)}/mailboxes/${encodeURIComponent(box.id)}`,
        { method: "DELETE" },
      );
      toast("已收回 " + box.address);
      await refreshUsersDataOnly();
      const refreshed = state.usersList.find((u) => u.id === user.id);
      if (refreshed) renderUserDetail(refreshed, "boxes");
    } catch (err) {
      toast("收回失败: " + explain(err));
    } finally {
      revokeBtn.disabled = ownerOnly;
    }
  });

  right.append(sendLabel, revokeBtn);
  row.append(copy, right);
  return row;
}

async function toggleUserStatus(user, btn, activeTab) {
  const nextStatus = user.status === "active" ? "disabled" : "active";
  if (
    nextStatus === "disabled" &&
    !(await askConfirm(`停用账号 ${user.username}？停用后立即断开其会话且无法登录或发信，名下历史邮件保留。`))
  ) {
    return;
  }
  const ownerOnly = requiresOwnerForUser(user);
  if (btn) btn.disabled = true;
  try {
    const res = await request("/v1/users/" + encodeURIComponent(user.id), {
      method: "PATCH",
      body: { status: nextStatus },
    });
    toast(nextStatus === "disabled" ? "账号已停用" : "账号已恢复启用");
    await refreshUsersDataOnly();
    renderUserDetail(res.user, activeTab);
  } catch (err) {
    toast("状态修改失败: " + explain(err));
  } finally {
    if (btn) btn.disabled = ownerOnly;
  }
}

async function handleRemoveUser(user) {
  if (!(await askConfirm(`删除账号 ${user.username}。删号不删信，分配会释放，已经看见的历史信留在库里。`))) return;
  try {
    await request("/v1/users/" + encodeURIComponent(user.id), { method: "DELETE" });
    toast("已删除账号 " + user.username);
    closeUserDetail();
    await loadUsersPage();
  } catch (err) {
    toast("删除失败: " + explain(err));
  }
}
