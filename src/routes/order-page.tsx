import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { CheckCircle2, Clock3, Download, Printer } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { useEffect, useState } from "react";
import { currentEvent, trackPurchase } from "../analytics/analytics";
import { clearActiveOrder, getOrderCredentials } from "../app/order-session";
import { useRuntime } from "../app/runtime-context";
import { cancelErrorMessage, useChangeSeats } from "../app/use-change-seats";
import { PendingPaymentPanel } from "../components/pending-payment-panel";
import { Badge, Button, Card, EmptyState, Notice } from "../components/ui";
import {
  formatMoney,
  orderStatusLabel,
  seatLabel,
  ticketStatusLabel,
} from "../domain/models";
import { downloadTicketImage, downloadTicketsPdf } from "../lib/ticket-export";

// NOTE: same caveat as the other pages — `Badge`, `Button`, `Card`,
// `EmptyState`, and `Notice` come from "../components/ui" and I'm assuming
// they forward `className` onto their root element.

export function OrderPage({ orderId }: { orderId: string }) {
  const credentials = getOrderCredentials(orderId);
  const { service } = useRuntime();
  const order = useQuery({
    queryKey: ["order", orderId],
    queryFn: () => service.getOrder(credentials!),
    enabled: Boolean(credentials),
    refetchInterval: (query) =>
      query.state.data?.status === "PENDING" ? 2500 : false,
  });
  const navigate = useNavigate();
  const changeSeats = useChangeSeats();
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState(false);
  const isPaid = order.data?.status === "PAID";
  useEffect(() => {
    if (isPaid) clearActiveOrder(orderId);
  }, [isPaid, orderId]);
  // GA4 purchase: only once the backend itself reports PAID (never from the return URL), once per order number.
  const paidOrder = order.data?.status === "PAID" ? order.data : null;
  useEffect(() => {
    if (!paidOrder) return;
    const event = currentEvent(); // remembered by the map page in this tab; no extra request
    trackPurchase(paidOrder, event.id, event.name);
  }, [paidOrder]);
  if (!credentials)
    return (
      <div className=" px-4 py-8">
        <EmptyState title="Vyžadován bezpečný odkaz na objednávku">
          <p className="text-sm text-slate-600">
            Tento prohlížeč nemá přístupový token pro tuto objednávku.
          </p>
          <Link
            to="/"
            className="mt-2 inline-block text-sm font-medium text-rose-600 hover:text-rose-700 hover:underline"
          >
            Vrátit se na vstupenky
          </Link>
        </EmptyState>
      </div>
    );
  if (order.isPending)
    return (
      <div className=" px-4 py-8">
        <div className="h-[520px] animate-pulse rounded-2xl bg-slate-200" />
      </div>
    );
  if (order.isError || !order.data)
    return (
      <div className=" px-4 py-8">
        <Notice className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          Stav objednávky nelze načíst.
        </Notice>
      </div>
    );

  if (order.data.status === "PENDING")
    return (
      <PendingPaymentPanel
        orderNumber={order.data.orderNumber}
        expiresAt={order.data.expiresAt}
        statusLabel={orderStatusLabel(order.data.status)}
        busy={changeSeats.isPending}
        error={changeSeats.error ? cancelErrorMessage(changeSeats.error) : null}
        dialog={changeSeats.dialog}
        onExpired={() => void order.refetch()}
        onResume={() => void navigate({ to: "/pokladna/$orderId", params: { orderId } })}
        onCancel={() =>
          changeSeats.confirmChange(
            credentials,
            { onSuccess: () => navigate({ to: "/" }) },
            "cancel",
          )
        }
      />
    );

  if (order.data.status !== "PAID")
    return (
      <div className="mx-auto flex max-w-md flex-col items-center gap-3 px-4 py-16 text-center">
        <Clock3 size={48} className="text-slate-400" />
        <h1 className="text-2xl font-bold text-slate-900">
          {order.data.status === "EXPIRED"
              ? "Rezervace vypršela"
              : order.data.status === "CANCELLED"
                ? "Objednávka byla zrušena"
                : order.data.status === "RECONCILIATION_REQUIRED"
                  ? "Platbu jsme přijali a ověřujeme ji"
                  : "Platba selhala"}
        </h1>
        <p className="text-sm text-slate-500">
          Objednávka {order.data.orderNumber}
        </p>
        {order.data.status === "RECONCILIATION_REQUIRED" && (
          <p className="text-sm text-slate-600">
            Vstupenky zatím nelze vystavit. Podpora vás bude kontaktovat e-mailem,
            případně platbu vrátí. Uveďte prosím číslo objednávky.
          </p>
        )}
        <Badge tone="warning">{orderStatusLabel(order.data.status)}</Badge>
      </div>
    );

  const exportable = order.data.tickets.filter((ticket) => ticket.status !== "VOID");
  const exportMeta = {
    orderNumber: order.data.orderNumber,
    eventLine: "29. 5. 2027 · GoJa Music Hall, Praha",
  };
  const runExport = async (action: () => Promise<void>) => {
    setExporting(true);
    setExportError(false);
    try {
      await action();
    } catch {
      setExportError(true);
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className=" px-4 py-8">
      <section className="flex flex-col items-center gap-2 py-10 text-center">
        <CheckCircle2 size={52} className="text-emerald-500" />
        <p className="text-xs font-semibold uppercase tracking-wide text-primary">
          Platba potvrzena
        </p>
        <h1 className="text-3xl font-bold text-slate-900">
          Vaše vstupenky jsou připraveny
        </h1>
        <p className="text-sm text-slate-600">
          Objednávka {order.data.orderNumber} ·{" "}
          {formatMoney(order.data.totalMinor, order.data.currency)}
        </p>
        <p className="mt-2 max-w-xl text-sm text-slate-600">
          U vstupu předložte QR kód příslušné vstupenky. Pokud čtečka nefunguje,
          sdělte personálu kód uvedený pod ním. Na představení se dostavte
          nejméně 30 minut před zahájením.
        </p>
        <div className="mt-4 flex flex-wrap items-center justify-center gap-3 print:hidden">
          <Button
            className="flex items-center gap-2 rounded-full bg-primary px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-primary disabled:opacity-60"
            disabled={exporting}
            onClick={() =>
              runExport(() => downloadTicketsPdf(exportable, exportMeta))
            }
          >
            <Download size={18} /> Stáhnout vstupenky (PDF)
          </Button>
          <Button
            className="flex items-center gap-2 rounded-full border border-slate-300 bg-white px-5 py-2.5 text-sm font-semibold text-slate-800 shadow-sm transition hover:bg-slate-50"
            onClick={() => window.print()}
          >
            <Printer size={18} /> Vytisknout vstupenky
          </Button>
        </div>
        {exportError ? (
          <Notice className="mt-2 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 print:hidden">
            Vstupenky se nepodařilo stáhnout. Zkuste to prosím znovu nebo použijte tisk.
          </Notice>
        ) : null}
      </section>
      <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3">
        {order.data.tickets.map((ticket) => (
          <Card
            key={ticket.id}
            className="flex flex-col items-center gap-2 rounded-2xl border border-slate-200 bg-white p-6 text-center shadow-sm"
          >
            <div className="flex w-full items-center justify-between text-xs font-semibold uppercase tracking-wide text-slate-400">
              <span>TUMBAO 2027</span>
              <Badge tone={ticket.status === "VALID" ? "success" : "warning"}>
                {ticketStatusLabel(ticket.status)}
              </Badge>
            </div>
            <h2 className="mt-2 text-xl font-semibold text-slate-900">
              {seatLabel(ticket.seat)}
            </h2>
            <p className="text-sm text-slate-500">
              29.5.2027 · GoJa Music Hall
            </p>
            <div className="my-2 rounded-xl border border-slate-200 p-3">
              <QRCodeSVG
                value={ticket.qrToken}
                size={180}
                level="M"
                title={`QR ticket ${ticket.ticketCode}`}
              />
            </div>
            <strong className="font-mono text-sm tracking-wide text-slate-900">
              {ticket.ticketCode}
            </strong>
            <small className="text-xs text-slate-500">
              Předložte tento kód při vstupu. Platí pro jedno odbavení.
            </small>
            {ticket.status !== "VOID" ? (
              <Button
                className="mt-1 flex items-center gap-1.5 rounded-full border border-slate-300 px-4 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 print:hidden"
                disabled={exporting}
                onClick={() =>
                  runExport(() => downloadTicketImage(ticket, exportMeta))
                }
              >
                <Download size={14} /> Stáhnout obrázek
              </Button>
            ) : null}
          </Card>
        ))}
      </div>
    </div>
  );
}
