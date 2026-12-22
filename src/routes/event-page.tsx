import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { ShieldCheck } from "lucide-react";
import {
  clearSeatChangeContinuation,
  clearActiveOrder,
  getActiveOrderCredentials,
  getSeatChangeContinuation,
  rememberOrder,
} from "../app/order-session";
import { useRuntime } from "../app/runtime-context";
import {
  trackBeginCheckout,
  trackCheckoutError,
  trackReservationConflict,
  trackSeatRemoved,
  trackSeatSelected,
  trackViewItem,
} from "../analytics/analytics";
import { cancelErrorMessage, useChangeSeats } from "../app/use-change-seats";
import {
  AppError,
  formatMoney,
  seatLabel,
  type SeatDto,
} from "../domain/models";
import { HoldCountdown } from "../components/hold-countdown";
import { SeatMap } from "../components/seat-map";
import { Button, Card, Notice } from "../components/ui";

// NOTE: This file only converts the markup/classes that live directly in
// EventPage.tsx. `Button`, `Card`, `Notice`, `SeatMap`, and `HoldCountdown`
// are separate components I don't have the source for, so I'm assuming they
// forward a `className` prop onto their root element (e.g. via a `cn()`
// merge) and passing Tailwind classes into them the same way the original
// passed custom class names ("primary", "wide", tone props, etc). If those
// components render their own hard-coded classes internally, they'll need
// their own Tailwind pass too — happy to do that if you share their source.

function MobileBookingBar({
  seatCount,
  totalLabel,
  pending,
  held,
  onContinue,
  onChangeSeats,
  onClearSelection,
}: {
  seatCount: number;
  totalLabel: string;
  pending: boolean;
  held?: boolean;
  onContinue: () => void;
  onChangeSeats?: () => void;
  onClearSelection?: () => void;
}) {
  return (
    <div className="fixed bottom-5 left-1/2 z-40 flex w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 items-center justify-between gap-4 rounded-2xl border border-slate-200 bg-white px-4 py-3 shadow-lg">
      <span className="flex flex-col leading-tight">
        <strong className="text-sm font-semibold text-slate-900">
          {seatCount} {held ? "držené" : "držená"}{" "}
          {seatCount === 1 ? "sedadlo" : "sedadla"}
        </strong>
        <small className="text-xs text-slate-500">{totalLabel}</small>
      </span>

      <div className="flex items-center gap-2">
        {held && onChangeSeats ? (
          <Button
            className="rounded-full border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 disabled:opacity-50"
            disabled={pending}
            onClick={onChangeSeats}
          >
            Změnit nebo zrušit výběr sedadel
          </Button>
        ) : null}
        <Button
          className="rounded-full bg-primary px-5 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-primary disabled:opacity-50"
          disabled={pending}
          onClick={onContinue}
        >
          Pokračovat
        </Button>

        {onClearSelection ? (
          <Button
            className="rounded-full bg-gray-500 px-5 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-gray-600 disabled:opacity-50"
            disabled={pending}
            onClick={onClearSelection}
          >
            Zrušit
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function EventPage() {
  const { service } = useRuntime();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const releasedSeatIds = useLocation({
    select: (location) => location.state.releasedSeatIds,
  });
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(releasedSeatIds),
  );
  const [activeCredentials, setActiveCredentials] = useState(() =>
    getActiveOrderCredentials(),
  );
  const seatMap = useQuery({
    queryKey: ["seat-map"],
    queryFn: () => service.getSeatMap(),
  });
  const eventId = seatMap.data?.event.id;
  const availability = useQuery({
    queryKey: ["seat-availability", eventId],
    queryFn: () => service.getSeatAvailability(eventId!),
    enabled: Boolean(eventId),
    refetchInterval: 5000,
    retry: false,
  });
  const seats = useMemo(() => {
    if (!seatMap.data || !availability.data) return [];
    const unavailable = new Map(
      availability.data.unavailable.map((seat) => [seat.id, seat]),
    );
    return seatMap.data.seats.map((seat): SeatDto => {
      const current = unavailable.get(seat.id);
      return {
        ...seat,
        status:
          seat.status === "RESERVED"
            ? "RESERVED"
            : (current?.status ?? "AVAILABLE"),
        holdExpiresAt: current?.holdExpiresAt,
      };
    });
  }, [seatMap.data, availability.data]);
  const activeOrder = useQuery({
    queryKey: ["active-order", activeCredentials?.orderId],
    queryFn: () => service.getOrder(activeCredentials!),
    enabled: Boolean(activeCredentials),
    retry: false,
  });

  useEffect(
    () =>
      service.subscribeToSeatChanges(() => {
        void queryClient.invalidateQueries({ queryKey: ["seat-availability"] });
        void queryClient.invalidateQueries({ queryKey: ["active-order"] });
      }),
    [queryClient, service],
  );

  useEffect(() => {
    if (!releasedSeatIds) return;
    void navigate({
      to: "/",
      replace: true,
      state: (state) => ({ ...state, releasedSeatIds: undefined }),
    });
  }, [navigate, releasedSeatIds]);

  useEffect(() => {
    if (!activeCredentials || activeOrder.isPending) return;
    if (activeOrder.isError || activeOrder.data?.status !== "PENDING") {
      clearActiveOrder(activeCredentials.orderId);
      setActiveCredentials(null);
      void queryClient.invalidateQueries({ queryKey: ["seat-map"] });
    }
  }, [
    activeCredentials,
    activeOrder.data?.status,
    activeOrder.isError,
    activeOrder.isPending,
    queryClient,
  ]);

  useEffect(() => {
    if (!availability.data || availability.isFetching) return;
    const available = new Set(
      seats
        .filter((seat) => seat.status === "AVAILABLE")
        .map((seat) => seat.id),
    );
    setSelected((current) => {
      const remaining = [...current].filter((seatId) => available.has(seatId));
      return remaining.length === current.size ? current : new Set(remaining);
    });
  }, [availability.data, availability.isFetching, seats, selected]);

  const selectedSeats = useMemo(
    () => seats.filter((seat) => selected.has(seat.id)),
    [seats, selected],
  );
  const heldOrder =
    activeOrder.data?.status === "PENDING" ? activeOrder.data : null;
  const ownedHeldIds = useMemo(
    () => new Set(heldOrder?.seats.map((seat) => seat.id) ?? []),
    [heldOrder],
  );

  const reserve = useMutation({
    mutationFn: () =>
      service.reserveSeats(
        seatMap.data!.event.id,
        [...selected],
        getSeatChangeContinuation() ?? undefined,
      ),
    onSuccess: async (reservation) => {
      trackBeginCheckout(seatMap.data!.event.id, seatMap.data!.event.name, reservation.seats);
      clearSeatChangeContinuation();
      rememberOrder({
        orderId: reservation.orderId,
        accessToken: reservation.accessToken,
      });
      await queryClient.invalidateQueries({ queryKey: ["seat-availability"] });
      await navigate({
        to: "/pokladna/$orderId",
        params: { orderId: reservation.orderId },
      });
    },
    onError: (error) => {
      if (error instanceof AppError && error.code === "SEAT_UNAVAILABLE")
        trackReservationConflict(seatMap.data!.event.id, selected.size);
      else trackCheckoutError("reserve", error instanceof AppError ? error.code : undefined);
      if (error instanceof AppError && error.code === "HOLD_WINDOW_EXPIRED")
        clearSeatChangeContinuation();
      void queryClient.invalidateQueries({ queryKey: ["seat-availability"] });
    },
  });

  const viewedEvent = seatMap.data?.event;
  useEffect(() => {
    if (viewedEvent) trackViewItem(viewedEvent.id, viewedEvent.name);
  }, [viewedEvent]);

  const changeSeats = useChangeSeats();
  const changeHeldSeats = () => {
    changeSeats.confirmChange(activeCredentials!, {
      onSuccess: () => {
        setSelected(new Set(heldOrder?.seats.map((seat) => seat.id)));
        setActiveCredentials(null);
      },
    });
  };

  const toggle = (seat: SeatDto) => {
    if (heldOrder) return;
    // Tracked outside the state updater, which React may run twice.
    if (selected.has(seat.id)) trackSeatRemoved(seatMap.data!.event.id, seat, selected.size - 1);
    else if (selected.size < 10) trackSeatSelected(seatMap.data!.event.id, seat, selected.size + 1);
    setSelected((current) => {
      const next = new Set(current);

      if (next.has(seat.id)) {
        next.delete(seat.id);
        return next;
      }

      if (next.size >= 10) {
        return current;
      }

      next.add(seat.id);
      return next;
    });
  };

  if (seatMap.isPending || (seatMap.data && availability.isPending))
    return (
      <div className="px-4 py-8">
        <div className="h-[520px] animate-pulse rounded-2xl bg-slate-200" />
      </div>
    );
  if (!seatMap.data || (!availability.data && availability.isError))
    return (
      <div className="px-4 py-8">
        <Notice className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          Dostupnost míst nelze načíst. Zkontrolujte připojení a obnovte
          stránku.
        </Notice>
      </div>
    );

  const { event } = seatMap.data;
  const availabilityUnavailable = availability.isError || seatMap.isError;
  const cartSeats = heldOrder?.seats ?? selectedSeats;
  const total =
    heldOrder?.totalMinor ??
    selectedSeats.reduce((sum, seat) => sum + seat.priceMinor, 0);
  const reserveError =
    reserve.error instanceof AppError
      ? reserve.error.message
      : reserve.error
        ? "Reservation failed. Please try again."
        : null;
  const clearSelection = () => {
    if (!selected.size) return;
    if (!window.confirm("Opravdu chcete zrušit výběr sedadel?")) return;
    setSelected(new Set());
  };

  const continueCheckout = () => {
    if (heldOrder && activeCredentials) {
      void navigate({
        to: "/pokladna/$orderId",
        params: { orderId: activeCredentials.orderId },
      });
    } else if (!availabilityUnavailable) {
      reserve.mutate();
    }
  };

  const pluralizeSeats = (count: number) => {
    const mod10 = count % 10;
    const mod100 = count % 100;

    const word =
      count === 1
        ? "místo"
        : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)
          ? "místa"
          : "míst";

    return `${count} ${word}`;
  };

  return (
    <div className="p-0 md:p-6">
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_320px] lg:gap-8">
        <div className="min-w-0">
          {/* MAP */}
          <div className="overflow-hidden rounded-2xl border border-slate-200 bg-slate-50 shadow-sm">
            <div className="p-3 bg-white">
            <div className=" px-5 py-3">
              <div className="flex items-center justify-between flex-wrap gap-4">
                <span className="text-sm font-medium text-slate-700">
                  Vyberte svá místa
                  <span className="flex items-center gap-2 text-sm font-medium text-emerald-600">
                    <i className="inline-block h-2 w-2 rounded-full bg-emerald-500" />
                    {seats.filter((seat) => seat.status === "AVAILABLE").length}{" "}
                    dostupných míst
                  </span>
                </span>

                <span className="text-xs text-slate-400">
                  Klikněte na místo pro jeho výběr
                </span>
              </div>
            </div>

            {availabilityUnavailable ? (
              <Notice className="mx-5 my-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
                Dostupnost míst se nepodařilo aktualizovat. Rezervace je do
                obnovení připojení pozastavena.
                <Button
                  type="button"
                  className="ml-2 underline"
                  onClick={() => {
                    void seatMap.refetch();
                    void availability.refetch();
                  }}
                >
                  Zkusit znovu
                </Button>
              </Notice>
            ) : null}

            {/* LEGEND */}
            <div
              className="border-b border-slate-200 px-5 py-3 flex flex-wrap items-center justify-start  gap-x-6 gap-y-2 text-xs text-slate-500 bg-white sm:justify-start"
              aria-label="Seat map legend"
            >
              <span className="flex items-center gap-2">
                <i className="h-2.5 w-2.5 rounded-full border border-slate-300 bg-white" />
                Dostupné
              </span>

              <span className="flex items-center gap-2">
                <i className="h-2.5 w-2.5 rounded-full bg-primary" />
                Vybrané
              </span>

              <span className="flex items-center gap-2">
                <i className="h-2.5 w-2.5 rounded-full bg-amber-400" />
                Aktuálně někým v držení
              </span>

              <span className="flex items-center gap-2">
                <i className="h-2.5 w-2.5 rounded-full bg-amber-600" />
                Vámi držené (čeká na dokončení nákupu)
              </span>

              <span className="flex items-center gap-2">
                <i className="h-2.5 w-2.5 rounded-full bg-slate-300" />
                Již obsazené
              </span>
              <span className="flex items-center gap-2">
                <i className="h-2.5 w-2.5 rounded-full bg-slate-500" />
                Rezervace pořadatele
              </span>
            </div>
            </div>

            <div className="min-h-auto p-3 sm:p-6 lg:min-h-[650px]">
              <SeatMap
                seats={seats}
                selected={selected}
                ownedHeld={ownedHeldIds}
                selectionLocked={Boolean(heldOrder)}
                onToggle={toggle}
              />
            </div>
          </div>
        </div>

        {/* BOOKING SUMMARY */}
        <Card className="sticky top-4 h-fit rounded-2xl border border-slate-200 bg-white p-5 shadow-sm lg:p-6">
          <p className="text-xs font-semibold uppercase tracking-wide text-primary">
            {heldOrder ? "Vámi držená místa" : "Váš výběr"}
          </p>
          <h2 className="mt-1 text-xl font-semibold text-slate-900">
            {activeCredentials && activeOrder.isPending
              ? "Obnovuje se vaše držení..."
              : cartSeats.length
                ? `${heldOrder ? "Držená " : ""}${pluralizeSeats(cartSeats.length)}`
                : "Žádná místa nejsou vybrána"}
          </h2>
          {cartSeats.length ? (
            <ul className="mt-4 flex flex-col gap-2 text-sm">
              {cartSeats.map((seat) => (
                <li
                  key={seat.id}
                  className="flex items-center justify-between text-slate-700"
                >
                  <span>{seatLabel(seat)}</span>
                  <strong className="font-semibold text-slate-900">
                    {formatMoney(seat.priceMinor, seat.currency)}
                  </strong>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-3 text-sm text-slate-500">
              Klikněte na libovolné dostupné místo v plánu. Můžete rezervovat až
              10 míst.
            </p>
          )}
          <div className="mt-4 flex items-center justify-between border-t border-slate-200 pt-4">
            <span className="text-sm font-medium text-slate-600">Celkem</span>
            <strong className="text-lg font-semibold text-slate-900">
              {formatMoney(total, event.currency)}
            </strong>
          </div>
          {heldOrder ? (
            <Notice className="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
              Tato místa jsou držena pro tuto relaci prohlížeče. Dokončete nákup
              před vypršením časovače.
            </Notice>
          ) : null}
          {heldOrder ? (
            <div className="mt-4">
              <HoldCountdown
                expiresAt={heldOrder.expiresAt}
                onExpired={() => {
                  void activeOrder.refetch();
                  void queryClient.invalidateQueries({
                    queryKey: ["seat-map"],
                  });
                }}
              />
            </div>
          ) : null}
          {heldOrder ? (
            <Button
              className="mt-4 w-full rounded-full border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
              disabled={changeSeats.isPending}
              onClick={changeHeldSeats}
            >
              {changeSeats.isPending ? "Uvolňuji sedadla…" : "Změnit sedadla"}
            </Button>
          ) : null}
          {!heldOrder && selected.size ? (
            <Button
              className="mt-4 w-full rounded-full border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
              disabled={reserve.isPending}
              onClick={clearSelection}
            >
              Zrušit výběr sedadel
            </Button>
          ) : null}
          {changeSeats.error ? (
            <Notice className="mt-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
              {cancelErrorMessage(changeSeats.error)}
            </Notice>
          ) : null}
          {changeSeats.dialog}
          {reserveError ? (
            <Notice className="mt-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
              {reserveError}
            </Notice>
          ) : null}
          <Button
            className="my-4 w-full rounded-full bg-primary px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-primary disabled:cursor-not-allowed disabled:opacity-50"
            disabled={
              heldOrder
                ? false
                : !selected.size || reserve.isPending || availabilityUnavailable
            }
            onClick={continueCheckout}
          >
            {heldOrder
              ? "Pokračovat k platbě"
              : reserve.isPending
                ? "Rezervuji..."
                : "Rezervovat a pokračovat"}
          </Button>
          <p className="flex items-center gap-2 text-xs text-slate-500">
            <ShieldCheck size={17} className="shrink-0 text-slate-400" />
            Místa Vám jsou držena po dobu 10 minut.
          </p>
          <img
            src="/galavecer.webp"
            alt="Plakát galavečera"
            className="mt-4 w-full rounded-xl"
            loading="lazy"
          />
        </Card>
      </div>

      {cartSeats.length ? (
        <MobileBookingBar
          seatCount={cartSeats.length}
          totalLabel={formatMoney(total, event.currency)}
          pending={
            reserve.isPending ||
            changeSeats.isPending ||
            (!heldOrder && availabilityUnavailable)
          }
          held={Boolean(heldOrder)}
          onContinue={continueCheckout}
          onChangeSeats={heldOrder ? changeHeldSeats : undefined}
          onClearSelection={
            !heldOrder && selected.size ? clearSelection : undefined
          }
        />
      ) : null}
    </div>
  );
}
