// Minimal Stripe REST client and webhook signature check. Plain fetch + Web Crypto, so it
// runs in Deno (Edge Functions) and Node (tests) and has no SDK to keep in step.
// Only the three Checkout Session calls this project needs.

export interface StripeSession {
  id: string;
  object: string;
  status: "open" | "complete" | "expired";
  payment_status: "paid" | "unpaid" | "no_payment_required";
  amount_total: number | null;
  currency: string | null;
  client_reference_id: string | null;
  metadata: Record<string, string>;
  payment_intent: string | null;
  livemode: boolean;
  url: string | null;
  expires_at: number;
}

/**
 * `ambiguous` = the request may or may not have been applied (network error, timeout,
 * 5xx, idempotency key still in flight). Retry with the SAME idempotency key.
 * Otherwise Stripe answered and the request definitely had no effect.
 */
export class StripeApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    readonly ambiguous: boolean,
  ) {
    super(`STRIPE_${status || "NETWORK"}${code ? `_${code}` : ""}`);
    this.name = "StripeApiError";
  }
}

/** Stripe expects bracketed form encoding: a[0][b]=c. null/undefined are skipped. */
export function encodeStripeForm(params: Record<string, unknown>): string {
  const pairs: string[] = [];
  const add = (key: string, value: unknown) => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) value.forEach((item, index) => add(`${key}[${index}]`, item));
    else if (typeof value === "object") {
      for (const [child, inner] of Object.entries(value)) add(`${key}[${child}]`, inner);
    } else pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  };
  for (const [key, value] of Object.entries(params)) add(key, value);
  return pairs.join("&");
}

export interface StripeApi {
  createCheckoutSession(params: Record<string, unknown>, idempotencyKey: string): Promise<StripeSession>;
  retrieveCheckoutSession(id: string): Promise<StripeSession>;
  expireCheckoutSession(id: string): Promise<StripeSession>;
}

/**
 * The API version the request shapes in this project were verified against (sandbox smoke test).
 * Pinned because parameter names change between versions - e.g. `payment_method_types` was
 * replaced by `allowed_payment_method_types` - so the account default must not decide our behaviour.
 */
export const DEFAULT_STRIPE_API_VERSION = "2026-11-18.endive";

export interface StripeApiOptions {
  secretKey: string;
  fetchImpl?: typeof fetch;
  /** Optional Stripe-Version header; omitted = the account's default version. */
  apiVersion?: string;
  timeoutMs?: number;
  baseUrl?: string;
}

export function createStripeApi(options: StripeApiOptions): StripeApi {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl ?? "https://api.stripe.com";

  async function call(method: "GET" | "POST", path: string, form?: string, idempotencyKey?: string) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
    const headers: Record<string, string> = { Authorization: `Bearer ${options.secretKey}` };
    if (options.apiVersion) headers["Stripe-Version"] = options.apiVersion;
    if (form !== undefined) headers["Content-Type"] = "application/x-www-form-urlencoded";
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, { method, headers, body: form, signal: controller.signal });
    } catch {
      throw new StripeApiError(0, undefined, true); // never include the cause: it can carry the URL/headers
    } finally {
      clearTimeout(timer);
    }
    const body = (await response.json().catch(() => null)) as
      | { error?: { code?: string; type?: string } }
      | Record<string, unknown>
      | null;
    if (!response.ok) {
      const code = (body as { error?: { code?: string; type?: string } } | null)?.error?.code
        ?? (body as { error?: { type?: string } } | null)?.error?.type;
      // 409 = idempotency key in use by a request still running: outcome unknown.
      throw new StripeApiError(response.status, code, response.status >= 500 || response.status === 409);
    }
    return body as unknown as StripeSession;
  }

  return {
    createCheckoutSession: (params, idempotencyKey) =>
      call("POST", "/v1/checkout/sessions", encodeStripeForm(params), idempotencyKey),
    retrieveCheckoutSession: (id) => call("GET", `/v1/checkout/sessions/${encodeURIComponent(id)}`),
    expireCheckoutSession: (id) => call("POST", `/v1/checkout/sessions/${encodeURIComponent(id)}/expire`, ""),
  };
}

const toHex = (buffer: ArrayBuffer) =>
  [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

function equalConstantTime(a: string, b: string) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/**
 * Verifies a Stripe-Signature header against the RAW request body.
 * Header: `t=<unix>,v1=<hex>[,v1=<hex>][,v0=...]`; signed string = `${t}.${rawBody}`,
 * HMAC-SHA256 keyed with the endpoint secret. Several `v1` values appear while a secret is
 * being rotated, so any of the supplied secrets may match any v1. Other schemes are ignored.
 */
export async function verifyStripeSignature(
  rawBody: string,
  header: string | null,
  secrets: string[],
  nowSeconds: number,
  toleranceSeconds = 300,
): Promise<boolean> {
  if (!header || secrets.length === 0) return false;
  let timestamp = "";
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key === "t") timestamp = value;
    else if (key === "v1") signatures.push(value);
  }
  if (!/^\d{1,12}$/.test(timestamp) || signatures.length === 0) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > toleranceSeconds) return false;

  const signedPayload = new TextEncoder().encode(`${timestamp}.${rawBody}`);
  let matched = false;
  for (const secret of secrets) {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const expected = toHex(await crypto.subtle.sign("HMAC", key, signedPayload));
    for (const candidate of signatures) if (equalConstantTime(expected, candidate)) matched = true;
  }
  return matched;
}
