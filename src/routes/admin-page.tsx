import {
  keepPreviousData,
  useInfiniteQuery,
  useQuery,
} from "@tanstack/react-query";
import {
  Activity,
  Armchair,
  Banknote,
  ScanLine,
  Search,
  TicketCheck,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useRuntime } from "../app/runtime-context";
import { Badge, Card, Notice } from "../components/ui";
import {
  formatMoney,
  orderStatusLabel,
  seatLabel,
  ticketStatusLabel,
  ticketStatusStyle,
} from "../domain/models";

const toneFor = (status: string) =>
  status === "PAID"
    ? "success"
    : status === "PENDING"
      ? "warning"
      : status === "RECONCILIATION_REQUIRED"
        ? "danger"
        : "neutral";

// NOTE: same caveat as EventPage — `Card`, `Notice`, and `Badge` are
// imported from "../components/ui" and I don't have their source, so I'm
// assuming they forward `className`/`tone` onto their root element. `Badge`
// still receives its `tone` prop as before since that's presumably driving
// its own internal color classes, not something to convert here.

const PAGE_SIZE = 50;

export function AdminPage() {
  const { service, testMode } = useRuntime();
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setSearch(searchInput.trim()), 300);
    return () => clearTimeout(timer);
  }, [searchInput]);
  const stats = useQuery({
    queryKey: ["admin-stats"],
    queryFn: () => service.getAdminStats(),
  });
  const orders = useInfiniteQuery({
    queryKey: ["admin-orders", search],
    queryFn: ({ pageParam }) =>
      service.listOrders({ search, offset: pageParam, limit: PAGE_SIZE }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, pages) =>
      lastPage.length < PAGE_SIZE ? undefined : pages.length * PAGE_SIZE,
    placeholderData: keepPreviousData,
  });
  if (stats.isPending)
    return (
      <div className=" px-4 py-8">
        <div className="h-[520px] animate-pulse rounded-2xl bg-slate-200" />
      </div>
    );
  if (!stats.data || orders.isError)
    return (
      <div className=" px-4 py-8">
        <Notice className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          Admin data nejsou dostupná. Může být vyžadováno ověření personálu.
        </Notice>
      </div>
    );
  const orderRows = orders.data?.pages.flat() ?? [];
  return (
    <div className=" px-4 py-8">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-primary">
            Akce
          </p>
          <h1 className="mt-1 text-3xl font-bold text-slate-900">
            Přehled akce
          </h1>
        </div>
        <Link
          to="/sprava/overeni"
          className="inline-flex items-center gap-2 rounded-full bg-primary px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-primary"
        >
          <ScanLine size={18} /> Otevřít čtečku
        </Link>
      </div>
      {testMode ? (
        <Notice className="mb-6 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-600">
          Demo přístup administrátora je záměrně otevřen pouze v lokálním
          testovacím režimu. Produkční cesty používají Supabase Auth a
          role-checked Edge Functions.
        </Notice>
      ) : null}
      <div className="mb-6 grid grid-cols-2 gap-4 lg:grid-cols-4">
        {(
          [
            [
              Banknote,
              "Tržby",
              formatMoney(stats.data.revenueMinor, stats.data.currency),
            ],
            [TicketCheck, "Prodaná místa", stats.data.soldSeats],
            [Armchair, "Právě držená místa", stats.data.heldSeats],
            [Activity, "Odbaveno", stats.data.checkedInTickets],
          ] as const
        ).map(([Icon, label, value]) => (
          <Card
            key={label}
            className="flex flex-col gap-2 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm"
          >
            <Icon size={20} className="text-primary" />
            <span className="text-sm text-slate-500">{label}</span>
            <strong className="text-lg md:text-2xl font-semibold text-slate-900">
              {value}
            </strong>
          </Card>
        ))}
      </div>
      <Card className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-primary">
              Poslední aktivita
            </p>
            <h2 className="text-xl font-semibold text-slate-900">Objednávky</h2>
          </div>
          <span className="text-sm text-slate-500">
            Zobrazeno {orderRows.length}
          </span>
        </div>
        <label className="relative mb-4 block">
          <Search
            size={16}
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400"
          />
          <input
            type="search"
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
            placeholder="Hledat číslo objednávky, jméno, e-mail nebo kód vstupenky"
            aria-label="Hledat objednávky"
            className="w-full rounded-xl border border-slate-200 py-2.5 pl-9 pr-3 text-sm text-slate-900 outline-none focus:border-primary"
          />
        </label>
        <div className="-mx-6 overflow-x-auto px-6">
          <table className="w-full min-w-[720px] border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-xs uppercase tracking-wide text-slate-500">
                <th className="py-2 pr-4 font-medium">Objednávka</th>
                <th className="py-2 pr-4 font-medium">Zákazník</th>
                <th className="py-2 pr-4 font-medium">Místa</th>
                <th className="py-2 pr-4 font-medium">Kódy vstupenek</th>
                <th className="py-2 pr-4 font-medium">Celkem</th>
                <th className="py-2 pr-4 font-medium">Stav</th>
              </tr>
            </thead>
            <tbody>
              {orderRows.map((order) => (
                <tr
                  key={order.id}
                  className="border-b border-slate-100 align-top last:border-0"
                >
                  <td className="py-3 pr-4">
                    <strong className="block font-medium text-slate-900">
                      {order.orderNumber}
                    </strong>
                    <small className="text-xs text-slate-500">
                      {new Date(order.createdAt).toLocaleString()}
                    </small>
                  </td>
                  <td className="py-3 pr-4">
                    <span className="block text-slate-700">
                      {order.customerName ?? "—"}
                    </span>
                    <small className="text-xs text-slate-500">
                      {order.customerEmail}
                    </small>
                  </td>
                  <td className="py-3 pr-4 text-slate-700">
                    {order.seatLabels.join(", ")}
                  </td>
                  <td className="py-3 pr-4 text-slate-700">
                    {order.tickets === undefined ? (
                      <span className="text-slate-500">Nedostupné</span>
                    ) : order.tickets.length === 0 ? (
                      <span className="text-slate-500">—</span>
                    ) : (
                      <ul className="space-y-2">
                        {order.tickets.map((ticket) => (
                          <li key={ticket.ticketCode}>
                            <strong className="block font-mono">
                              {ticket.ticketCode}
                            </strong>
                            <span
                              className={`block text-xs ${ticketStatusStyle(ticket.status)}`}
                            >
                              {seatLabel(ticket.seat)} ·{" "}
                              {ticketStatusLabel(ticket.status)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </td>
                  <td className="py-3 pr-4 font-medium text-slate-900">
                    {formatMoney(order.totalMinor, order.currency)}
                  </td>
                  <td className="py-3 pr-4">
                    <Badge tone={toneFor(order.status)}>
                      {orderStatusLabel(order.status)}
                    </Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {orders.isPending ? (
          <p className="mt-4 text-center text-sm text-slate-500">Načítání…</p>
        ) : orderRows.length === 0 ? (
          <p className="mt-4 text-center text-sm text-slate-500">
            Žádné objednávky nenalezeny.
          </p>
        ) : null}
        {orders.hasNextPage ? (
          <div className="mt-4 text-center">
            <button
              type="button"
              onClick={() => void orders.fetchNextPage()}
              disabled={orders.isFetchingNextPage}
              className="rounded-full border border-slate-300 px-5 py-2 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
            >
              {orders.isFetchingNextPage ? "Načítání…" : "Načíst další"}
            </button>
          </div>
        ) : null}
      </Card>
    </div>
  );
}
