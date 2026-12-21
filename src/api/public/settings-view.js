// 设置中心主视图：分组侧栏导航、分页加载、资料概览与进程日志。
import { SETTING_SECTIONS } from "./constants.js";
import { state } from "./state.js";
import { navSettingsBtn, navUsersBtn } from "./dom.js";
import { request } from "./net.js";
import { explain, toast } from "./ui.js";
import {
  applyAppearance,
  labelName,
  loadMailboxesView,
  renderBlockList,
  renderNameEditors,
} from "./settings-names.js";
import { loadDkimSection, renderDomains } from "./settings-domains.js";
import {
  describeAi,
  describeChannels,
  renderAiEditors,
  renderNotify,
  renderPersonalNotify,
  syncAttemptSave,
  syncPromptSave,
} from "./settings-ai.js";
import { closeCreateUserView, closeUserDetail, loadUsersPage, renderMemberMailboxes } from "./users-view.js";
import { loadDlqJobs, syncSettingsDlqBadge } from "./dlq-view.js";

export function visibleSettingSections() {
  return SETTING_SECTIONS.filter((sec) => {
    if (sec.adminOnly && !state.isAdmin) return false;
    if (sec.memberOnly && state.isAdmin) return false;
    return true;
  });
}

export async function loadSettingsPage() {
  try {
    const settings = await request("/v1/settings");
    applyAppearance(settings);
    state.settingsDomains = Array.isArray(settings.acceptDomains) ? settings.acceptDomains.slice() : [];
    renderNameEditors(settings);
    renderBlockList(settings.blockedSenders || []);
    renderProfileFields();
    renderPersonalNotify(settings);

    const verEl = document.querySelector("#settings-version");
    if (verEl && settings.version) {
      state.appVersion = settings.version;
      verEl.textContent = `v${settings.version}`;
    }

    await loadMailboxesView();

    const lead = document.querySelector("#mailboxes-lead");
    if (lead) {
      lead.textContent = state.isAdmin
        ? "维护收件地址备注、发件人显示称呼与发件黑名单。"
        : "管理名下已分配邮箱的发件显示名称、发件人称呼与个人黑名单。";
    }

    if (!state.isAdmin) return;

    renderNotify(settings);
    renderDomains(settings.acceptDomains || []);
    const attempts = document.querySelector("#job-max-attempts");
    if (attempts) {
      attempts.value = String(settings.jobMaxAttempts ?? 5);
      state.attemptsBaseline = attempts.value;
      syncAttemptSave();
    }
    const aiLine = document.querySelector("#ai-status-line");
    if (aiLine) aiLine.textContent = describeAi(settings.ai);
    const channels = document.querySelector("#notify-channels");
    if (channels) channels.textContent = describeChannels(settings.channels);

    const promptsRes = await request("/v1/prompts");
    state.currentPromptId = promptsRes.defaultPromptId || "classify-v1";
    const detail = await request("/v1/prompts/" + encodeURIComponent(state.currentPromptId));
    const editor = document.querySelector("#prompt-editor");
    if (editor) {
      editor.value = detail.content || "";
      state.promptBaseline = editor.value;
      syncPromptSave();
    }
    await loadMachineLine();
    const enabled = document.querySelector("#ai-enabled");
    if (enabled) enabled.checked = settings.aiEnabled !== false;
    const thinking = document.querySelector("#ai-thinking");
    if (thinking) thinking.value = settings.aiThinking || "low";
    renderAiEditors(settings.aiChannels || {});
    await loadDkimSection();
  } catch (err) {
    toast(explain(err));
  }
}

export function renderProfileFields() {
  const nameInput = document.querySelector("#profile-display-name");
  const emailInput = document.querySelector("#profile-recovery-email");
  const accountLine = document.querySelector("#profile-account-line");
  if (nameInput) nameInput.value = state.displayName || "";
  if (emailInput) emailInput.value = state.recoveryEmail || "";
  if (accountLine) {
    const isOwner = state.sessionUserId === "owner";
    const roleText = isOwner ? "主管理员" : state.isAdmin ? "管理员" : "成员";
    const quotaText =
      !state.isAdmin && state.quotaSendPerDay != null
        ? ` · 今日发信 ${state.sentToday}/${state.quotaSendPerDay}`
        : "";
    accountLine.textContent = `当前账号 ${state.sessionUser || "-"} · ${roleText}${quotaText}`;
  }
}

export function renderSettingsNav() {
  if (!state.settingsOpen) return;
  const host = document.querySelector("#settings-nav");
  if (!host) return;
  const sections = visibleSettingSections();
  if (!sections.some((s) => s.id === state.currentSettingsSection)) {
    state.currentSettingsSection = sections[0]?.id || "account";
  }
  host.replaceChildren();

  const grouped = new Map();
  for (const sec of sections) {
    const key = sec.group || "常规";
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(sec);
  }

  for (const [groupName, items] of grouped) {
    const groupEl = document.createElement("div");
    groupEl.className = "settings-nav-group";
    const labelEl = document.createElement("div");
    labelEl.className = "settings-nav-label";
    labelEl.textContent = groupName;
    groupEl.append(labelEl);

    for (const sec of items) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "settings-nav-btn";
      button.dataset.section = sec.id;
      if (sec.id === state.currentSettingsSection) button.classList.add("selected");

      const text = document.createElement("span");
      text.textContent = sec.label;
      button.append(text);

      if (sec.id === "dlq") {
        const badge = document.createElement("span");
        badge.id = "settings-dlq-badge";
        badge.className = "nav-count-badge";
        badge.hidden = true;
        button.append(badge);
      }

      button.addEventListener("click", () => showSettingsSection(sec.id));
      groupEl.append(button);
    }
    host.append(groupEl);
  }
  syncSettingsDlqBadge();
}

export function showSettingsSection(id) {
  const allowed = visibleSettingSections().map((s) => s.id);
  const nextId = allowed.includes(id) ? id : allowed[0] || "account";
  state.currentSettingsSection = nextId;

  for (const page of document.querySelectorAll("#view-settings .settings-page")) {
    page.hidden = page.dataset.page !== nextId;
  }
  for (const button of document.querySelectorAll("#settings-nav .settings-nav-btn")) {
    const active = button.dataset.section === nextId;
    button.classList.toggle("selected", active);
    if (active) button.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }

  navUsersBtn?.classList.toggle("active", false);
  navSettingsBtn?.classList.toggle("active", state.settingsOpen);

  if (nextId !== "users") {
    closeCreateUserView();
    closeUserDetail();
  }
  if (state.isAdmin && nextId === "status") {
    void loadLogs();
    void loadMachineLine();
  }
  if (state.isAdmin && nextId === "domains") void loadDkimSection();
  if (state.isAdmin && nextId === "dlq") void loadDlqJobs(state.currentDlqScope);
  if (nextId === "people") void loadMailboxesView();
  if (nextId === "account") renderProfileFields();
  if (nextId === "my-mailboxes") renderMemberMailboxes();
  if (nextId === "users") void loadUsersPage();
}

export async function loadMachineLine() {
  if (!state.isAdmin) return;
  try {
    const health = await request("/healthz");
    const stats = await request("/v1/stats");
    const line = document.querySelector("#machine-line");
    const dbText = health.db === "ok" ? "SQLite 正常" : "数据库异常";
    if (line) line.textContent = `在线 · ${dbText}`;
    renderOverview(stats);
    renderTrend(Array.isArray(stats.daily) ? stats.daily : []);
  } catch (err) {
    const line = document.querySelector("#machine-line");
    if (line) line.textContent = explain(err);
  }
}

export function renderOverview(stats) {
  const host = document.querySelector("#stat-cards");
  if (!host) return;
  host.replaceChildren();
  const today = stats && stats.today ? stats.today : {};
  const total = stats && stats.total ? stats.total : {};
  host.append(statCard("今天", String(countMapSum(today)), ""));
  host.append(statCard("累计", String(countMapSum(total)), ""));
  const folded = {
    legit: (Number(today.legit) || 0) + (Number(today.gray) || 0),
    spam: Number(today.spam) || 0,
    phish: (Number(today.phish) || 0) + (Number(today.malware) || 0),
    "unsolicited-admin": Number(today["unsolicited-admin"]) || 0,
    unlabeled: Number(today.unlabeled) || 0,
  };
  const keys = ["legit", "unsolicited-admin", "spam", "phish", "unlabeled"];
  for (const key of keys) {
    const n = folded[key] || 0;
    if (n < 1) continue;
    const name = key === "unlabeled" ? "未分类" : labelName(key);
    const tone = key === "unlabeled" ? "" : key === "unsolicited-admin" ? "promo" : key;
    host.append(statCard(name, String(n), tone ? "stat-" + tone : ""));
  }
}

export function countMapSum(map) {
  return Object.values(map).reduce((acc, n) => acc + (typeof n === "number" ? n : 0), 0);
}

export function statCard(label, value, extra) {
  const card = document.createElement("div");
  card.className = extra ? "stat-card " + extra : "stat-card";
  const num = document.createElement("div");
  num.className = "stat-num";
  num.textContent = value;
  const desc = document.createElement("div");
  desc.className = "stat-desc";
  desc.textContent = label;
  card.append(num, desc);
  return card;
}

export function renderTrend(days) {
  const host = document.querySelector("#stat-trend");
  if (!host) return;
  host.replaceChildren();
  const max = Math.max(1, ...days.map((day) => day.total || 0));
  for (const day of days) {
    const col = document.createElement("div");
    col.className = "trend-col";
    const bar = document.createElement("div");
    bar.className = "trend-bar";
    const total = day.total || 0;
    bar.style.height = Math.max(2, Math.round((total / max) * 100)) + "%";
    const parts = Object.entries(day.labels || {})
      .filter(([, n]) => n > 0)
      .map(([key, n]) => `${labelName(key)} ${n}`);
    bar.title = `${day.day} 共 ${total} 封` + (parts.length ? " · " + parts.join("，") : "");
    const caption = document.createElement("span");
    caption.className = "trend-label";
    caption.textContent = String(day.day || "").slice(5);
    col.append(bar, caption);
    host.append(col);
  }
}

export async function loadLogs() {
  const view = document.querySelector("#log-view");
  if (!view || !state.isAdmin) return;
  try {
    const res = await request("/v1/logs");
    const lines = Array.isArray(res.lines) ? res.lines : [];
    view.replaceChildren();
    if (!lines.length) {
      view.textContent = "还没有记录";
      return;
    }
    for (const raw of lines) {
      if (typeof raw !== "string" || !raw) continue;
      view.append(renderLogRow(raw));
    }
    if (!view.childNodes.length) view.textContent = "还没有记录";
  } catch (err) {
    view.textContent = explain(err);
  }
}

function renderLogRow(raw) {
  const rec = parseLog(raw);
  const row = document.createElement("div");
  row.className = "log-row";
  const button = document.createElement("button");
  button.type = "button";
  button.className = `log-line log-${rec.level || "info"}`;
  const time = document.createElement("span");
  time.className = "log-time";
  time.textContent = localStamp(rec.time);
  const text = document.createElement("span");
  text.className = "log-text";
  text.textContent = speakLog(rec, raw);
  button.append(time, text);
  const rawEl = document.createElement("pre");
  rawEl.className = "log-raw";
  rawEl.hidden = true;
  rawEl.textContent = raw;
  button.addEventListener("click", () => {
    rawEl.hidden = !rawEl.hidden;
    button.setAttribute("aria-expanded", rawEl.hidden ? "false" : "true");
  });
  button.setAttribute("aria-expanded", "false");
  row.append(button, rawEl);
  return row;
}

function parseLog(raw) {
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === "object") return value;
  } catch {
    // Fall through to the raw line.
  }
  return { msg: raw, level: "info", time: "" };
}

function localStamp(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

/** Keep in step with speak() in src/log.ts. */
function speakLog(rec, raw) {
  if (!rec || typeof rec.msg !== "string") return raw;
  if (rec.msg === "http") {
    const ms = rec.ms != null ? ` in ${rec.ms}ms` : "";
    return `HTTP ${rec.err || "request"} returned ${rec.status ?? "?"}${ms}.`;
  }
  const head = rec.msg ? rec.msg.charAt(0).toUpperCase() + rec.msg.slice(1) : "Log";
  const parts = [];
  if (rec.msgId) parts.push(`message ${rec.msgId}`);
  if (rec.jobId) parts.push(`job ${rec.jobId}`);
  if (rec.status != null && rec.status !== "") parts.push(String(rec.status));
  if (rec.provider || rec.model) parts.push([rec.provider, rec.model].filter(Boolean).join("/"));
  if (rec.ms != null) parts.push(`${rec.ms}ms`);
  if (rec.fallback) parts.push("fallback");
  if (rec.key) parts.push(`key ${rec.key}`);
  if (rec.attempt != null) parts.push(`attempt ${rec.attempt}`);
  if (rec.err) parts.push(rec.err);
  if (!parts.length) return `${head}.`;
  return `${head}: ${parts.join(", ")}.`;
}
