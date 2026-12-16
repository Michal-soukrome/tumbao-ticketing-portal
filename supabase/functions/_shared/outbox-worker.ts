// Core of the e-mail outbox worker. No Deno/Supabase imports: the store, mailer, QR
// renderer and template renderer are injected, so every branch is covered by unit and
// database tests. The Edge Function (process-email-outbox) only wires real dependencies.

import type { OutboundEmail, SendResult } from "./resend.ts";

export interface ClaimedJob {
  id: string;
  kind: string;
  orderId: string | null;
  recipient: string;
  attempts: number;
  claimToken: string;
  sendGeneration: number;
  recovered: boolean;
}

export interface ConfirmationSource {
  orderStatus: string;
  orderNumber: string;
  customerName: string;
  totalMinor: number;
  currency: string;
  event: { name: string; eventDate: string; timezone: string; venue: string };
  tickets: Array<{
    status: string;
    ticketCode: string;
    qrToken: string;
    seat: { section: string; rowLabel: string; seatNumber: string };
  }>;
}

export interface OutboxStore {
  claim(limit: number, leaseSeconds: number, maxAttempts: number): Promise<ClaimedJob[]>;
  complete(id: string, claimToken: string, messageId: string): Promise<boolean>;
  fail(
    id: string, claimToken: string, error: string,
    retryable: boolean, definitive: boolean, maxAttempts: number,
  ): Promise<string>;
  cancel(id: string, claimToken: string, reason: string): Promise<boolean>;
  loadConfirmation(orderId: string): Promise<ConfirmationSource | null>;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
  attachments: Array<{ filename: string; content: string; content_id: string }>;
}

export interface OutboxWorkerDeps {
  store: OutboxStore;
  send(email: OutboundEmail, idempotencyKey: string): Promise<SendResult>;
  renderQrPng(token: string): Promise<string>;
  renderEmail(data: {
    orderNumber: string; customerName: string; totalMinor: number; currency: string;
    event: ConfirmationSource["event"];
    tickets: Array<{ ticketCode: string; seat: ConfirmationSource["tickets"][number]["seat"]; qrPngBase64: string }>;
  }): RenderedEmail;
  from: string;
  log?: (entry: Record<string, unknown>) => void;
  batchSize?: number;
  leaseSeconds?: number;
  maxAttempts?: number;
}

export interface BatchSummary {
  claimed: number;
  sent: number;
  retry: number;
  dead: number;
  cancelled: number;
  claimLost: number;
}

// The key is stable across crashes, timeouts and lease recovery, so the provider
// de-duplicates a re-send. It changes only after a definitive rejection.
export const idempotencyKey = (job: Pick<ClaimedJob, "id" | "sendGeneration">) =>
  `outbox-${job.id}-${job.sendGeneration}`;

export async function processOutboxBatch(deps: OutboxWorkerDeps): Promise<BatchSummary> {
  const maxAttempts = deps.maxAttempts ?? 8;
  const log = deps.log ?? (() => {});
  const summary: BatchSummary = { claimed: 0, sent: 0, retry: 0, dead: 0, cancelled: 0, claimLost: 0 };
  const jobs = await deps.store.claim(deps.batchSize ?? 10, deps.leaseSeconds ?? 300, maxAttempts);
  summary.claimed = jobs.length;

  const settle = (status: string) => {
    if (status === "CLAIM_LOST") summary.claimLost += 1;
    else if (status === "DEAD") summary.dead += 1;
    else summary.retry += 1;
  };
  const fail = async (job: ClaimedJob, error: string, retryable: boolean, definitive: boolean) => {
    const status = await deps.store.fail(job.id, job.claimToken, error, retryable, definitive, maxAttempts);
    log({ event: "outbox-job-failed", job: job.id, attempt: job.attempts, error, status });
    settle(status);
  };

  for (const job of jobs) {
    // Never log the recipient, tokens or payload: only ids and codes.
    try {
      if (job.recovered) log({ event: "outbox-job-recovered", job: job.id, attempt: job.attempts });
      if (job.kind !== "order_confirmation" || !job.orderId) {
        await fail(job, "UNSUPPORTED_JOB", false, false);
        continue;
      }
      const source = await deps.store.loadConfirmation(job.orderId);
      const active = source?.tickets.filter((t) => t.status === "VALID" || t.status === "CHECKED_IN") ?? [];
      if (!source || source.orderStatus !== "PAID" || active.length === 0) {
        // Refunded, voided or missing: never present such tickets as valid.
        const cancelled = await deps.store.cancel(job.id, job.claimToken, "ORDER_NOT_DELIVERABLE");
        if (cancelled) summary.cancelled += 1; else summary.claimLost += 1;
        continue;
      }

      let message: RenderedEmail;
      try {
        const tickets = await Promise.all(active.map(async (ticket) => ({
          ticketCode: ticket.ticketCode,
          seat: ticket.seat,
          qrPngBase64: await deps.renderQrPng(ticket.qrToken),
        })));
        message = deps.renderEmail({
          orderNumber: source.orderNumber, customerName: source.customerName,
          totalMinor: source.totalMinor, currency: source.currency, event: source.event, tickets,
        });
      } catch {
        await fail(job, "RENDER_FAILED", false, false);
        continue;
      }

      const result = await deps.send({ from: deps.from, to: job.recipient, ...message }, idempotencyKey(job));
      if (result.status === "sent") {
        const completed = await deps.store.complete(job.id, job.claimToken, result.messageId);
        if (completed) summary.sent += 1;
        else {
          // Our lease was taken over while sending. The shared idempotency key prevents a second e-mail.
          summary.claimLost += 1;
          log({ event: "outbox-claim-lost-after-send", job: job.id });
        }
      } else if (result.status === "rejected") {
        await fail(job, result.detail, result.retryable, true);
      } else {
        await fail(job, result.detail, true, false);
      }
    } catch (error) {
      // Unexpected failure (e.g. database blip): the outcome of any send is unknown, keep the key.
      const message = error instanceof Error ? error.name : "UNKNOWN";
      await fail(job, `UNEXPECTED_${message}`, true, false).catch(() => {
        log({ event: "outbox-job-fail-not-recorded", job: job.id });
      });
    }
  }
  return summary;
}
