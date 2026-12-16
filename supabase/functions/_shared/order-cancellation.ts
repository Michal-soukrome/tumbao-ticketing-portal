// Provider-independent cancellation of a PENDING order.
//
// 1. begin_order_cancellation  - under the order row lock: closes the gate (no new payment attempt can be
//                                created) and lists the open payment attempts.
// 2. settle every open attempt at its provider through that provider's adapter. A payment that already
//    completed is finalized, never cancelled.
// 3. cancel_pending_order      - only reached when every provider answered unambiguously.
// If a provider is unreachable or unsupported the gate is reopened and NOTHING is released: the seats stay
// held until the customer retries or the normal deadline passes.
import type { RpcClient } from "./payment-finalization.ts";

/** What an adapter reports after trying to close one provider payment session. */
export type SettleResult = "CLOSED" | "PAID";
/** Must throw when the outcome is unknown (network error, provider outage, unexpected response). */
export interface CancellationAdapter {
  settleSession(providerRef: string): Promise<SettleResult>;
}

export type CancelOutcome =
  | { kind: "cancelled" }
  | { kind: "error"; status: number; code: string; message: string };

interface OpenAttempt { id: string; provider: string; provider_ref: string | null }

const NOT_CANCELLABLE: CancelOutcome = {
  kind: "error", status: 409, code: "ORDER_NOT_CANCELLABLE", message: "This reservation can no longer be changed.",
};
const UNAVAILABLE: CancelOutcome = {
  kind: "error", status: 503, code: "PAYMENT_PROVIDER_UNAVAILABLE",
  message: "The payment provider could not be reached. The reservation was not cancelled.",
};

export async function cancelOrderWithProviders(
  db: RpcClient,
  adapters: Record<string, CancellationAdapter | undefined>,
  input: { orderId: string; accessTokenHash: string },
  log: (entry: Record<string, unknown>) => void = () => {},
): Promise<CancelOutcome> {
  const args = { p_order_id: input.orderId, p_access_token_hash: input.accessTokenHash };

  const begin = await db.rpc("begin_order_cancellation", args);
  if (begin.error) {
    if (begin.error.message.includes("ORDER_NOT_FOUND"))
      return { kind: "error", status: 404, code: "ORDER_NOT_FOUND", message: "The reservation could not be found." };
    if (begin.error.message.includes("ORDER_NOT_CANCELLABLE")) return NOT_CANCELLABLE;
    throw new Error(begin.error.message);
  }
  const attempts = (begin.data ?? []) as OpenAttempt[];

  const reopen = async () => { await db.rpc("abort_order_cancellation", args); };
  try {
    for (const attempt of attempts) {
      if (!attempt.provider_ref) continue; // no session was ever created for this attempt
      const adapter = adapters[attempt.provider];
      if (!adapter) {
        log({ event: "cancel-order-provider-unsupported", provider: attempt.provider });
        await reopen();
        return UNAVAILABLE;
      }
      if ((await adapter.settleSession(attempt.provider_ref)) === "PAID") return NOT_CANCELLABLE; // payment won the race
    }
  } catch (error) {
    log({ event: "cancel-order-provider-failed", message: error instanceof Error ? error.message : "unknown" });
    await reopen();
    return UNAVAILABLE;
  }

  const cancel = await db.rpc("cancel_pending_order", args);
  if (cancel.error) {
    if (cancel.error.message.includes("ORDER_NOT_CANCELLABLE")) return NOT_CANCELLABLE; // paid or expired meanwhile
    if (cancel.error.message.includes("ORDER_NOT_FOUND"))
      return { kind: "error", status: 404, code: "ORDER_NOT_FOUND", message: "The reservation could not be found." };
    await reopen();
    throw new Error(cancel.error.message);
  }
  return { kind: "cancelled" };
}
