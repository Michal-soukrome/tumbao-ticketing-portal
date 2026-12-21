import type { ReactNode } from "react";
import { Clock3 } from "lucide-react";
import { HoldCountdown } from "./hold-countdown";
import { Badge, Button, Notice } from "./ui";

// Shown on /objednavka/:id while the order is still PENDING. A return from the payment page through the
// "pending" URL does NOT mean the payment was cancelled (a bank payment may still be in progress), so this
// only explains the state and offers the two safe ways on: resume checkout (which reuses the open payment)
// or cancel through the normal cancellation flow. The page keeps polling for the authoritative result.
export function PendingPaymentPanel({
  orderNumber,
  expiresAt,
  statusLabel,
  busy,
  error,
  dialog,
  onResume,
  onCancel,
  onExpired,
}: {
  orderNumber: string;
  expiresAt: string;
  statusLabel: string;
  busy: boolean;
  error?: string | null;
  dialog?: ReactNode;
  onResume: () => void;
  onCancel: () => void;
  onExpired: () => void;
}) {
  return (
    <div
      className="mx-auto flex max-w-md flex-col items-center gap-3 px-4 py-16 text-center"
      data-testid="pending-payment"
    >
      <Clock3 size={48} className="text-slate-400" />
      <h1 className="text-2xl font-bold text-slate-900">Probíhá zpracování platby…</h1>
      <p className="text-sm text-slate-500">Objednávka {orderNumber}</p>
      <Badge tone="warning">{statusLabel}</Badge>
      <p className="text-sm text-slate-600" data-testid="pending-explanation">
        Platbu zatím nemáme potvrzenou. Pokud jste platbu už odeslali, počkejte prosím – stránka se obnoví
        sama, jakmile platbu potvrdí banka. Pokud jste platbu nedokončili, můžete se vrátit do pokladny.
      </p>
      <p className="text-sm font-semibold text-slate-800">
        Rezervace sedadel platí do původního času.{" "}
        <HoldCountdown expiresAt={expiresAt} onExpired={onExpired} />
      </p>
      <div className="mt-2 flex flex-wrap items-center justify-center gap-3">
        <Button
          className="rounded-full bg-primary px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-primary disabled:opacity-60"
          data-testid="back-to-checkout"
          disabled={busy}
          onClick={onResume}
        >
          Zpět do pokladny
        </Button>
        <button
          type="button"
          className="rounded-full border border-rose-300 bg-white px-5 py-2.5 text-sm font-semibold text-rose-700 transition hover:bg-rose-50 disabled:opacity-50"
          data-testid="cancel-order"
          disabled={busy}
          onClick={onCancel}
        >
          Zrušit objednávku
        </button>
      </div>
      {error ? (
        <Notice className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</Notice>
      ) : null}
      {dialog}
    </div>
  );
}
