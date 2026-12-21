// Comgate hosted-payment adapter on top of the provider-independent payment contract
// (docs/PAYMENT_ADAPTER_CONTRACT.md). Everything it knows about Comgate is documented in docs/COMGATE.md.
// All state lives in Postgres behind RPCs; this module only talks to Comgate and decides.
//
// Time model: our reservation hold is 10 minutes, Comgate's shortest payment lifetime is 30. So, exactly as
// with Stripe, the payment is also cancelled explicitly (DELETE, only possible while PENDING) as soon as the
// order stops being payable, and a payment that still lands inside that gap is judged by finalize_payment().
//
// Trust model: a push notification only says WHICH transaction to look at. Status, amount, currency, the
// test flag and our reference are read from Comgate with our own credentials; the browser return is never
// evidence of payment.

import {
  type ComgateApi, ComgateApiError, type ComgateStatus, TRANS_ID_PATTERN,
} from "./comgate.ts";
import {
  COMGATE_LIVE_PROVIDER, COMGATE_TEST_PROVIDER, type ComgateMode, comgateProviderFor, equalConstantTime,
} from "./comgate-config.ts";
import {
  finalizeVerifiedPayment, type FinalizeResult, type RpcClient, type VerifiedPayment,
} from "./payment-finalization.ts";
import type { AttemptRecord, CheckoutContext } from "./stripe-payments.ts";

/** Refuse to start a payment when the hold has less than this left. */
export const MIN_HOLD_SECONDS = 120;
/** Shortest lifetime Comgate allows. Longer than our hold, hence the explicit cancel. */
export const PAYMENT_LIFETIME = "30m";
/** 1-16 characters, shown in the Comgate portal. */
export const PAYMENT_LABEL = "Tumbao vstupenky";
const SUPPORTED_CURRENCIES = new Set(["CZK", "EUR", "PLN", "HUF", "USD", "GBP", "RON", "NOK", "SEK"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ComgateDeps {
  db: RpcClient;
  comgate: ComgateApi;
  /** From server configuration only. Decides whether NEW payments are simulations. */
  mode: ComgateMode;
  /** Public origin of the storefront, e.g. https://vstupenky.tumbao.cz (no trailing slash). */
  appBaseUrl: string;
  /** Payer name for the hosted page; the order row is the only source. */
  readCustomerName?: (orderId: string) => Promise<string | null>;
  now?: () => number; // epoch seconds
  log?: (entry: Record<string, unknown>) => void;
}

async function call<T>(deps: ComgateDeps, name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await deps.db.rpc(name, args);
  if (error) throw new Error(error.message);
  return data as T;
}

const now = (deps: ComgateDeps) => (deps.now ?? (() => Math.floor(Date.now() / 1000)))();

async function sha256Hex(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const isComgateProvider = (provider: string) => provider === COMGATE_LIVE_PROVIDER || provider === COMGATE_TEST_PROVIDER;

/** Comgate sends the flag as the string "true"/"false". Anything else is unusable (null). */
function readTestFlag(value: unknown): boolean | null {
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  return null;
}

// ---------------------------------------------------------------------------
// Starting a payment
// ---------------------------------------------------------------------------
export type StartResult =
  | { kind: "redirect"; url: string }
  | { kind: "error"; status: number; code: string; message: string };

const START_ERRORS: Record<string, [number, string, string]> = {
  ORDER_NOT_FOUND: [404, "ORDER_NOT_FOUND", "The reservation could not be found."],
  ORDER_NOT_PAYABLE: [409, "ORDER_NOT_PAYABLE", "This order is not payable."],
  CUSTOMER_REQUIRED: [422, "VALIDATION_ERROR", "Customer details are required."],
  PAYMENT_RECONCILIATION_REQUIRED: [409, "PAYMENT_RECONCILIATION_REQUIRED", "The reserved inventory no longer matches this order."],
  VALIDATION_ERROR: [422, "VALIDATION_ERROR", "The payment request is invalid."],
};

/** Pure: everything sent to Comgate comes from the database context and server configuration. */
export function buildCreatePaymentParams(
  context: CheckoutContext, mode: ComgateMode, appBaseUrl: string, customerName: string | null,
) {
  const lineTotal = context.lines.reduce((sum, line) => sum + line.price_minor, 0);
  if (
    context.lines.length === 0 ||
    lineTotal !== context.amount_minor ||
    context.amount_minor !== context.order_total_minor ||
    context.currency !== context.order_currency ||
    context.lines.some((line) => line.currency !== context.currency) ||
    !Number.isInteger(context.amount_minor) || context.amount_minor <= 0 ||
    !SUPPORTED_CURRENCIES.has(context.currency)
  ) {
    throw new Error("CHECKOUT_AMOUNT_INCONSISTENT");
  }
  const orderPage = `${appBaseUrl}/objednavka/${context.order_id}`;
  return {
    test: mode === "test",
    country: "CZ",
    price: context.amount_minor,
    curr: context.currency,
    label: PAYMENT_LABEL,
    // Our only handle on a payment whose creation we could not confirm: status and push both return it.
    refId: context.payment_attempt_id,
    method: "ALL", // the hosted page offers whatever Comgate currently enables for the merchant
    email: context.customer_email,
    ...(customerName ? { fullName: customerName } : {}),
    lang: "cs",
    expirationTime: PAYMENT_LIFETIME,
    dynamicExpiration: false,
    // Return URLs only decide where the browser lands; the order page shows the authoritative status.
    // The access token is deliberately absent: it stays in the customer's browser.
    url_paid: orderPage,
    url_pending: orderPage,
    url_cancelled: `${appBaseUrl}/pokladna/${context.order_id}?payment=incomplete`,
  };
}

/** The hosted page must be on a Comgate host over https; anything else is never handed to a customer. */
export function isComgateRedirect(url: string) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && (parsed.hostname === "comgate.cz" || parsed.hostname.endsWith(".comgate.cz"));
  } catch {
    return false;
  }
}

const unavailable: StartResult = {
  kind: "error", status: 503, code: "PAYMENT_PROVIDER_UNAVAILABLE",
  message: "The payment provider is temporarily unavailable. Please try again.",
};

export async function startComgatePayment(
  deps: ComgateDeps,
  input: { orderId: string; accessTokenHash: string },
  depth = 0,
): Promise<StartResult> {
  const provider = comgateProviderFor(deps.mode);
  let attempt: { payment_attempt_id: string };
  try {
    attempt = await call(deps, "create_payment_attempt", {
      p_order_id: input.orderId, p_access_token_hash: input.accessTokenHash, p_provider: provider,
    });
  } catch (error) {
    const known = Object.entries(START_ERRORS).find(([key]) => (error as Error).message.includes(key));
    if (known) return { kind: "error", status: known[1][0], code: known[1][1], message: known[1][2] };
    throw error;
  }

  const context = await call<CheckoutContext>(deps, "get_payment_checkout_context", {
    p_payment_attempt_id: attempt.payment_attempt_id,
  });

  // An open attempt that already has a payment is reused rather than creating a second charge.
  if (context.provider_ref) {
    let existing: ComgateStatus;
    try {
      existing = await deps.comgate.getStatus(context.provider_ref);
    } catch (error) {
      if (error instanceof ComgateApiError) {
        deps.log?.({ event: "comgate-status-unavailable", http: error.httpStatus, code: error.code });
        return unavailable;
      }
      throw error;
    }
    if (existing.status === "PENDING" && context.redirect_url && isComgateRedirect(context.redirect_url)) {
      return { kind: "redirect", url: context.redirect_url };
    }
    // Paid (the push may be late; the outcome is idempotent) or cancelled/expired at Comgate: apply it.
    const outcome = await processComgateStatus(deps, existing);
    if (outcome.action === "finalized") return { kind: "redirect", url: `${deps.appBaseUrl}/objednavka/${context.order_id}` };
    if (outcome.action === "marked" && depth === 0) return startComgatePayment(deps, input, 1);
    return { kind: "error", status: 409, code: "ORDER_NOT_PAYABLE", message: "This order is not payable." };
  }

  if (context.order_expires_epoch - now(deps) < MIN_HOLD_SECONDS) {
    return {
      kind: "error", status: 409, code: "HOLD_EXPIRING",
      message: "Rezervace brzy vyprší. Vytvořte prosím novou rezervaci.",
    };
  }

  const customerName = (await deps.readCustomerName?.(context.order_id)) ?? null;
  let created: { transId: string; redirect: string };
  try {
    created = await deps.comgate.createPayment(buildCreatePaymentParams(context, deps.mode, deps.appBaseUrl, customerName));
  } catch (error) {
    if (!(error instanceof ComgateApiError)) throw error;
    if (!error.ambiguous) {
      // Comgate refused: nothing was created. Retire the attempt so the customer can try again.
      await call(deps, "mark_payment_attempt_failed", {
        p_payment_attempt_id: context.payment_attempt_id, p_provider: provider,
        p_status: "FAILED", p_failure_code: `COMGATE_${error.code ?? error.httpStatus}`,
      });
      deps.log?.({ event: "comgate-payment-rejected", http: error.httpStatus, code: error.code });
      return { kind: "error", status: 502, code: "PAYMENT_PROVIDER_ERROR", message: "The payment could not be started." };
    }
    // Unknown outcome. Comgate has no idempotency key and no lookup by reference, so this payment can
    // neither be repeated safely nor found. The attempt is retired (never reused for a second create), but
    // its id stays the refId of whatever Comgate may have created: should that payment ever be paid, the
    // push/status carries the id, and finalize_payment() honours it or requests a refund.
    await call(deps, "mark_payment_attempt_failed", {
      p_payment_attempt_id: context.payment_attempt_id, p_provider: provider,
      p_status: "FAILED", p_failure_code: "COMGATE_CREATE_UNKNOWN_OUTCOME",
    });
    deps.log?.({ event: "comgate-create-unknown-outcome", attempt: context.payment_attempt_id });
    return unavailable;
  }
  if (!isComgateRedirect(created.redirect)) {
    // Money may be requestable on a page we refuse to show: keep the id so the payment can be settled.
    await call(deps, "attach_provider_session", {
      p_payment_attempt_id: context.payment_attempt_id, p_provider: provider,
      p_provider_ref: created.transId, p_provider_status: "PENDING",
    });
    throw new Error("COMGATE_REDIRECT_INVALID");
  }

  await call(deps, "attach_provider_session", {
    p_payment_attempt_id: context.payment_attempt_id, p_provider: provider,
    p_provider_ref: created.transId, p_redirect_url: created.redirect, p_provider_status: "PENDING",
  });
  return { kind: "redirect", url: created.redirect };
}

// ---------------------------------------------------------------------------
// Turning a Comgate status into a verified payment
// ---------------------------------------------------------------------------
export type ComgateOutcome =
  | { action: "finalized"; result: FinalizeResult }
  | { action: "awaiting_payment" }
  | { action: "marked"; status: "CANCELLED" }
  | { action: "ignored"; reason: string }
  | { action: "anomaly"; reason: string };

async function anomaly(deps: ComgateDeps, status: ComgateStatus, provider: string, reason: string): Promise<ComgateOutcome> {
  await call(deps, "record_payment_anomaly", {
    p_provider: provider, p_provider_ref: status.transId, p_reason: reason,
    // No payer data: only what an operator needs to find the transaction in the Comgate portal.
    p_details: { status: status.status, price: String(status.price), curr: status.curr, test: String(status.test), refId: status.refId },
  });
  deps.log?.({ event: "comgate-payment-anomaly", reason, transId: status.transId });
  return { action: "anomaly", reason };
}

/** Anything that is not PAID is only worth a log line; money we cannot attribute is never dropped. */
const unattributable = (deps: ComgateDeps, status: ComgateStatus, reason: string): Promise<ComgateOutcome> =>
  status.status === "PAID" || status.status === "AUTHORIZED"
    ? anomaly(deps, status, comgateProviderFor(deps.mode), reason)
    : Promise.resolve({ action: "ignored", reason });

/**
 * Applies the authoritative state of a transaction (already fetched from Comgate with our credentials).
 * Amount and currency are deliberately NOT rejected here: finalize_payment() compares them with the attempt
 * and the order and RECORDS a mismatch for reconciliation. Rejecting it here would drop money we received.
 */
export async function processComgateStatus(deps: ComgateDeps, status: ComgateStatus): Promise<ComgateOutcome> {
  if (typeof status.transId !== "string" || !TRANS_ID_PATTERN.test(status.transId)) return { action: "ignored", reason: "TRANS_ID_INVALID" };
  if (typeof status.refId !== "string" || !UUID.test(status.refId)) return unattributable(deps, status, "ATTEMPT_ID_MISSING");

  const attempt = await call<AttemptRecord | null>(deps, "get_payment_attempt", { p_payment_attempt_id: status.refId });
  if (!attempt) return unattributable(deps, status, "ATTEMPT_NOT_FOUND");
  if (!isComgateProvider(attempt.provider)) return unattributable(deps, status, "ATTEMPT_PROVIDER_MISMATCH");

  // A simulated payment and a real one must never be mixed up, in either direction.
  const isTestAttempt = attempt.provider === COMGATE_TEST_PROVIDER;
  const testFlag = readTestFlag(status.test);
  if (testFlag === null || testFlag !== isTestAttempt) return anomaly(deps, status, attempt.provider, "TEST_LIVE_MISMATCH");

  switch (status.status) {
    case "PAID": {
      // A simulated payment must not buy tickets once the server is live (nor in a live window by mistake).
      if (isTestAttempt && deps.mode === "live") return anomaly(deps, status, attempt.provider, "TEST_PAYMENT_IN_LIVE_MODE");
      const amount = typeof status.price === "number" ? status.price : /^\d{1,10}$/.test(String(status.price)) ? Number(status.price) : NaN;
      if (!Number.isSafeInteger(amount) || amount < 0 || typeof status.curr !== "string" || !/^[A-Za-z]{3}$/.test(status.curr)) {
        return anomaly(deps, status, attempt.provider, "AMOUNT_MISSING");
      }
      const payment: VerifiedPayment = {
        paymentAttemptId: attempt.id,
        provider: attempt.provider,
        providerRef: status.transId,
        // One deterministic fact per transaction: every push, reaper lookup and reused-attempt check that
        // sees it paid describes the same payment and must deduplicate.
        providerEventId: `${status.transId}:PAID`,
        amountMinor: amount,
        currency: status.curr.toUpperCase(),
        payloadHash: await sha256Hex([status.transId, status.status, amount, status.curr, status.refId, String(testFlag)].join("|")),
        // `livemode` is the key supabase/ops/cleanup-test-orders.sql already guards on.
        metadata: { livemode: !testFlag, test: testFlag, method: typeof status.method === "string" ? status.method.slice(0, 40) : null },
      };
      return { action: "finalized", result: await finalizeVerifiedPayment(deps.db, payment) };
    }
    case "AUTHORIZED":
      // We never ask for a pre-authorization, so funds blocked without a capture are unexpected: never a ticket.
      return anomaly(deps, status, attempt.provider, "UNEXPECTED_PREAUTH");
    case "CANCELLED": {
      // Only the transaction this attempt is bound to may close it: a stray or orphaned payment that shares
      // the refId must not cancel the one the customer is actually paying.
      if (attempt.provider_ref !== status.transId) return { action: "ignored", reason: "FOREIGN_TRANSACTION" };
      const reason = typeof status.paymentErrorReason === "string" ? status.paymentErrorReason.replace(/[^A-Z0-9_]/g, "").slice(0, 40) : "";
      await call(deps, "mark_payment_attempt_failed", {
        p_payment_attempt_id: attempt.id, p_provider: attempt.provider, p_status: "CANCELLED",
        p_failure_code: `COMGATE_${reason || "CANCELLED"}`,
      });
      return { action: "marked", status: "CANCELLED" };
    }
    case "PENDING":
      return { action: "awaiting_payment" };
    default:
      return { action: "ignored", reason: "UNKNOWN_STATUS" };
  }
}

// ---------------------------------------------------------------------------
// Push notifications
// ---------------------------------------------------------------------------
export interface ComgatePushAuth { merchantId: string; secret: string }

export type PushOutcome = ComgateOutcome | { action: "rejected"; reason: string };

/**
 * Comgate authenticates a push only by repeating the merchant id and secret in the body (plus a source-IP
 * allow-list on its side), so the body proves nothing about the payment. After the credentials match, the
 * transaction is fetched from Comgate and only that answer is used. Throws on transient trouble (Comgate or
 * the database unavailable): the caller answers 5xx and Comgate retries (up to 1000 times).
 */
export async function handleComgatePush(
  deps: ComgateDeps, auth: ComgatePushAuth, body: Record<string, unknown>,
): Promise<PushOutcome> {
  const merchant = typeof body.merchant === "string" ? body.merchant : "";
  const secret = typeof body.secret === "string" ? body.secret : "";
  const transId = typeof body.transId === "string" ? body.transId : "";
  // Evaluate both so timing does not reveal which one was wrong.
  const merchantOk = equalConstantTime(merchant, auth.merchantId);
  const secretOk = equalConstantTime(secret, auth.secret);
  if (!merchantOk || !secretOk) return { action: "rejected", reason: "NOT_AUTHENTICATED" };
  if (!TRANS_ID_PATTERN.test(transId)) return { action: "rejected", reason: "TRANS_ID_INVALID" };

  let status: ComgateStatus;
  try {
    status = await deps.comgate.getStatus(transId);
  } catch (error) {
    if (error instanceof ComgateApiError && error.isBadRequest) return { action: "ignored", reason: "UNKNOWN_TRANSACTION" };
    throw error;
  }
  if (status.transId !== transId) return { action: "ignored", reason: "TRANS_ID_MISMATCH" };
  return processComgateStatus(deps, status);
}

// ---------------------------------------------------------------------------
// Closing the gap between our hold and Comgate's minimum payment lifetime
// ---------------------------------------------------------------------------
/**
 * Closes one payment: cancels it while PENDING, then applies whatever state Comgate reports. Cancelling a
 * payment that was paid in the meantime fails (1400), which is exactly why the status is read again and a
 * paid one is processed as a payment instead. Throws when the outcome cannot be established.
 */
export async function settleComgatePayment(deps: ComgateDeps, transId: string): Promise<ComgateOutcome> {
  let status = await deps.comgate.getStatus(transId);
  if (status.status === "PENDING") {
    try {
      await deps.comgate.cancelPayment(transId);
    } catch (error) {
      if (!(error instanceof ComgateApiError) || error.ambiguous) throw error;
      // Refused (no longer PENDING): the answer is in the status read below.
    }
    status = await deps.comgate.getStatus(transId);
  }
  return processComgateStatus(deps, status);
}

/** Adapter for order-cancellation.ts. "PAID" when the payment had completed and was finalized. */
export function comgateCancellationAdapter(deps: ComgateDeps) {
  return {
    async settleSession(providerRef: string): Promise<"CLOSED" | "PAID"> {
      const outcome = await settleComgatePayment(deps, providerRef);
      if (outcome.action === "marked") return "CLOSED";
      if (outcome.action === "finalized") return "PAID";
      // awaiting_payment / ignored / anomaly: the provider state is not a clean "closed" - do not cancel.
      throw new Error(`PAYMENT_NOT_CLOSED:${outcome.action}`);
    },
  };
}

export interface ReapSummary { examined: number; expired: number; finalized: number; failed: number }

/**
 * Cancels payments whose order can no longer be paid on time, so a customer cannot pay for seats we stopped
 * holding. Test and live attempts are both swept whatever the current mode: leftovers must not stay payable.
 */
export async function reapStaleComgatePayments(deps: ComgateDeps, limit = 50): Promise<ReapSummary> {
  const summary: ReapSummary = { examined: 0, expired: 0, finalized: 0, failed: 0 };
  for (const provider of [COMGATE_TEST_PROVIDER, COMGATE_LIVE_PROVIDER]) {
    const stale = await call<Array<{ payment_attempt_id: string; provider_ref: string }>>(deps, "list_stale_payment_sessions", {
      p_provider: provider, p_limit: limit,
    });
    summary.examined += stale.length;
    for (const item of stale) {
      try {
        const outcome = await settleComgatePayment(deps, item.provider_ref);
        if (outcome.action === "marked") summary.expired += 1;
        else if (outcome.action === "finalized") summary.finalized += 1;
      } catch (error) {
        summary.failed += 1;
        deps.log?.({ event: "comgate-reap-failed", attempt: item.payment_attempt_id, message: error instanceof Error ? error.message : "unknown" });
      }
    }
  }
  return summary;
}
