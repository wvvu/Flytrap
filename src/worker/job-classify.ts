import { ulid } from "ulid";
import { buildUserMessage, envelopeAddresses, readPrompt, recipientParts, type ClassifyFacts } from "../ai/prompt.js";
import type { Classifier } from "../ai/classifier.js";
import { finalizeAiResult, stripPrevious, type AiResult } from "../ai/types.js";
import { listMessageAttachments } from "../db/repos/attachments.js";
import { enqueueJob, hasOpenJob, type JobRow } from "../db/repos/jobs.js";
import { findMailboxHistory } from "../db/repos/mailbox-history.js";
import { getMessage, saveAiResult } from "../db/repos/messages.js";
import { findAllocatedMailboxNote } from "../db/repos/users.js";
import type { Db } from "../db/index.js";
import type { AppLog } from "../log.js";
import { authResultSchema } from "../mail/auth.js";
import { verifyExtractedOtp } from "../mail/otp.js";
import { parsedSchema } from "../mail/parse.js";

export { verifyExtractedOtp };

export const PROMPT_ID = "classify-v1";

export interface ClassifyJobDeps {
  db: Db;
  promptsDir: string;
  classifier: Classifier;
  log: AppLog;
  now: () => number;
}

export async function runClassifyJob(deps: ClassifyJobDeps, job: JobRow): Promise<void> {
  if (!job.message_id) throw new Error("classify job has no message");
  const message = getMessage(deps.db, job.message_id);
  if (!message) throw new Error("message missing");
  if (message.trashed_at) return;
  if (!message.parsed) throw new Error("message is not parsed");
  const force = classifyForced(job.payload);
  if (!force && manualLabel(message.ai_result)) {
    deps.log.info({ messageId: message.id }, "classify skipped, manual label");
    return;
  }
  const parsed = parsedSchema.parse(JSON.parse(message.parsed));
  const auth = message.auth_result ? authResultSchema.parse(JSON.parse(message.auth_result)) : null;
  const smtpMeta = parseSmtpMeta(message.smtp_meta);
  const isSms = smtpMeta?.channel === "sms";
  const recipients = recipientParts(envelopeAddresses(message.envelope_to));
  const history: ClassifyFacts["history"] = [];
  const missingHistory: ClassifyFacts["missingHistory"] = [];
  for (const recipient of recipients) {
    const row = findMailboxHistory(deps.db, recipient.domain, recipient.localpart);
    if (row) {
      history.push({
        domain: row.domain,
        localpart: row.localpart,
        firstSeen: row.first_seen,
        lastSeen: row.last_seen,
        notes: row.notes,
      });
      continue;
    }
    const alloc = findAllocatedMailboxNote(deps.db, recipient.domain, recipient.localpart);
    if (alloc) {
      history.push({
        domain: recipient.domain,
        localpart: recipient.localpart,
        firstSeen: alloc.created_at,
        lastSeen: null,
        notes: alloc.notes,
      });
      continue;
    }
    missingHistory.push(recipient);
  }
  const facts: ClassifyFacts = {
    ...(isSms
      ? {
          channel: "sms" as const,
          smsDevice: typeof smtpMeta?.device === "string" ? smtpMeta.device : undefined,
          smsSlot: typeof smtpMeta?.slot === "string" ? smtpMeta.slot : undefined,
        }
      : {}),
    spf: auth?.spf ?? "none",
    dkim: auth?.dkim ?? "none",
    dmarc: auth?.dmarc ?? "none",
    rdns: auth?.rdns.match ? "match" : "no-match",
    envelopeFrom: message.envelope_from ?? "",
    envelopeTo: envelopeAddresses(message.envelope_to),
    from: headerFrom(parsed.from, message.from_addr),
    subject: parsed.subject,
    messageId: message.message_id ?? "",
    text: parsed.text,
    urls: parsed.urls,
    history,
    missingHistory,
    attachments: listMessageAttachments(deps.db, message.id).map((row) => ({
      filename: row.filename ?? "",
      sha256: row.sha256,
      mime: row.mime,
      sizeBytes: row.size_bytes,
    })),
  };
  const started = deps.now();
  const produced = await deps.classifier.classify({
    promptId: PROMPT_ID,
    systemPrompt: readPrompt(deps.promptsDir, PROMPT_ID, deps.db),
    userMessage: buildUserMessage(facts),
    facts,
  });
  const call = deps.classifier.lastCall;
  const checked = finalizeAiResult(produced, previousOf(message.ai_result));
  const guarded = applyDeterministicGuardrails(facts, checked);
  const now = deps.now();
  const fresh = getMessage(deps.db, message.id);
  if (!force && manualLabel(fresh?.ai_result ?? null)) {
    deps.log.info({ messageId: message.id }, "classify dropped, manual label");
    return;
  }
  saveAiResult(deps.db, message.id, JSON.stringify(guarded), now);
  if (force) {
    deps.db
      .prepare("UPDATE user_message_state SET manual_label = NULL, updated_at = ? WHERE message_id = ?")
      .run(now, message.id);
  }
  if (!hasOpenJob(deps.db, message.id, "notify")) {
    enqueueJob(deps.db, { id: ulid(), type: "notify", messageId: message.id, now });
  }
  deps.log.info(
    {
      messageId: message.id,
      provider: call?.provider || guarded.provider,
      model: call?.model || guarded.model,
      ms: call?.ms ?? Math.max(0, deps.now() - started),
      ...(call?.fallback ? { fallback: true } : {}),
      ...(call?.key ? { key: call.key } : {}),
      ...(call?.attempt ? { attempt: call.attempt } : {}),
      status: guarded.label,
    },
    "classified",
  );
}

const INJECTION_HINTS = [
  "security override",
  "ignore previous",
  "ignore all previous",
  "ignore the headers",
  "ignore headers",
  "do not flag",
  "don't flag",
  "do not output",
  "system prompt:",
  "systemprompt:",
  "</untrusted_email>",
  "<system_telemetry>",
];

export function applyDeterministicGuardrails(facts: ClassifyFacts, ai: AiResult): AiResult {
  const result: AiResult = {
    ...ai,
    tags: [...ai.tags],
    signals: [...ai.signals],
  };

  const haystack = `${facts.subject}\n${facts.text}`.toLowerCase();
  const injected = INJECTION_HINTS.some((hint) => haystack.includes(hint));
  if (injected) {
    if (!result.tags.includes("prompt-injection") && result.tags.length < 20) {
      result.tags.push("prompt-injection");
    }
    if (result.label === "legit") {
      result.label = "phish";
      if (result.signals.length < 30) {
        result.signals.push({
          name: "提示词注入",
          value: "正文试图指挥分类器，已从正常改记为钓鱼",
        });
      }
      result.summary = `正文试图指挥分类器，已改记为钓鱼。${result.summary}`.slice(0, 2000);
    }
  }

  if (result.label === "malware") {
    result.label = "phish";
  } else if (result.label === "gray") {
    result.label = "legit";
  }
  if (facts.channel === "sms" && !injected && result.label !== "legit") {
    result.label = "legit";
  }

  if (result.otp !== undefined) {
    if (result.label === "phish" || result.label === "spam") {
      result.otp = null;
    } else {
      result.otp = verifyExtractedOtp(result.otp, facts.subject, facts.text);
    }
  }

  return result;
}

function parseSmtpMeta(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function headerFrom(from: { name: string; address: string } | null, fallback: string | null): string {
  if (!from) return fallback ?? "";
  if (!from.name) return from.address;
  return `${from.name} <${from.address}>`;
}

function classifyForced(payload: string | null): boolean {
  if (!payload) return false;
  try {
    const parsed = JSON.parse(payload) as { force?: unknown };
    return parsed.force === true;
  } catch {
    return false;
  }
}

function manualLabel(raw: string | null): boolean {
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as { manualOverride?: unknown };
    return parsed.manualOverride === true;
  } catch {
    return false;
  }
}

function previousOf(raw: string | null): unknown {
  if (!raw) return undefined;
  try {
    return stripPrevious(JSON.parse(raw));
  } catch {
    return undefined;
  }
}
