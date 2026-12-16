import QRCode from "npm:qrcode@1.5.4";
import { renderConfirmationEmail } from "../_shared/confirmation-email.ts";
import { apiError, json, methodNotAllowed } from "../_shared/http.ts";
import {
  type ClaimedJob,
  type ConfirmationSource,
  type OutboxStore,
  processOutboxBatch,
} from "../_shared/outbox-worker.ts";
import { sendWithResend } from "../_shared/resend.ts";
import { serviceClient } from "../_shared/supabase.ts";

// Invoked on a schedule (pg_cron + pg_net, or a Supabase scheduled function) and by
// operators. It is not a browser API: callers must present OUTBOX_WORKER_SECRET.
// Required secrets: OUTBOX_WORKER_SECRET, RESEND_API_KEY, MAIL_FROM.

interface SeatRow { section: string; row_label: string; seat_number: string }
interface TicketRow {
  status: string;
  ticket_code: string;
  qr_token: string;
  seats: SeatRow | SeatRow[];
}

function timingSafeEqual(a: string, b: string) {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  let diff = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

function store(): OutboxStore {
  const client = serviceClient();
  const rpc = async <T>(name: string, args: Record<string, unknown>) => {
    const { data, error } = await client.rpc(name, args);
    if (error) throw new Error(`RPC_${name}_FAILED`);
    return data as T;
  };
  return {
    async claim(limit, leaseSeconds, maxAttempts) {
      const rows = await rpc<Array<Record<string, unknown>>>("claim_email_outbox", {
        p_limit: limit, p_lease_seconds: leaseSeconds, p_max_attempts: maxAttempts,
      });
      return rows.map((row): ClaimedJob => ({
        id: row.id as string,
        kind: row.kind as string,
        orderId: (row.order_id as string | null) ?? null,
        recipient: row.recipient as string,
        attempts: row.attempts as number,
        claimToken: row.claim_token as string,
        sendGeneration: row.send_generation as number,
        recovered: row.recovered as boolean,
      }));
    },
    complete: (id, claimToken, messageId) =>
      rpc<boolean>("complete_email_outbox", { p_id: id, p_claim_token: claimToken, p_provider_message_id: messageId }),
    fail: (id, claimToken, error, retryable, definitive, maxAttempts) =>
      rpc<string>("fail_email_outbox", {
        p_id: id, p_claim_token: claimToken, p_error: error, p_retryable: retryable,
        p_definitive: definitive, p_max_attempts: maxAttempts,
      }),
    cancel: (id, claimToken, reason) =>
      rpc<boolean>("cancel_email_outbox", { p_id: id, p_claim_token: claimToken, p_reason: reason }),
    async loadConfirmation(orderId): Promise<ConfirmationSource | null> {
      const { data, error } = await client
        .from("orders")
        .select(`order_number, status, customer_name, total_minor, currency,
          events(name, event_date, timezone, venue),
          tickets(status, ticket_code, qr_token, seats(section, row_label, seat_number))`)
        .eq("id", orderId)
        .maybeSingle();
      if (error) throw new Error("ORDER_LOAD_FAILED");
      if (!data) return null;
      const event = Array.isArray(data.events) ? data.events[0] : data.events;
      if (!event) return null;
      return {
        orderStatus: data.status,
        orderNumber: data.order_number,
        customerName: data.customer_name ?? "",
        totalMinor: data.total_minor,
        currency: data.currency,
        event: { name: event.name, eventDate: event.event_date, timezone: event.timezone, venue: event.venue },
        tickets: (data.tickets as unknown as TicketRow[]).map((ticket) => {
          const seat = Array.isArray(ticket.seats) ? ticket.seats[0]! : ticket.seats;
          return {
            status: ticket.status,
            ticketCode: ticket.ticket_code,
            qrToken: ticket.qr_token,
            seat: { section: seat.section, rowLabel: seat.row_label, seatNumber: seat.seat_number },
          };
        }),
      };
    },
  };
}

Deno.serve(async (request) => {
  if (request.method !== "POST") return methodNotAllowed();

  const secret = Deno.env.get("OUTBOX_WORKER_SECRET");
  const supplied = request.headers.get("x-outbox-worker-secret") ?? "";
  if (!secret || secret.length < 32 || !timingSafeEqual(supplied, secret)) {
    return apiError("UNAUTHORIZED", "Worker authentication failed.", 401);
  }
  const apiKey = Deno.env.get("RESEND_API_KEY");
  const from = Deno.env.get("MAIL_FROM");
  if (!apiKey || !from) {
    console.error(JSON.stringify({ event: "outbox-worker-misconfigured" }));
    return apiError("NOT_CONFIGURED", "E-mail delivery is not configured.", 503);
  }

  try {
    const summary = await processOutboxBatch({
      store: store(),
      from,
      send: (email, key) => sendWithResend(email, key, { apiKey }),
      renderQrPng: async (token) => {
        const dataUrl: string = await QRCode.toDataURL(token, { margin: 4, width: 440, errorCorrectionLevel: "M" });
        return dataUrl.replace(/^data:image\/png;base64,/, "");
      },
      renderEmail: renderConfirmationEmail,
      log: (entry) => console.log(JSON.stringify(entry)),
    });
    console.log(JSON.stringify({ event: "outbox-batch-finished", ...summary }));
    return json(summary);
  } catch (error) {
    console.error(JSON.stringify({
      event: "outbox-batch-failed",
      message: error instanceof Error ? error.message : "unknown",
    }));
    return apiError("INTERNAL_ERROR", "The outbox batch failed.", 500);
  }
});
