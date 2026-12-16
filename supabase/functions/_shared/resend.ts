// Minimal Resend REST client. Runtime-agnostic (plain fetch) so it is unit-testable.
//
// The result type separates "certainly not sent" from "outcome unknown", because the
// outbox must reuse the Idempotency-Key in the second case and may rotate it in the first.

export interface OutboundEmail {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  attachments?: Array<{ filename: string; content: string; content_id?: string }>;
}

export type SendResult =
  | { status: "sent"; messageId: string }
  // Provider answered and certainly did not send. retryable=false means retrying cannot help.
  | { status: "rejected"; retryable: boolean; detail: string }
  // Timeout, network error, 5xx, 409: the e-mail may or may not have been sent.
  | { status: "unknown"; detail: string };

export interface ResendOptions {
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  baseUrl?: string;
}

export async function sendWithResend(
  email: OutboundEmail,
  idempotencyKey: string,
  options: ResendOptions,
): Promise<SendResult> {
  if (!idempotencyKey || idempotencyKey.length > 256) {
    return { status: "rejected", retryable: false, detail: "INVALID_IDEMPOTENCY_KEY" };
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
  try {
    const response = await fetchImpl(`${options.baseUrl ?? "https://api.resend.com"}/emails`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({ ...email, to: [email.to] }),
      signal: controller.signal,
    });
    if (response.ok) {
      const body = (await response.json().catch(() => null)) as { id?: unknown } | null;
      return { status: "sent", messageId: typeof body?.id === "string" ? body.id : "unknown" };
    }
    // Only the status code is reported: response bodies can echo recipient addresses.
    const detail = `HTTP_${response.status}`;
    // The same key with another payload, or a request still in flight: unknown outcome.
    if (response.status === 409 || response.status === 408 || response.status >= 500) {
      return { status: "unknown", detail };
    }
    // Rate limit, bad/rotated API key or unverified domain: not sent, fixable without code change.
    if (response.status === 429 || response.status === 401 || response.status === 403) {
      return { status: "rejected", retryable: true, detail };
    }
    // Validation errors and the like: retrying the same payload cannot succeed.
    return { status: "rejected", retryable: false, detail };
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError";
    return { status: "unknown", detail: aborted ? "TIMEOUT" : "NETWORK_ERROR" };
  } finally {
    clearTimeout(timer);
  }
}
