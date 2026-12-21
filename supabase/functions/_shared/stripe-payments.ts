// Stripe Hosted Checkout adapter on top of the provider-independent payment contract.
// All state lives in Postgres behind RPCs; this module only talks to Stripe and decides.
//
// Time model (see docs/STRIPE.md): our reservation hold is 10 minutes, but Stripe will not
// let a Checkout Session live less than 30. So the session is also expired explicitly -
// by reapStaleSessions() as soon as the order stops being payable - and a payment that still
// lands inside that gap is judged by finalize_payment(), never by this module.

import {
  finalizeVerifiedPayment,
  type FinalizeResult,
  type RpcClient,
  type VerifiedPayment,
} from "./payment-finalization.ts";
import { type StripeApi, StripeApiError, type StripeSession } from "./stripe.ts";

export const STRIPE_PROVIDER = "stripe";
/** Marks sessions created by this application so shared Stripe accounts never confuse them. */
export const APP_MARKER = "tumbao-tickets";
/** Refuse to start a payment when the hold has less than this left. */
export const MIN_HOLD_SECONDS = 120;
/** Stripe's minimum is 30 minutes; we use 35 to stay safely above it. */
export const SESSION_LIFETIME_SECONDS = 35 * 60;

export interface CheckoutLine {
  section: string;
  row_label: string;
  seat_number: string;
  price_category_name: string;
  price_minor: number;
  currency: string;
}

export interface CheckoutContext {
  payment_attempt_id: string;
  provider_ref: string | null;
  redirect_url: string | null;
  attempt_created_epoch: number;
  idempotency_key: string;
  amount_minor: number;
  currency: string;
  order_id: string;
  order_number: string;
  order_expires_epoch: number;
  order_total_minor: number;
  order_currency: string;
  customer_email: string;
  event_name: string;
  lines: CheckoutLine[];
}

export interface AttemptRecord {
  id: string;
  order_id: string;
  provider: string;
  provider_ref: string | null;
  status: string;
  amount_minor: number;
  currency: string;
}

export interface PaymentDeps {
  db: RpcClient;
  stripe: StripeApi;
  /** Public origin of the storefront, e.g. https://tickets.example.cz (no trailing slash). */
  appBaseUrl: string;
  now?: () => number; // epoch seconds
  log?: (entry: Record<string, unknown>) => void;
}

async function call<T>(deps: PaymentDeps, name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await deps.db.rpc(name, args);
  if (error) throw new Error(error.message);
  return data as T;
}

const now = (deps: PaymentDeps) => (deps.now ?? (() => Math.floor(Date.now() / 1000)))();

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

export function formatPragueTime(epochSeconds: number) {
  return new Intl.DateTimeFormat("cs-CZ", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Prague" })
    .format(new Date(epochSeconds * 1000));
}

/** Pure: everything sent to Stripe comes from the database context, nothing from the browser. */
export function buildCheckoutSessionParams(context: CheckoutContext, appBaseUrl: string): Record<string, unknown> {
  const lineTotal = context.lines.reduce((sum, line) => sum + line.price_minor, 0);
  if (
    context.lines.length === 0 ||
    lineTotal !== context.amount_minor ||
    context.amount_minor !== context.order_total_minor ||
    context.currency !== context.order_currency ||
    context.lines.some((line) => line.currency !== context.currency)
  ) {
    throw new Error("CHECKOUT_AMOUNT_INCONSISTENT");
  }
  const metadata = {
    app: APP_MARKER,
    payment_attempt_id: context.payment_attempt_id,
    order_id: context.order_id,
    order_number: context.order_number,
  };
  return {
    mode: "payment",
    // Cards only: they confirm instantly, so a successful payment cannot land long after our
    // hold ended. Delayed methods (SEPA debit, bank transfers, vouchers) are deliberately off.
    allowed_payment_method_types: ["card"],
    client_reference_id: context.payment_attempt_id,
    customer_email: context.customer_email,
    locale: "cs",
    line_items: context.lines.map((line) => ({
      quantity: 1,
      price_data: {
        currency: context.currency.toLowerCase(),
        unit_amount: line.price_minor,
        product_data: {
          name: `Sedadlo ${line.section} · řada ${line.row_label} · sedadlo ${line.seat_number}`,
          description: `${context.event_name} · ${line.price_category_name}`,
        },
      },
    })),
    // Stripe's minimum lifetime is 30 min, our hold is 10. Fixed per attempt so a retried
    // request with the same idempotency key has identical parameters.
    expires_at: context.attempt_created_epoch + SESSION_LIFETIME_SECONDS,
    custom_text: {
      submit: {
        message: `Rezervace sedadel platí do ${formatPragueTime(context.order_expires_epoch)}. Platbu prosím dokončete před tímto časem.`,
      },
    },
    success_url: `${appBaseUrl}/objednavka/${context.order_id}`,
    cancel_url: `${appBaseUrl}/pokladna/${context.order_id}?payment=incomplete`,
    metadata,
    payment_intent_data: { metadata, description: `${context.event_name} – ${context.order_number}` },
  };
}

export async function startStripePayment(
  deps: PaymentDeps,
  input: { orderId: string; accessTokenHash: string },
  depth = 0,
): Promise<StartResult> {
  let attempt: { payment_attempt_id: string; idempotency_key: string };
  try {
    attempt = await call(deps, "create_payment_attempt", {
      p_order_id: input.orderId,
      p_access_token_hash: input.accessTokenHash,
      p_provider: STRIPE_PROVIDER,
    });
  } catch (error) {
    const known = Object.entries(START_ERRORS).find(([key]) => (error as Error).message.includes(key));
    if (known) return { kind: "error", status: known[1][0], code: known[1][1], message: known[1][2] };
    throw error;
  }

  const context = await call<CheckoutContext>(deps, "get_payment_checkout_context", {
    p_payment_attempt_id: attempt.payment_attempt_id,
  });

  // An open attempt that already has a session is reused rather than creating a second charge.
  if (context.provider_ref) {
    const existing = await deps.stripe.retrieveCheckoutSession(context.provider_ref);
    if (existing.status === "open" && existing.url) return { kind: "redirect", url: existing.url };
    if (existing.status === "complete") {
      await processStripeSession(deps, existing); // the webhook may be late; the outcome is idempotent
      return { kind: "redirect", url: `${deps.appBaseUrl}/objednavka/${context.order_id}` };
    }
    // Expired at Stripe: retire this attempt and start a fresh one (once).
    await call(deps, "mark_payment_attempt_failed", {
      p_payment_attempt_id: context.payment_attempt_id, p_provider: STRIPE_PROVIDER,
      p_status: "CANCELLED", p_failure_code: "SESSION_EXPIRED",
    });
    if (depth === 0) return startStripePayment(deps, input, 1);
    return { kind: "error", status: 409, code: "ORDER_NOT_PAYABLE", message: "This order is not payable." };
  }

  if (context.order_expires_epoch - now(deps) < MIN_HOLD_SECONDS) {
    return {
      kind: "error", status: 409, code: "HOLD_EXPIRING",
      message: "Rezervace brzy vyprší. Vytvořte prosím novou rezervaci.",
    };
  }

  let session: StripeSession;
  try {
    session = await deps.stripe.createCheckoutSession(
      buildCheckoutSessionParams(context, deps.appBaseUrl),
      context.idempotency_key,
    );
  } catch (error) {
    if (error instanceof StripeApiError && !error.ambiguous) {
      // Stripe refused: nothing was created. Retire the attempt so the customer can try again.
      await call(deps, "mark_payment_attempt_failed", {
        p_payment_attempt_id: context.payment_attempt_id, p_provider: STRIPE_PROVIDER,
        p_status: "FAILED", p_failure_code: `STRIPE_${error.code ?? error.status}`,
      });
      deps.log?.({ event: "stripe-session-rejected", status: error.status, code: error.code });
      return { kind: "error", status: 502, code: "PAYMENT_PROVIDER_ERROR", message: "The payment could not be started." };
    }
    // Unknown outcome: keep the attempt. A retry reuses the same idempotency key, so Stripe
    // returns the session it may already have created instead of creating a second one.
    deps.log?.({ event: "stripe-session-unknown-outcome" });
    return { kind: "error", status: 503, code: "PAYMENT_PROVIDER_UNAVAILABLE", message: "The payment provider is temporarily unavailable. Please try again." };
  }
  if (!session.url) throw new Error("STRIPE_SESSION_WITHOUT_URL");

  await call(deps, "attach_provider_session", {
    p_payment_attempt_id: context.payment_attempt_id, p_provider: STRIPE_PROVIDER,
    p_provider_ref: session.id, p_redirect_url: session.url, p_provider_status: session.status,
  });
  return { kind: "redirect", url: session.url };
}

// ---------------------------------------------------------------------------
// Turning a Stripe session into a verified payment
// ---------------------------------------------------------------------------
async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export type Verdict =
  | { ok: true; payment: VerifiedPayment }
  | { ok: false; reason: string };

/**
 * Checks that a session fetched from Stripe is a settled payment for exactly this attempt.
 * Amount and currency are deliberately NOT rejected here: they are passed to finalize_payment,
 * which compares them with the attempt and the order and RECORDS a mismatch for reconciliation.
 * Rejecting it here would drop money we actually received.
 */
export async function verifySessionForFinalization(session: StripeSession, attempt: AttemptRecord): Promise<Verdict> {
  if (session.object !== "checkout.session") return { ok: false, reason: "NOT_A_CHECKOUT_SESSION" };
  if (session.metadata?.app !== APP_MARKER) return { ok: false, reason: "FOREIGN_SESSION" };
  if (attempt.provider !== STRIPE_PROVIDER) return { ok: false, reason: "ATTEMPT_PROVIDER_MISMATCH" };
  if (session.metadata.payment_attempt_id !== attempt.id) return { ok: false, reason: "ATTEMPT_ASSOCIATION_MISMATCH" };
  if (session.client_reference_id !== attempt.id) return { ok: false, reason: "CLIENT_REFERENCE_MISMATCH" };
  if (session.metadata.order_id !== attempt.order_id) return { ok: false, reason: "ORDER_ASSOCIATION_MISMATCH" };
  if (attempt.provider_ref && attempt.provider_ref !== session.id) return { ok: false, reason: "SESSION_REFERENCE_MISMATCH" };
  if (session.status !== "complete" || session.payment_status !== "paid") return { ok: false, reason: "NOT_PAID" };
  if (typeof session.amount_total !== "number" || typeof session.currency !== "string") return { ok: false, reason: "AMOUNT_MISSING" };

  return {
    ok: true,
    payment: {
      paymentAttemptId: attempt.id,
      provider: STRIPE_PROVIDER,
      providerRef: session.id,
      // One deterministic fact per session: completed, async_payment_succeeded, a reaper
      // lookup and a reused-attempt check all describe the same payment and must deduplicate.
      providerEventId: `${session.id}:paid`,
      amountMinor: session.amount_total,
      currency: session.currency.toUpperCase(),
      payloadHash: await sha256Hex([
        session.id, session.payment_status, session.amount_total, session.currency,
        session.payment_intent ?? "", attempt.id,
      ].join("|")),
      metadata: { payment_intent: session.payment_intent, livemode: session.livemode },
    },
  };
}

export type SessionOutcome =
  | { action: "finalized"; result: FinalizeResult }
  | { action: "awaiting_payment" }
  | { action: "marked"; status: "FAILED" | "CANCELLED" }
  | { action: "ignored"; reason: string }
  | { action: "anomaly"; reason: string };

/** Applies the authoritative state of a session (already fetched from Stripe) to our records. */
export async function processStripeSession(
  deps: PaymentDeps,
  session: StripeSession,
  intent: "payment" | "async_failed" | "expired" = "payment",
): Promise<SessionOutcome> {
  if (session.metadata?.app !== APP_MARKER) return { action: "ignored", reason: "FOREIGN_SESSION" };
  const attemptId = session.metadata.payment_attempt_id;
  if (!attemptId || !/^[0-9a-f-]{36}$/i.test(attemptId)) {
    return anomaly(deps, session, "ATTEMPT_ID_MISSING");
  }
  const attempt = await call<AttemptRecord | null>(deps, "get_payment_attempt", { p_payment_attempt_id: attemptId });
  if (!attempt) return anomaly(deps, session, "ATTEMPT_NOT_FOUND");

  if (intent === "expired") {
    if (session.status !== "expired") return { action: "ignored", reason: "SESSION_NOT_EXPIRED" };
    await call(deps, "mark_payment_attempt_failed", {
      p_payment_attempt_id: attempt.id, p_provider: STRIPE_PROVIDER, p_status: "CANCELLED", p_failure_code: "SESSION_EXPIRED",
    });
    return { action: "marked", status: "CANCELLED" };
  }
  if (intent === "async_failed") {
    if (session.payment_status === "paid") return { action: "ignored", reason: "SESSION_PAID" };
    await call(deps, "mark_payment_attempt_failed", {
      p_payment_attempt_id: attempt.id, p_provider: STRIPE_PROVIDER, p_status: "FAILED", p_failure_code: "ASYNC_PAYMENT_FAILED",
    });
    return { action: "marked", status: "FAILED" };
  }

  // A completed session whose money has not arrived yet (delayed method): wait for the async event.
  if (session.status === "complete" && session.payment_status === "unpaid") return { action: "awaiting_payment" };
  if (session.status !== "complete") return { action: "ignored", reason: "SESSION_NOT_COMPLETE" };

  const verdict = await verifySessionForFinalization(session, attempt);
  if (!verdict.ok) {
    // Stripe says it is paid but we cannot tie it to our attempt: never issue tickets, never lose it.
    return session.payment_status === "paid" ? anomaly(deps, session, verdict.reason) : { action: "ignored", reason: verdict.reason };
  }
  const result = await finalizeVerifiedPayment(deps.db, verdict.payment);
  return { action: "finalized", result };
}

async function anomaly(deps: PaymentDeps, session: StripeSession, reason: string): Promise<SessionOutcome> {
  await call(deps, "record_payment_anomaly", {
    p_provider: STRIPE_PROVIDER, p_provider_ref: session.id, p_reason: reason,
    p_details: {
      payment_status: session.payment_status, amount_total: session.amount_total, currency: session.currency,
      payment_intent: session.payment_intent, livemode: session.livemode,
    },
  });
  deps.log?.({ event: "stripe-payment-anomaly", reason, session: session.id });
  return { action: "anomaly", reason };
}

// ---------------------------------------------------------------------------
// Webhook events
// ---------------------------------------------------------------------------
export interface StripeEvent {
  id: string;
  type: string;
  data: { object: { id?: string; object?: string } };
}

const INTENTS: Record<string, "payment" | "async_failed" | "expired"> = {
  "checkout.session.completed": "payment",
  "checkout.session.async_payment_succeeded": "payment",
  "checkout.session.async_payment_failed": "async_failed",
  "checkout.session.expired": "expired",
};

/**
 * The event only says WHICH session to look at. The session is always re-fetched from Stripe
 * with our secret key and that response, not the webhook body, is what is trusted.
 * Throws on transient trouble (Stripe or database unavailable): the caller answers 5xx so
 * Stripe redelivers. Anything that was recorded, however unhappy, returns normally.
 */
export async function handleStripeEvent(deps: PaymentDeps, event: StripeEvent): Promise<SessionOutcome> {
  const intent = INTENTS[event.type];
  const sessionId = event.data?.object?.id;
  if (!intent || typeof sessionId !== "string" || !sessionId.startsWith("cs_")) {
    return { action: "ignored", reason: "UNHANDLED_EVENT" };
  }
  let session: StripeSession;
  try {
    session = await deps.stripe.retrieveCheckoutSession(sessionId);
  } catch (error) {
    if (error instanceof StripeApiError && error.status === 404) return { action: "ignored", reason: "SESSION_NOT_FOUND" };
    throw error;
  }
  return processStripeSession(deps, session, intent);
}

// ---------------------------------------------------------------------------
// Closing the gap between our hold and Stripe's session lifetime
// ---------------------------------------------------------------------------
export interface ReapSummary { examined: number; expired: number; finalized: number; failed: number }

/**
 * Closes one session: expires it, or - when Stripe says it is no longer open - reads its final state.
 * A completed session is processed as a payment. Throws when the outcome cannot be established.
 */
export async function settleStripeSession(deps: PaymentDeps, providerRef: string): Promise<SessionOutcome> {
  let session: StripeSession;
  try {
    session = await deps.stripe.expireCheckoutSession(providerRef);
  } catch (error) {
    if (!(error instanceof StripeApiError) || error.ambiguous) throw error;
    session = await deps.stripe.retrieveCheckoutSession(providerRef); // already completed or expired
  }
  return processStripeSession(deps, session, session.status === "expired" ? "expired" : "payment");
}

/** Adapter for order-cancellation.ts. "PAID" when the session had completed and was finalized. */
export function stripeCancellationAdapter(deps: PaymentDeps) {
  return {
    async settleSession(providerRef: string): Promise<"CLOSED" | "PAID"> {
      const outcome = await settleStripeSession(deps, providerRef);
      if (outcome.action === "marked") return "CLOSED";
      if (outcome.action === "finalized") return "PAID";
      // awaiting_payment / ignored / anomaly: the provider state is not a clean "closed" - do not cancel.
      throw new Error(`SESSION_NOT_CLOSED:${outcome.action}`);
    },
  };
}

/**
 * Expires sessions whose order can no longer be paid on time, so a customer cannot pay for seats
 * we stopped holding. Stripe applies expire atomically: either the session expires and can never
 * be paid, or it was already completed and we process that payment instead.
 */
export async function reapStaleSessions(deps: PaymentDeps, limit = 50): Promise<ReapSummary> {
  const stale = await call<Array<{ payment_attempt_id: string; provider_ref: string }>>(deps, "list_stale_payment_sessions", {
    p_provider: STRIPE_PROVIDER, p_limit: limit,
  });
  const summary: ReapSummary = { examined: stale.length, expired: 0, finalized: 0, failed: 0 };
  for (const item of stale) {
    try {
      const outcome = await settleStripeSession(deps, item.provider_ref);
      if (outcome.action === "marked") summary.expired += 1;
      else if (outcome.action === "finalized") summary.finalized += 1;
    } catch (error) {
      summary.failed += 1;
      deps.log?.({ event: "stripe-reap-failed", attempt: item.payment_attempt_id, message: error instanceof Error ? error.message : "unknown" });
    }
  }
  return summary;
}
