// 界面名称、收件地址备注、发件人称呼与发件黑名单。
import { LABELS, LABEL_NAMES } from "./constants.js";
import { state } from "./state.js";
import { appEl, detailVerdictSelect, filterSelect } from "./dom.js";
import { request } from "./net.js";
import { explain, setViewTitle, toast } from "./ui.js";
import { cssEscape, normalizeAddress } from "./util.js";

export async function loadAppearance() {
  const [settingsRes, historyRes] = await Promise.allSettled([
    request("/v1/settings"),
    request("/v1/mailbox-history"),
  ]);
  if (settingsRes.status === "fulfilled") applyAppearance(settingsRes.value);
  if (historyRes.status === "fulfilled") rememberMailboxes(historyRes.value.items || []);
}

export function applyAppearance(settings) {
  state.panelTitle = (settings && settings.panelTitle) || "邮箱";
  state.labelNames = { ...LABEL_NAMES, ...(settings && settings.labelNames ? settings.labelNames : {}) };
  state.domainNames = (settings && settings.domainNames) || {};
  state.senderMap = new Map(
    ((settings && settings.senderNames) || [])
      .filter((item) => item && item.address)
      .map((item) => [String(item.address).toLowerCase(), item.name]),
  );
  for (const select of [filterSelect, detailVerdictSelect]) {
    if (!select) continue;
    for (const option of select.options) {
      if (!option.value || !LABEL_NAMES[option.value]) continue;
      option.textContent = labelName(option.value);
    }
  }
  if (state.currentView && appEl && !appEl.hidden) setViewTitle(state.currentView);
}

export function rememberMailboxes(items) {
  state.mailboxNames = new Map();
  for (const item of items) {
    if (!item || !item.displayName) continue;
    state.mailboxNames.set(`${item.localpart}@${item.domain}`.toLowerCase(), item.displayName);
  }
}

export function labelName(id) {
  if (!id || id === "unlabeled") return "未分类";
  return state.labelNames[id] || LABEL_NAMES[id] || id;
}

export function renderNameEditors(settings) {
  const title = document.querySelector("#panel-title");
  if (title) title.value = settings.panelTitle || "邮箱";
  const labels = document.querySelector("#label-names");
  if (labels) {
    labels.replaceChildren();
    for (const id of LABELS) {
      labels.append(nameRow(id, labelName(id), "label"));
    }
  }
  state.domainShortNames = { ...(settings.domainNames || {}) };
  state.savedSenders = Array.isArray(settings.senderNames)
    ? settings.senderNames.map((item) => ({ address: item.address, name: item.name }))
    : [];
  renderSenderRows(state.savedSenders);
  state.namesBaseline = JSON.stringify(collectNames());
  syncNamesSave();
}

export function refreshNotifyLabels() {
  for (const notifyHost of [
    document.querySelector("#notify-labels"),
    document.querySelector("#personal-notify-labels"),
  ]) {
    if (!notifyHost) continue;
    notifyHost.querySelectorAll("label.chk").forEach((wrap) => {
      const input = wrap.querySelector("input");
      const text = wrap.querySelector("span");
      if (input && text) text.textContent = labelName(input.value);
    });
  }
}

export function nameRow(key, value, kind) {
  const row = document.createElement("div");
  row.className = "setting-row";
  const copy = document.createElement("div");
  copy.className = "setting-copy";
  const nameEl = document.createElement("div");
  nameEl.className = "setting-name mono-cell";
  nameEl.textContent = key;
  copy.append(nameEl);

  const ctrl = document.createElement("div");
  ctrl.className = "setting-control";
  const input = document.createElement("input");
  input.value = value || "";
  input.maxLength = kind === "label" ? 16 : 24;
  input.autocomplete = "off";
  input.dataset.nameKey = key;
  input.dataset.nameKind = kind;
  input.placeholder = kind === "label" ? LABEL_NAMES[key] || "" : "短名，可空";
  input.addEventListener("input", syncNamesSave);
  ctrl.append(input);

  row.append(copy, ctrl);
  return row;
}

export function renderSenderRows(senders) {
  const host = document.querySelector("#sender-names");
  const empty = document.querySelector("#sender-empty");
  if (empty) empty.hidden = senders.length > 0;
  if (!host) return;
  host.replaceChildren();
  for (const item of senders) host.append(senderRow(item.address, item.name));
}

export function senderRow(address, name) {
  const row = document.createElement("div");
  row.className = "entity-row sender-item-row";
  const addrInput = document.createElement("input");
  addrInput.value = address;
  addrInput.readOnly = true;
  addrInput.className = "mono-cell sender-addr-input";
  addrInput.dataset.senderAddress = address;

  const nameInput = document.createElement("input");
  nameInput.value = name || "";
  nameInput.maxLength = 40;
  nameInput.dataset.senderName = "1";
  nameInput.placeholder = "名称";
  nameInput.dataset.savedName = name || "";
  nameInput.addEventListener("change", () => {
    if (!nameInput.value.trim()) {
      nameInput.value = nameInput.dataset.savedName || "";
      toast("请填写名称");
      return;
    }
    enqueueNames("发件人已保存");
  });

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "btn-sm btn-danger-ghost";
  remove.textContent = "移除";
  remove.addEventListener("click", () => {
    row.remove();
    const host = document.querySelector("#sender-names");
    const empty = document.querySelector("#sender-empty");
    if (empty && host) empty.hidden = host.childElementCount > 0;
    enqueueNames("发件人已移除");
  });

  row.append(addrInput, nameInput, remove);
  return row;
}

export function addSenderRow() {
  const addressInput = document.querySelector("#sender-address");
  const nameInput = document.querySelector("#sender-name");
  const address = normalizeAddress(addressInput ? addressInput.value : "");
  const name = nameInput ? nameInput.value.trim() : "";
  if (!address) {
    toast("发件地址无效");
    return;
  }
  if (!name) {
    toast("请填写名称");
    return;
  }
  const existing = document.querySelector(`#sender-names input[data-sender-address="${cssEscape(address)}"]`);
  if (existing) {
    const row = existing.closest(".sender-item-row");
    const field = row ? row.querySelector("input[data-sender-name]") : null;
    if (field) field.value = name;
  } else {
    document.querySelector("#sender-names")?.append(senderRow(address, name));
  }
  const empty = document.querySelector("#sender-empty");
  if (empty) empty.hidden = true;
  if (addressInput) addressInput.value = "";
  if (nameInput) nameInput.value = "";
  enqueueNames("发件人已保存");
}

export function collectNames(options = {}) {
  const labelNamesOut = {};
  document.querySelectorAll('#label-names input[data-name-kind="label"]').forEach((input) => {
    labelNamesOut[input.dataset.nameKey] = input.value.trim();
  });
  const typedTitle = document.querySelector("#panel-title")?.value.trim() || "";
  return {
    panelTitle: typedTitle || (options.fallbackTitle ? state.panelTitle || "邮箱" : ""),
    labelNames: labelNamesOut,
    domainNames: state.isAdmin ? collectDomainNames() : {},
    senderNames: collectSenderList(),
  };
}

export function collectSenderList() {
  const senderNames = [];
  document.querySelectorAll("#sender-names .sender-item-row").forEach((row) => {
    const address = row.querySelector("input[data-sender-address]")?.value.trim() || "";
    const name = row.querySelector("input[data-sender-name]")?.value.trim() || "";
    if (address && name) senderNames.push({ address, name });
  });
  return senderNames;
}

export function collectDomainNames() {
  const domainNamesOut = {};
  const inputs = document.querySelectorAll('#domain-cards input[data-name-kind="domain"]');
  if (inputs.length === 0) return { ...state.domainShortNames };
  inputs.forEach((input) => {
    const value = input.value.trim();
    if (value) domainNamesOut[input.dataset.nameKey] = value;
  });
  return domainNamesOut;
}

export function enqueueNames(message) {
  state.namesJob = state.namesJob.then(() => commitNamesNow(message)).catch(() => {});
}

export async function commitNamesNow(message) {
  const backupSenders = state.savedSenders.map((item) => ({ address: item.address, name: item.name }));
  const backupShort = { ...state.domainShortNames };
  try {
    const saved = await request("/v1/settings/names", {
      method: "PUT",
      body: collectNames({ fallbackTitle: true }),
    });
    applyNamesSaved(saved);
    toast(message);
  } catch (err) {
    state.savedSenders = backupSenders;
    state.domainShortNames = backupShort;
    renderSenderRows(state.savedSenders);
    syncShortNameFields();
    toast("保存失败: " + explain(err));
  }
}

export function applyNamesSaved(saved) {
  applyAppearance(saved);
  state.domainShortNames = { ...(saved.domainNames || {}) };
  state.savedSenders = Array.isArray(saved.senderNames)
    ? saved.senderNames.map((item) => ({ address: item.address, name: item.name }))
    : [];
  syncShortNameFields();
  if (JSON.stringify(collectSenderList()) !== JSON.stringify(state.savedSenders)) renderSenderRows(state.savedSenders);
  state.namesBaseline = JSON.stringify(collectNames());
  syncNamesSave();
  refreshNotifyLabels();
}

export function syncShortNameFields() {
  document.querySelectorAll('#domain-cards input[data-name-kind="domain"]').forEach((input) => {
    const saved = state.domainShortNames[input.dataset.nameKey] || "";
    input.dataset.savedValue = saved;
    if (document.activeElement !== input) input.value = saved;
  });
}

export function syncNamesSave() {
  const button = document.querySelector("#btn-save-names");
  if (!button) return;
  const draft = collectNames();
  button.disabled = !draft.panelTitle || JSON.stringify(draft) === state.namesBaseline;
}

export async function saveNameSettings() {
  if (!collectNames().panelTitle) {
    toast("面板名称不能为空");
    return;
  }
  state.namesJob = state.namesJob
    .then(async () => {
      if (!collectNames().panelTitle) {
        toast("面板名称不能为空");
        return;
      }
      try {
        const saved = await request("/v1/settings/names", { method: "PUT", body: collectNames() });
        applyNamesSaved(saved);
        renderNameEditors({
          panelTitle: saved.panelTitle,
          labelNames: saved.labelNames,
          domainNames: saved.domainNames,
          senderNames: saved.senderNames,
        });
        toast("名称已保存");
      } catch (err) {
        toast("保存名称失败: " + explain(err));
      }
    })
    .catch(() => {});
}

export function renderBlockList(addresses) {
  state.blockedSenders = Array.isArray(addresses) ? addresses.slice() : [];
  const host = document.querySelector("#block-list");
  const empty = document.querySelector("#block-empty");
  if (empty) empty.hidden = state.blockedSenders.length > 0;
  if (!host) return;
  host.replaceChildren();
  for (const address of state.blockedSenders) {
    const row = document.createElement("div");
    row.className = "entity-row";
    const addr = document.createElement("span");
    addr.className = "mono-cell";
    addr.textContent = address;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn-sm btn-danger-ghost";
    button.textContent = "移除";
    button.addEventListener("click", () => void removeBlocked(address));
    row.append(addr, button);
    host.append(row);
  }
}

export async function addBlocked() {
  const input = document.querySelector("#block-add");
  const address = input ? input.value.trim() : "";
  if (!address) return;
  try {
    const res = await request("/v1/settings/blocklist", {
      method: "PUT",
      body: { addresses: state.blockedSenders.concat([address]) },
    });
    if (input) input.value = "";
    renderBlockList(res.blockedSenders || []);
    toast("已加入黑名单");
  } catch {
    toast("发件地址无效");
  }
}

export async function removeBlocked(address) {
  try {
    const res = await request("/v1/settings/blocklist", {
      method: "PUT",
      body: { addresses: state.blockedSenders.filter((item) => item !== address) },
    });
    renderBlockList(res.blockedSenders || []);
    toast("已移出黑名单");
  } catch (err) {
    toast("移出黑名单失败: " + explain(err));
  }
}

export async function loadMailboxesView() {
  try {
    const res = await request("/v1/mailbox-history");
    const items = res.items || [];
    const tbody = document.querySelector("#mailboxes-tbody");
    if (!tbody) return;
    tbody.replaceChildren();
    rememberMailboxes(items);
    if (items.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 4;
      td.className = "muted";
      td.textContent = "还没有地址记录";
      tr.append(td);
      tbody.append(tr);
      return;
    }
    for (const item of items) {
      const tr = document.createElement("tr");
      const tdAddr = document.createElement("td");
      tdAddr.className = "mono-cell";
      tdAddr.textContent = `${item.localpart}@${item.domain}`;
      const tdName = document.createElement("td");
      tdName.textContent = item.displayName || "—";
      const tdNotes = document.createElement("td");
      tdNotes.className = "muted";
      tdNotes.textContent = item.notes || "—";
      const tdEdit = document.createElement("td");
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "btn-sm btn-ghost";
      edit.textContent = "编辑";
      edit.addEventListener("click", () => fillMailboxForm(item));
      tdEdit.append(edit);
      tr.append(tdAddr, tdName, tdNotes, tdEdit);
      tbody.append(tr);
    }
  } catch (err) {
    toast("地址列表读取失败: " + explain(err));
  }
}

export function fillMailboxForm(item) {
  const domain = document.querySelector("#mb-domain");
  const localpart = document.querySelector("#mb-localpart");
  const name = document.querySelector("#mb-name");
  const notes = document.querySelector("#mb-notes");
  if (domain) domain.value = item.domain || "";
  if (localpart) localpart.value = item.localpart || "";
  if (name) name.value = item.displayName || "";
  if (notes) notes.value = item.notes || "";
  name?.focus();
}

export async function saveMailbox() {
  try {
    await request("/v1/mailbox-history", {
      method: "POST",
      body: {
        domain: document.querySelector("#mb-domain").value,
        localpart: document.querySelector("#mb-localpart").value,
        notes: document.querySelector("#mb-notes").value,
        displayName: document.querySelector("#mb-name")?.value || "",
      },
    });
    toast("地址已保存");
    const form = document.querySelector("#mailbox-form");
    if (form) form.reset();
    await loadMailboxesView();
  } catch (err) {
    toast("保存地址失败: " + explain(err));
  }
}
