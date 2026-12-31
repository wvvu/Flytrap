import { notifyPayload, type Notifier, type NotifyInput } from "./types.js";
import { type HostLookup, postPinnedWebhook, resolvePublicAddresses, validateWebhookUrl } from "./url-guard.js";

export function createWebhookNotifier(options: {
  url: string;
  bearer?: string | undefined;
  fetchImpl?: typeof fetch;
  lookup?: HostLookup;
  timeoutMs?: number;
  blockPrivate?: boolean;
}): Notifier {
  const timeoutMs = options.timeoutMs ?? 10_000;
  return {
    id: "webhook",
    async notify(input: NotifyInput) {
      try {
        const targetUrl = options.blockPrivate
          ? validateWebhookUrl(options.url, { blockPrivate: true })
          : options.url;
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (options.bearer) headers.authorization = `Bearer ${options.bearer}`;
        const body = JSON.stringify(notifyPayload(input));

        if (options.blockPrivate && !options.fetchImpl) {
          const { status } = await postPinnedWebhook({
            url: targetUrl,
            headers,
            body,
            timeoutMs,
            lookup: options.lookup,
          });
          if (status < 200 || status >= 300) throw new Error(`webhook ${status}`);
          return;
        }

        if (options.blockPrivate && options.lookup) {
          await resolvePublicAddresses(new URL(targetUrl).hostname, options.lookup);
        }
        const fetchImpl = options.fetchImpl ?? fetch;
        const init: RequestInit = {
          method: "POST",
          headers,
          body,
          signal: AbortSignal.timeout(timeoutMs),
        };
        if (options.blockPrivate) init.redirect = "error";
        const response = await fetchImpl(targetUrl, init);
        if (!response.ok) throw new Error(`webhook ${response.status}`);
      } catch (err) {
        if (
          err instanceof Error &&
          (err.message.startsWith("webhook ") ||
            err.message === "forbidden webhook url" ||
            err.message === "invalid webhook url")
        ) {
          throw err;
        }
        throw new Error("webhook request failed");
      }
    },
  };
}
