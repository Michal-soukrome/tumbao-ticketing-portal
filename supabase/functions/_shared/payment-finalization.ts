// Provider-independent payment finalization contract (see docs/PAYMENT_ADAPTER_CONTRACT.md).
//
// A provider adapter (GoPay, Stripe, bank transfer, ...) is responsible for:
//   1. authenticating the callback and independently confirming the payment with the provider,
//   2. converting the amount to the order's minor units,
//   3. calling finalizeVerifiedPayment() with ONLY verified facts.
// Everything else - idempotency, amount checks, seat ownership, late payments,
// duplicate charges, tickets and the e-mail job - happens in one database transaction.

export interface VerifiedPayment {
  paymentAttemptId: string;
  /** Adapter slug, e.g. "gopay"; must equal the provider stored on the attempt. */
  provider: string;
  /** Provider transaction id (bank transfer: bank transaction id). */
  providerRef: string;
  /** Deterministic id of this provider fact, e.g. a Stripe event id or `${paymentId}:PAID`. */
  providerEventId: string;
  /** Amount actually paid, in the same minor units as orders.total_minor. */
  amountMinor: number;
  currency: string;
  /** Hash of the verified provider response, for audit and conflicting-redelivery detection. */
  payloadHash: string;
  paidAt?: Date;
  /** Small provider-specific audit data (<= 4 KiB). Never put personal data or secrets here. */
  metadata?: Record<string, unknown>;
}

export type FinalizeOutcome =
  | "FINALIZED"
  | "ALREADY_FINALIZED"
  | "DUPLICATE_EVENT"
  | "DUPLICATE_PAYMENT"
  | "RECONCILIATION_REQUIRED";

export interface FinalizeResult {
  outcome: FinalizeOutcome;
  reason: string | null;
  orderId: string;
  orderNumber: string;
  orderStatus: string;
  paymentAttemptId: string;
  paymentStatus: string;
  late: boolean;
  tickets: number;
  emailQueued: boolean;
  /** True when a human must act (reconciliation, duplicate charge, inconsistent notification). */
  needsAttention: boolean;
}

/** The adapter violated the contract (unknown attempt, wrong provider, bad input ...). Do not retry. */
export class PaymentContractError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "PaymentContractError";
  }
}

/** Database or network trouble. Nothing was recorded: the provider SHOULD redeliver. */
export class PaymentTransientError extends Error {
  constructor() {
    super("PAYMENT_FINALIZATION_UNAVAILABLE");
    this.name = "PaymentTransientError";
  }
}

export interface RpcClient {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{
    data: unknown;
    error: { message: string; code?: string } | null;
  }>;
}

const CONTRACT_ERRORS = new Set([
  "VALIDATION_ERROR",
  "PAYMENT_ATTEMPT_NOT_FOUND",
  "PROVIDER_MISMATCH",
  "PROVIDER_EVENT_ID_REUSED",
  "DEMO_PAYMENTS_DISABLED",
]);

export async function finalizeVerifiedPayment(client: RpcClient, payment: VerifiedPayment): Promise<FinalizeResult> {
  let response: Awaited<ReturnType<RpcClient["rpc"]>>;
  try {
    response = await client.rpc("finalize_payment", {
      p_payment_attempt_id: payment.paymentAttemptId,
      p_provider: payment.provider,
      p_provider_ref: payment.providerRef,
      p_provider_event_id: payment.providerEventId,
      p_verified_amount_minor: payment.amountMinor,
      p_verified_currency: payment.currency,
      p_payload_hash: payment.payloadHash,
      p_paid_at: payment.paidAt?.toISOString() ?? null,
      p_metadata: payment.metadata ?? {},
    });
  } catch {
    throw new PaymentTransientError();
  }
  if (response.error) {
    const known = [...CONTRACT_ERRORS].find((code) => response.error!.message.includes(code));
    if (known) throw new PaymentContractError(known);
    throw new PaymentTransientError(); // deadlock, connection loss, ...: safe to redeliver, nothing committed
  }
  const row = response.data as Record<string, unknown> | null;
  if (!row || typeof row.outcome !== "string") throw new PaymentTransientError();
  return {
    outcome: row.outcome as FinalizeOutcome,
    reason: (row.reason as string | null) ?? null,
    orderId: row.order_id as string,
    orderNumber: row.order_number as string,
    orderStatus: row.order_status as string,
    paymentAttemptId: row.payment_attempt_id as string,
    paymentStatus: row.payment_status as string,
    late: Boolean(row.late),
    tickets: Number(row.tickets ?? 0),
    emailQueued: Boolean(row.email_queued),
    needsAttention: Boolean(row.needs_attention),
  };
}

/**
 * How a webhook endpoint should answer the provider.
 * Any RECORDED outcome - including reconciliation - is a 200: the provider must stop
 * retrying, and the case is now in the database for an operator. Only "nothing was
 * recorded" asks for a redelivery.
 */
export function webhookStatusFor(error: unknown): 400 | 503 {
  if (error instanceof PaymentContractError) return 400;
  if (error instanceof PaymentTransientError) return 503;
  return 503;
}
