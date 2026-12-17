// 收信域名与 DKIM 签名密钥管理。
import { state } from "./state.js";
import { request } from "./net.js";
import { askConfirm, copyText, explain, toast } from "./ui.js";
import { enqueueNames } from "./settings-names.js";

export function renderDomains(domains) {
  state.settingsDomains = Array.isArray(domains) ? domains.slice() : [];
  renderDomainCards();
}

export async function addDomain() {
  const input = document.querySelector("#domain-add");
  const domain = input ? input.value.trim() : "";
  if (!domain) return;
  const ok = await addDomainName(domain);
  if (ok && input) input.value = "";
}

export async function addDomainName(domain) {
  try {
    const res = await request("/v1/settings/domains", {
      method: "PUT",
      body: { domains: state.settingsDomains.concat([domain]) },
    });
    renderDomains(res.acceptDomains || []);
    toast("域名已添加");
    return true;
  } catch (err) {
    toast("添加域名失败: " + explain(err));
    return false;
  }
}

export async function removeDomain(domain) {
  if (state.settingsDomains.length <= 1) {
    toast("至少保留一个域名");
    return;
  }
  if (!(await askConfirm(`停止接收 ${domain}？`))) return;
  try {
    const res = await request("/v1/settings/domains", {
      method: "PUT",
      body: { domains: state.settingsDomains.filter((item) => item !== domain) },
    });
    const hadShortName = Boolean((state.domainShortNames[domain] || "").trim());
    delete state.domainShortNames[domain];
    renderDomains(res.acceptDomains || []);
    if (hadShortName) enqueueNames("已移除 " + domain);
    else toast("已移除 " + domain);
  } catch (err) {
    toast("移除域名失败: " + explain(err));
  }
}

export async function loadDkimSection() {
  if (!state.isAdmin) return;
  try {
    const keys = await request("/v1/dkim");
    state.dkimKeys = Array.isArray(keys.items) ? keys.items : [];
    state.dkimDomains = [...new Set(state.dkimKeys.map((k) => k.domain))];
    renderDkim(state.dkimKeys);
  } catch (err) {
    toast("读取发信设置失败: " + explain(err));
  }
}

export function renderDkim(keys) {
  if (Array.isArray(keys)) state.dkimKeys = keys;
  renderDomainCards();
}

export function renderDomainCards(options = {}) {
  const host = document.querySelector("#domain-cards");
  if (!host) return;
  const pending = new Map();
  if (!options.discardPending) {
    host.querySelectorAll('input[data-name-kind="domain"]').forEach((input) => {
      pending.set(input.dataset.nameKey, input.value);
    });
  }
  host.replaceChildren();
  const domains = new Set(state.settingsDomains);
  for (const key of state.dkimKeys) domains.add(key.domain);
  const ordered = [...domains].sort();
  if (ordered.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "还没有域名。";
    host.append(empty);
    return;
  }
  for (const domain of ordered) {
    const typed = pending.has(domain) ? pending.get(domain) : state.domainShortNames[domain] || "";
    const matches = state.dkimKeys.filter((key) => key.domain === domain);
    host.append(domainCard(domain, typed, matches));
  }
}

export function domainCard(domain, shortName, keys) {
  const card = document.createElement("div");
  card.className = "domain-card";
  const head = document.createElement("div");
  head.className = "domain-card-head";

  const titleWrap = document.createElement("div");
  titleWrap.className = "domain-title-wrap";
  const title = document.createElement("strong");
  title.className = "mono-cell";
  title.textContent = domain;
  titleWrap.append(title);

  if (keys.length === 0) {
    const warn = document.createElement("span");
    warn.className = "status-tag is-warn";
    warn.textContent = "未配 DKIM";
    titleWrap.append(warn);
  }

  head.append(titleWrap);

  const headActions = document.createElement("div");
  headActions.className = "step-actions";
  const accepting = state.settingsDomains.includes(domain);
  if (accepting) {
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "btn-sm btn-danger-ghost";
    remove.textContent = "停止收信";
    remove.addEventListener("click", () => void removeDomain(domain));
    headActions.append(remove);
  } else {
    const join = document.createElement("button");
    join.type = "button";
    join.className = "btn-sm";
    join.textContent = "开始收信";
    join.addEventListener("click", () => void addDomainName(domain));
    headActions.append(join);
  }
  head.append(headActions);
  card.append(head);

  if (accepting) {
    const row = document.createElement("label");
    row.className = "name-row";
    const caption = document.createElement("span");
    caption.className = "name-key";
    caption.textContent = "显示短名";
    const input = document.createElement("input");
    input.value = shortName || "";
    input.maxLength = 24;
    input.autocomplete = "off";
    input.placeholder = "可空，显示在地址旁";
    input.dataset.nameKey = domain;
    input.dataset.nameKind = "domain";
    input.dataset.savedValue = state.domainShortNames[domain] || "";
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        input.blur();
      }
    });
    input.addEventListener("change", () => {
      if (input.value.trim() === (input.dataset.savedValue || "")) return;
      enqueueNames("短名已保存");
    });
    row.append(caption, input);
    card.append(row);
  }
  fillDkim(card, domain, keys);
  return card;
}

export function fillDkim(card, domain, keys) {
  if (keys.length === 0) {
    const row = document.createElement("div");
    row.className = "domain-dkim-empty";
    const missing = document.createElement("span");
    missing.className = "muted";
    missing.textContent = "生成密钥并添加 DNS TXT 后，外发邮件自动签名。";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn-sm btn-accent-soft";
    button.textContent = "生成密钥";
    button.addEventListener("click", () => void generateDkim(domain));
    row.append(missing, button);
    card.append(row);
    return;
  }
  for (const key of keys) {
    const line = document.createElement("p");
    line.className = "muted mono-cell";
    line.textContent = `${key.dnsName || key.selector} · ${dkimAlgLabel(key.algorithm)}`;
    const details = document.createElement("details");
    details.className = "dkim-details";
    const summary = document.createElement("summary");
    summary.className = "dkim-summary";
    summary.textContent = "展开 DNS TXT 记录";
    const txt = document.createElement("div");
    txt.className = "dkim-txt";
    txt.textContent = key.txt;
    details.append(summary, txt);
    const actions = document.createElement("div");
    actions.className = "inline-row";
    actions.append(
      dkimButton("复制主机记录", () => void copyText(key.dnsName || key.selector)),
      dkimButton("复制 TXT", () => void copyText(key.txt)),
      dkimButton("重新生成", () => void generateDkim(domain, key.selector)),
      dkimButton("移除", () => void removeDkim(domain, key.selector), true),
    );
    card.append(line, details, actions);
  }
}

export function dkimButton(label, onClick, danger = false) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = danger ? "btn-sm btn-danger-ghost" : "btn-sm";
  button.textContent = label;
  button.addEventListener("click", onClick);
  return button;
}

export function selectedDkimAlg() {
  const select = document.querySelector("#dkim-alg");
  return select && select.value === "ed25519" ? "ed25519" : "rsa";
}

export function dkimAlgLabel(alg) {
  return alg === "ed25519" ? "Ed25519" : "RSA 2048";
}

export async function generateDkim(domain, selector) {
  const name = (selector || "mail").trim().toLowerCase();
  const algorithm = selectedDkimAlg();
  const exists = state.dkimKeys.some((key) => key.domain === domain && key.selector === name);
  if (exists && !(await askConfirm("重新生成后，原来的 DNS 记录要换成新的。"))) return;
  try {
    const body = selector ? { domain, selector: name, algorithm } : { domain, algorithm };
    await request("/v1/dkim", { method: "POST", body });
    const extra = document.querySelector("#dkim-domain");
    if (extra && extra.value.trim().toLowerCase() === domain) extra.value = "";
    toast("密钥已生成");
    await loadDkimSection();
  } catch (err) {
    toast("生成密钥失败: " + explain(err));
  }
}

export async function removeDkim(domain, selector) {
  if (!(await askConfirm("移除这把密钥？之后发出的信不再签名。"))) return;
  try {
    await request("/v1/dkim/remove", { method: "POST", body: { domain, selector } });
    toast("密钥已移除");
    await loadDkimSection();
  } catch (err) {
    toast("移除密钥失败: " + explain(err));
  }
}
