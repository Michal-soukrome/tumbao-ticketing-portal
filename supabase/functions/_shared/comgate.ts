// Minimal Comgate REST client (API v2.0, https://apidoc.comgate.cz/api/rest/). Plain fetch, so it runs in
// Deno (Edge Functions) and Node (tests) with no SDK. Only the three calls this project needs:
//   POST   /v2.0/payment.json                  create a hosted payment (background creation)
//   GET    /v2.0/payment/transId/{id}.json     authoritative status
//   DELETE /v2.0/payment/transId/{id}.json     cancel a payment that is still PENDING
// Authentication: `Authorization: Basic base64(merchant:secret)`. The secret never leaves this module's headers.

export const COMGATE_BASE_URL = "https://payments.comgate.cz";

/** Comgate transaction ids look like AB12-CD34-EF56. */
export const TRANS_ID_PATTERN = /^[A-Za-z0-9-]{6,32}$/;

export interface ComgateCreateParams {
  test: boolean;
  country: string;
  /** Minor units (haléře). */
  price: number;
  curr: string;
  /** 1-16 characters. */
  label: string;
  refId: string;
  /** "ALL" lets the payer choose among the methods Comgate currently offers for this merchant. */
  method: string;
  email: string;
  fullName?: string;
  lang: string;
  /** `<n>m|h|d`, 30 minutes to 7 days. */
  expirationTime: string;
  dynamicExpiration: boolean;
  url_paid: string;
  url_cancelled: string;
  url_pending: string;
}

export interface ComgateCreated {
  transId: string;
  redirect: string;
}

/** The fields of GET /payment/transId we rely on. Comgate sends every value as a string. */
export interface ComgateStatus {
  transId: string;
  refId: string;
  /** "true" for a simulated payment. */
  test: string | boolean;
  price: string | number;
  curr: string;
  status: string;
  method?: string;
  paymentErrorReason?: string;
}

/**
 * `ambiguous` = the request may or may not have been applied (network error, timeout, 5xx, an unreadable
 * answer, or one of Comgate's "unknown/database/unexpected error" codes). Otherwise Comgate answered and
 * the request definitely had no effect. `code` is Comgate's own return code (0 = OK), never a message.
 */
export class ComgateApiError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: number | undefined,
    readonly ambiguous: boolean,
  ) {
    super(`COMGATE_${httpStatus || "NETWORK"}${code !== undefined ? `_${code}` : ""}`);
    this.name = "ComgateApiError";
  }
  /** 1400 on status/cancel: unknown transaction, or (cancel) one that is no longer PENDING. */
  get isBadRequest() {
    return this.code === 1400;
  }
}

// 1100 unknown error, 1200 database error, 1399 unexpected database result, 1500 unexpected error.
const AMBIGUOUS_CODES = new Set([1100, 1200, 1399, 1500]);

export interface ComgateApi {
  createPayment(params: ComgateCreateParams): Promise<ComgateCreated>;
  getStatus(transId: string): Promise<ComgateStatus>;
  /** Resolves when Comgate cancelled it. Throws ComgateApiError(1400) when it is not PENDING (any more). */
  cancelPayment(transId: string): Promise<void>;
}

export interface ComgateApiOptions {
  merchantId: string;
  secret: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  baseUrl?: string;
}

function parseBody(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    // The classic protocol answers application/x-www-form-urlencoded; tolerate it.
    if (!text.includes("=")) return null;
    return Object.fromEntries(new URLSearchParams(text));
  }
}

export function createComgateApi(options: ComgateApiOptions): ComgateApi {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl ?? COMGATE_BASE_URL;
  const authorization = `Basic ${btoa(`${options.merchantId}:${options.secret}`)}`;

  async function call(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
    const headers: Record<string, string> = { Authorization: authorization, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let response: Response;
    let text: string;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal,
      });
      text = await response.text();
    } catch {
      throw new ComgateApiError(0, undefined, true); // never include the cause: it can carry headers
    } finally {
      clearTimeout(timer);
    }
    const parsed = parseBody(text);
    const code = typeof parsed?.code === "string" || typeof parsed?.code === "number" ? Number(parsed.code) : undefined;
    if (response.status >= 500) throw new ComgateApiError(response.status, code, true);
    if (!parsed || code === undefined || Number.isNaN(code)) {
      // A 2xx we cannot read may well have been applied; a 4xx without a code was refused outright.
      throw new ComgateApiError(response.status, undefined, response.ok);
    }
    if (code !== 0 || !response.ok) throw new ComgateApiError(response.status, code, AMBIGUOUS_CODES.has(code));
    return parsed;
  }

  const idPath = (transId: string) => {
    if (!TRANS_ID_PATTERN.test(transId)) throw new ComgateApiError(0, 1400, false);
    return `/v2.0/payment/transId/${encodeURIComponent(transId)}.json`;
  };

  return {
    async createPayment(params) {
      const result = await call("POST", "/v2.0/payment.json", params);
      const transId = result.transId;
      const redirect = result.redirect;
      if (typeof transId !== "string" || !TRANS_ID_PATTERN.test(transId) || typeof redirect !== "string") {
        throw new ComgateApiError(201, 0, true); // success without the id we need: we cannot tell what exists
      }
      return { transId, redirect };
    },
    async getStatus(transId) {
      const result = await call("GET", idPath(transId));
      return result as unknown as ComgateStatus;
    },
    async cancelPayment(transId) {
      await call("DELETE", idPath(transId));
    },
  };
}
