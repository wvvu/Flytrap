// AI 模型通道、密钥测活、提示词、提醒推送与队列重试上限。
import { LABELS } from "./constants.js";
import { state } from "./state.js";
import { request } from "./net.js";
import { explain, toast } from "./ui.js";
import { labelName } from "./settings-names.js";

export function describeAi(ai) {
  if (!ai || ai.classifier === "fake" || !ai.model) return "尚未配置模型。提示词会在模型可用后用于新邮件。";
  const proto = ai.classifier === "gemini" ? "Gemini" : "OpenAI 兼容";
  const keys = Number(ai.keyCount) === 1 ? "1 个密钥可用" : `${ai.keyCount || 0} 个密钥可用`;
  const extra = Number(ai.channelCount) > 1 ? `（共 ${ai.channelCount} 条通道）` : "";
  return `${proto} · ${ai.model} · ${keys}${extra}`;
}

export function describeChannels(channels) {
  const list = Array.isArray(channels) ? channels : [];
  if (list.length === 0) return "未配置全局推送通道";
  return "推送到 " + list.join("、");
}

export function renderNotify(settings) {
  const host = document.querySelector("#notify-labels");
  if (!host) return;
  host.replaceChildren();
  const selected = new Set(settings.notifyLabels || []);
  for (const label of LABELS) {
    const wrap = document.createElement("label");
    wrap.className = "chk";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = label;
    input.checked = selected.has(label);
    input.addEventListener("change", syncNotifySave);
    const text = document.createElement("span");
    text.textContent = labelName(label);
    wrap.append(input, text);
    host.append(wrap);
  }
  const confidence = document.querySelector("#notify-confidence");
  if (confidence) confidence.value = String(settings.notifyMinConfidence ?? 0.6);
  state.notifyBaseline = notifySnapshot();
  syncNotifySave();
}

export function notifySnapshot() {
  const labels = [];
  document.querySelectorAll("#notify-labels input").forEach((input) => {
    if (input.checked) labels.push(input.value);
  });
  const confidence = document.querySelector("#notify-confidence");
  return JSON.stringify({ labels, confidence: confidence ? confidence.value.trim() : "" });
}

export function syncNotifySave() {
  const button = document.querySelector("#btn-save-notify");
  if (button) button.disabled = notifySnapshot() === state.notifyBaseline;
}

export async function saveNotifySettings() {
  const confidence = Number(document.querySelector("#notify-confidence")?.value);
  const labels = [];
  document.querySelectorAll("#notify-labels input").forEach((input) => {
    if (input.checked) labels.push(input.value);
  });
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    toast("置信度要在 0 到 1 之间");
    return;
  }
  try {
    await request("/v1/settings/notify", { method: "PUT", body: { labels, minConfidence: confidence } });
    state.notifyBaseline = notifySnapshot();
    syncNotifySave();
    toast("提醒已保存");
  } catch (err) {
    toast("保存提醒失败: " + explain(err));
  }
}

export function renderPersonalNotify(settings) {
  const personal = settings && settings.personalNotify ? settings.personalNotify : {};
  const host = document.querySelector("#personal-notify-labels");
  if (!host) return;
  host.replaceChildren();
  const selected = new Set(personal.notifyLabels || ["legit"]);
  for (const label of LABELS) {
    const wrap = document.createElement("label");
    wrap.className = "chk";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = label;
    input.checked = selected.has(label);
    input.addEventListener("change", syncPersonalNotifySave);
    const text = document.createElement("span");
    text.textContent = labelName(label);
    wrap.append(input, text);
    host.append(wrap);
  }
  const confidence = document.querySelector("#personal-notify-confidence");
  if (confidence) confidence.value = String(personal.notifyMinConfidence ?? 0.6);
  const webhook = document.querySelector("#personal-webhook-url");
  if (webhook) webhook.value = personal.notifyWebhookUrl || "";
  const format = document.querySelector("#personal-webhook-format");
  if (format) format.value = personal.notifyWebhookFormat || "auto";
  const bearer = document.querySelector("#personal-webhook-bearer");
  if (bearer) {
    bearer.value = "";
    bearer.placeholder = personal.notifyWebhookBearerSet ? "已保存，留空保持不变" : "可选；留空不修改";
  }
  state.personalNotifyBaseline = personalNotifySnapshot();
  syncPersonalNotifySave();
}

export function personalNotifySnapshot() {
  const labels = [];
  document.querySelectorAll("#personal-notify-labels input").forEach((input) => {
    if (input.checked) labels.push(input.value);
  });
  const confidence = document.querySelector("#personal-notify-confidence");
  const webhook = document.querySelector("#personal-webhook-url");
  const format = document.querySelector("#personal-webhook-format");
  const bearer = document.querySelector("#personal-webhook-bearer");
  return JSON.stringify({
    labels,
    confidence: confidence ? confidence.value.trim() : "",
    webhookUrl: webhook ? webhook.value.trim() : "",
    webhookFormat: format ? format.value : "auto",
    webhookBearer: bearer ? bearer.value : "",
  });
}

export function syncPersonalNotifySave() {
  const button = document.querySelector("#btn-save-personal-notify");
  if (button) button.disabled = personalNotifySnapshot() === state.personalNotifyBaseline;
}

export async function savePersonalNotifySettings() {
  const confidence = Number(document.querySelector("#personal-notify-confidence")?.value);
  const labels = [];
  document.querySelectorAll("#personal-notify-labels input").forEach((input) => {
    if (input.checked) labels.push(input.value);
  });
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    toast("置信度要在 0 到 1 之间");
    return;
  }
  const webhookUrl = document.querySelector("#personal-webhook-url")?.value.trim() || "";
  const webhookFormat = document.querySelector("#personal-webhook-format")?.value || "auto";
  const bearer = document.querySelector("#personal-webhook-bearer")?.value.trim() || "";
  const body = { labels, minConfidence: confidence, webhookUrl, webhookFormat };
  if (bearer) body.webhookBearer = bearer;
  try {
    const saved = await request("/v1/settings/notify/personal", { method: "PUT", body });
    const bearerInput = document.querySelector("#personal-webhook-bearer");
    if (bearerInput) {
      bearerInput.value = "";
      bearerInput.placeholder = saved && saved.notifyWebhookBearerSet ? "已保存，留空保持不变" : "可选；留空不修改";
    }
    state.personalNotifyBaseline = personalNotifySnapshot();
    syncPersonalNotifySave();
    toast("个人提醒已保存");
  } catch (err) {
    toast("保存个人提醒失败: " + explain(err));
  }
}

export function syncPromptSave() {
  const editor = document.querySelector("#prompt-editor");
  const button = document.querySelector("#btn-save-prompt");
  if (button) button.disabled = !editor || editor.value === state.promptBaseline;
}

export async function saveCurrentPrompt() {
  const editor = document.querySelector("#prompt-editor");
  try {
    await request("/v1/prompts/" + encodeURIComponent(state.currentPromptId), {
      method: "PUT",
      body: { content: editor ? editor.value : "" },
    });
    state.promptBaseline = editor ? editor.value : "";
    syncPromptSave();
    toast("提示词已保存，新邮件将按此分类");
  } catch (err) {
    toast("保存提示词失败: " + explain(err));
  }
}

export function syncAttemptSave() {
  const input = document.querySelector("#job-max-attempts");
  const button = document.querySelector("#btn-save-attempts");
  if (button) button.disabled = !input || input.value.trim() === state.attemptsBaseline;
}

export async function saveAttemptSettings() {
  const raw = document.querySelector("#job-max-attempts")?.value.trim() || "";
  const maxAttempts = Number(raw);
  if (!/^\d+$/.test(raw) || maxAttempts < 1 || maxAttempts > 20) {
    toast("次数要是 1 到 20 的整数");
    return;
  }
  try {
    await request("/v1/settings/jobs", { method: "PUT", body: { maxAttempts } });
    state.attemptsBaseline = String(maxAttempts);
    syncAttemptSave();
    toast("队列重试上限已保存");
  } catch (err) {
    toast("保存失败: " + explain(err));
  }
}

let lastSavedAi = null;

export function renderAiEditors(aiChannels) {
  const list = Array.isArray(aiChannels) ? aiChannels : Array.isArray(aiChannels?.channels) ? aiChannels.channels : [];
  state.aiChannels = list.map((ch) => ({
    id: ch.id || "",
    provider: ch.provider === "openai-compat" ? "openai-compat" : "gemini",
    baseUrl: ch.baseUrl || "",
    model: ch.model || "",
    keys: (Array.isArray(ch.keys) ? ch.keys : []).map((k) => ({
      id: k.id,
      tail: k.tail || "",
    })),
  }));
  paintAiEditors();
  rememberAiControls();
  lastSavedAi = captureAi();
}

export function rememberAiControls() {
  const thinking = document.querySelector("#ai-thinking");
  if (thinking) thinking.dataset.prev = thinking.value;
}

export function captureAi() {
  const enabled = document.querySelector("#ai-enabled");
  const thinking = document.querySelector("#ai-thinking");
  return {
    channels: state.aiChannels.map((ch) => ({
      id: ch.id,
      provider: ch.provider,
      baseUrl: ch.baseUrl,
      model: ch.model,
      keys: ch.keys.map((row) => ({ id: row.id, tail: row.tail, secret: row.secret })),
    })),
    enabled: enabled ? enabled.checked : true,
    thinking: thinking ? thinking.value : "low",
  };
}

export function restoreAi(snapshot) {
  state.aiChannels = snapshot.channels.map((ch) => ({
    id: ch.id,
    provider: ch.provider,
    baseUrl: ch.baseUrl,
    model: ch.model,
    keys: ch.keys.map((row) => ({ id: row.id, tail: row.tail, secret: row.secret })),
  }));
  const enabled = document.querySelector("#ai-enabled");
  const thinking = document.querySelector("#ai-thinking");
  if (enabled) enabled.checked = snapshot.enabled;
  if (thinking) thinking.value = snapshot.thinking;
  paintAiEditors();
  rememberAiControls();
}

export function aiPayload() {
  const enabled = document.querySelector("#ai-enabled");
  const thinking = document.querySelector("#ai-thinking");
  return {
    channels: state.aiChannels.map((ch) => ({
      ...(ch.id ? { id: ch.id } : {}),
      provider: ch.provider,
      baseUrl: (ch.baseUrl || "").trim(),
      model: (ch.model || "").trim(),
      keys: ch.keys.map((row) => (row.secret ? { secret: row.secret } : { id: row.id })),
    })),
    enabled: enabled ? enabled.checked : true,
    thinking: thinking ? thinking.value : "low",
  };
}

export function enqueueAi(apply, message, options = {}) {
  state.aiJob = state.aiJob.then(() => applyAndSaveAi(apply, message, options)).catch(() => {});
}

export function aiStateKey(snapshot) {
  return JSON.stringify({
    channels: snapshot.channels.map((ch) => ({
      id: ch.id || "",
      provider: ch.provider,
      baseUrl: (ch.baseUrl || "").trim(),
      model: (ch.model || "").trim(),
      keys: ch.keys.map((row) => ({ id: row.id || "", tail: row.tail || "", secret: row.secret || "" })),
    })),
    enabled: snapshot.enabled,
    thinking: snapshot.thinking,
  });
}

export async function applyAndSaveAi(apply, message, options = {}) {
  const prev = captureAi();
  const rollback = lastSavedAi || prev;
  try {
    apply();
    if (!options.force && aiStateKey(captureAi()) === aiStateKey(prev)) return;
    if (!options.deferRender) paintAiEditors();
    const saved = await request("/v1/settings/ai", { method: "PUT", body: aiPayload() });
    const enabled = document.querySelector("#ai-enabled");
    const thinking = document.querySelector("#ai-thinking");
    if (enabled) enabled.checked = saved.aiEnabled !== false;
    if (thinking && saved.aiThinking) thinking.value = saved.aiThinking;
    renderAiEditors(saved.aiChannels || {});
    if (message) toast(message);
  } catch (err) {
    restoreAi(rollback);
    toast("保存模型失败: " + explain(err));
    return;
  }
  try {
    const status = await request("/v1/ai/status");
    const aiLine = document.querySelector("#ai-status-line");
    const enabledNow = document.querySelector("#ai-enabled");
    if (aiLine) aiLine.textContent = enabledNow && !enabledNow.checked ? "分拣已关" : describeAi(status);
  } catch {
    // 下次打开刷新
  }
}

export function paintAiEditors() {
  const host = document.querySelector("#channel-list");
  if (!host) return;
  host.replaceChildren();
  if (state.aiChannels.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "还没有通道。点右上角「添加通道」配置 Gemini 或 OpenAI 兼容接口。";
    host.append(empty);
    return;
  }
  state.aiChannels.forEach((ch, index) => {
    host.append(buildChannelCard(ch, index, state.aiChannels.length));
  });
}

function buildChannelCard(ch, index, total) {
  const card = document.createElement("div");
  card.className = "channel-card";

  const head = document.createElement("div");
  head.className = "channel-card-head";

  const titleGroup = document.createElement("div");
  titleGroup.className = "channel-title-group";

  const badge = document.createElement("span");
  badge.className = "role-pill" + (index === 0 ? " is-admin" : "");
  badge.textContent = index === 0 ? "#1 主用" : `#${index + 1} 备用`;

  const providerSel = document.createElement("select");
  providerSel.className = "channel-provider-select";
  const optGem = document.createElement("option");
  optGem.value = "gemini";
  optGem.textContent = "Gemini 原生";
  const optOai = document.createElement("option");
  optOai.value = "openai-compat";
  optOai.textContent = "OpenAI 兼容";
  providerSel.append(optGem, optOai);
  providerSel.value = ch.provider;
  providerSel.addEventListener("change", () => {
    const nextProvider = providerSel.value === "openai-compat" ? "openai-compat" : "gemini";
    enqueueAi(() => {
      ch.provider = nextProvider;
    }, "通道协议已更新", { force: true });
  });
  titleGroup.append(badge, providerSel);

  const headActions = document.createElement("div");
  headActions.className = "step-actions";
  headActions.append(
    channelCtrlBtn("上移", index === 0, () => moveChannel(index, -1)),
    channelCtrlBtn("下移", index === total - 1, () => moveChannel(index, 1)),
    channelCtrlBtn("移除", false, () => removeChannel(index), true),
  );
  head.append(titleGroup, headActions);

  const modelRow = document.createElement("label");
  modelRow.className = "name-row channel-field";
  const modelKey = document.createElement("span");
  modelKey.className = "name-key";
  modelKey.textContent = "模型";
  const modelInput = document.createElement("input");
  modelInput.value = ch.model || "";
  modelInput.maxLength = 80;
  modelInput.autocomplete = "off";
  modelInput.placeholder = ch.provider === "gemini" ? "例如 gemini-flash-lite-latest" : "例如 deepseek-chat 或 gpt-4o-mini";
  modelInput.addEventListener("input", () => {
    ch.model = modelInput.value;
  });
  modelInput.addEventListener("change", () => {
    const val = modelInput.value.trim();
    if (val && !/^[A-Za-z0-9._:@/-]{1,80}$/.test(val)) {
      toast("模型名称无效");
      const savedCh = (ch.id ? lastSavedAi?.channels?.find((item) => item.id === ch.id) : null) || lastSavedAi?.channels?.[index];
      const reverted = savedCh?.model || "";
      ch.model = reverted;
      modelInput.value = reverted;
      return;
    }
    enqueueAi(() => {
      ch.model = val;
    }, "模型已保存", { force: true });
  });
  modelRow.append(modelKey, modelInput);

  const urlRow = document.createElement("label");
  urlRow.className = "name-row channel-field";
  const urlKey = document.createElement("span");
  urlKey.className = "name-key";
  urlKey.textContent = "接口地址";
  const urlInput = document.createElement("input");
  urlInput.value = ch.baseUrl || "";
  urlInput.maxLength = 300;
  urlInput.autocomplete = "off";
  urlInput.placeholder = ch.provider === "openai-compat" ? "必填，如 https://api.deepseek.com/v1" : "可选，留空默认 Google 官方接口";
  urlInput.addEventListener("input", () => {
    ch.baseUrl = urlInput.value;
  });
  urlInput.addEventListener("change", () => {
    const val = urlInput.value.trim();
    enqueueAi(() => {
      ch.baseUrl = val;
    }, "接口地址已保存", { force: true });
  });
  urlRow.append(urlKey, urlInput);

  const keysTitle = document.createElement("span");
  keysTitle.className = "channel-keys-label";
  keysTitle.textContent = "密钥";

  const keyList = document.createElement("div");
  keyList.className = "name-list";
  if (ch.keys.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "尚未添加密钥。";
    keyList.append(empty);
  } else {
    ch.keys.forEach((row, kIdx) => {
      keyList.append(keyOrderRow(ch, row, kIdx, ch.keys.length));
    });
  }

  const addKeyWrap = document.createElement("div");
  addKeyWrap.className = "inline-row";
  const keyInput = document.createElement("input");
  keyInput.type = "password";
  keyInput.placeholder = "添加该通道密钥";
  keyInput.maxLength = 512;
  keyInput.autocomplete = "off";
  const addBtn = document.createElement("button");
  addBtn.type = "button";
  addBtn.className = "btn-sm btn-accent-soft";
  addBtn.textContent = "添加";
  const submitKey = () => addChannelKey(ch, keyInput);
  addBtn.addEventListener("click", submitKey);
  keyInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      submitKey();
    }
  });
  addKeyWrap.append(keyInput, addBtn);

  card.append(head, modelRow, urlRow, keysTitle, keyList, addKeyWrap);
  return card;
}

function channelCtrlBtn(label, disabled, onClick, danger = false) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = danger ? "btn-sm btn-danger-ghost" : "btn-sm";
  btn.textContent = label;
  btn.disabled = disabled;
  btn.addEventListener("click", onClick);
  return btn;
}

export function maskKey(tail) {
  return tail ? `····${tail}` : "已保存";
}

function formatProbeErrorBadge(error) {
  const text = String(error || "").trim();
  if (!text) return "连接失败";
  const httpMatch = /\bHTTP\s+(\d{3})\b/i.exec(text);
  if (httpMatch) return `HTTP ${httpMatch[1]}`;
  if (/请先填写|Base URL|模型名称/i.test(text)) return "配置有误";
  return "连接失败";
}

function keyOrderRow(ch, keyRow, index, total) {
  const row = document.createElement("div");
  row.className = "name-row order-row";
  const text = document.createElement("input");
  text.value = maskKey(keyRow.tail);
  text.readOnly = true;
  text.className = "mono-cell";
  const actions = document.createElement("div");
  actions.className = "step-actions";

  if (keyRow.id) {
    const badge = document.createElement("span");
    badge.className = "probe-badge";
    const prev = state.keyProbeResults.get(keyRow.id);
    if (prev) {
      badge.classList.add(prev.ok ? "ok" : "err");
      badge.textContent = prev.ok ? `可用 · ${prev.latencyMs}ms` : formatProbeErrorBadge(prev.error);
      if (prev.error) badge.title = prev.error;
    } else {
      badge.hidden = true;
    }

    const probeBtn = document.createElement("button");
    probeBtn.type = "button";
    probeBtn.className = "btn-sm";
    probeBtn.textContent = "试";
    probeBtn.title = "在服务端向该通道模型发送一次极短探针测试";
    probeBtn.addEventListener("click", () => void testSavedAiKey(ch, keyRow.id, probeBtn, badge));
    actions.append(badge, probeBtn);
  }

  actions.append(
    channelCtrlBtn("上移", index === 0, () => moveChannelKey(ch, index, -1)),
    channelCtrlBtn("下移", index === total - 1, () => moveChannelKey(ch, index, 1)),
    channelCtrlBtn("移除", false, () => removeChannelKey(ch, index), true),
  );
  row.append(text, actions);
  return row;
}

export async function testSavedAiKey(ch, keyId, button, badge) {
  button.disabled = true;
  button.textContent = "测…";
  badge.hidden = false;
  badge.className = "probe-badge";
  badge.textContent = "连接中";
  try {
    await state.aiJob;
    const body = {
      id: keyId,
      provider: ch.provider,
      baseUrl: (ch.baseUrl || "").trim(),
      model: (ch.model || "").trim(),
    };
    if (ch.id && !ch.id.startsWith("legacy:") && !ch.id.startsWith("env:")) {
      body.channelId = ch.id;
    }
    const res = await request("/v1/settings/ai/test-key", { method: "POST", body });
    state.keyProbeResults.set(keyId, res);
    if (res.ok) {
      badge.className = "probe-badge ok";
      badge.textContent = `可用 · ${res.latencyMs}ms`;
      badge.title = `${res.model} (${res.latencyMs}ms)`;
      toast(`密钥可用 · ${res.model} (${res.latencyMs}ms)`);
    } else {
      badge.className = "probe-badge err";
      badge.textContent = formatProbeErrorBadge(res.error);
      badge.title = res.error || "连接失败";
      toast("密钥测试未通过: " + (res.error || "连接失败"));
    }
  } catch (err) {
    badge.className = "probe-badge err";
    badge.textContent = "请求异常";
    toast("测试失败: " + explain(err));
  } finally {
    button.disabled = false;
    button.textContent = "试";
  }
}

export function addChannelCard() {
  if (state.aiChannels.length >= 8) {
    toast("最多配置 8 条通道");
    return;
  }
  const hasGemini = state.aiChannels.some((ch) => ch.provider === "gemini");
  const nextProvider = hasGemini ? "openai-compat" : "gemini";
  enqueueAi(() => {
    state.aiChannels.push({
      id: "",
      provider: nextProvider,
      baseUrl: "",
      model: "",
      keys: [],
    });
  }, "通道已添加", { force: true });
}

function moveChannel(index, delta) {
  const next = index + delta;
  if (next < 0 || next >= state.aiChannels.length) return;
  enqueueAi(() => {
    if (index < 0 || next >= state.aiChannels.length) return;
    const [item] = state.aiChannels.splice(index, 1);
    state.aiChannels.splice(next, 0, item);
  }, "通道顺序已保存", { force: true });
}

function removeChannel(index) {
  if (index < 0 || index >= state.aiChannels.length) return;
  enqueueAi(() => {
    state.aiChannels.splice(index, 1);
  }, "通道已移除", { force: true });
}

function moveChannelKey(ch, index, delta) {
  const next = index + delta;
  if (next < 0 || next >= ch.keys.length) return;
  enqueueAi(() => {
    if (index < 0 || next >= ch.keys.length) return;
    const [item] = ch.keys.splice(index, 1);
    ch.keys.splice(next, 0, item);
  }, "密钥顺序已保存", { force: true });
}

function removeChannelKey(ch, index) {
  if (index < 0 || index >= ch.keys.length) return;
  enqueueAi(() => {
    ch.keys.splice(index, 1);
  }, "密钥已移除", { force: true });
}

function addChannelKey(ch, input) {
  const secret = input ? input.value.trim() : "";
  if (!secret) {
    toast("请输入密钥");
    return;
  }
  if (secret.length < 8 || secret.length > 512 || /\s/.test(secret)) {
    toast("密钥无效");
    return;
  }
  const tail = secret.length >= 12 ? secret.slice(-4) : "";
  if (input) input.value = "";
  enqueueAi(() => {
    ch.keys.push({ secret, tail });
  }, "密钥已添加", { force: true });
}
