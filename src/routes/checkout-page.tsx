import { zodResolver } from "@hookform/resolvers/zod";
import { useEffect } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { CreditCard, LockKeyhole } from "lucide-react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import {
  currentEvent,
  trackAddPaymentInfo,
  trackCheckoutError,
  trackPaymentIncomplete,
} from "../analytics/analytics";
import { getOrderCredentials } from "../app/order-session";
import { useRuntime } from "../app/runtime-context";
import { cancelErrorMessage, useChangeSeats } from "../app/use-change-seats";
import { HoldCountdown } from "../components/hold-countdown";
import {
  Button,
  Card,
  EmptyState,
  Field,
  Input,
  Notice,
} from "../components/ui";
import {
  AppError,
  formatMoney,
  orderStatusLabel,
  seatLabel,
} from "../domain/models";

// NOTE: same caveat as the other pages — `Button`, `Card`, `EmptyState`,
// `Field`, `Input`, and `Notice` come from "../components/ui" and I'm
// assuming they forward `className` onto their root element. `Field` and
// `Input` weren't given any custom classes in the original either, so I've
// left them as-is; if their internals need Tailwind too, send the source
// over.

const customerSchema = z.object({
  name: z.string().trim().min(2, "Zadejte své celé jméno."),
  email: z.email("Zadejte platnou e-mailovou adresu."),
  phone: z.string().trim().optional(),
  billingCompany: z.string().trim().optional(),
  billingTaxId: z.string().trim().optional(),
});
type CustomerForm = z.infer<typeof customerSchema>;

export function CheckoutPage({ orderId }: { orderId: string }) {
  const credentials = getOrderCredentials(orderId);
  const { service, testMode } = useRuntime();
  const navigate = useNavigate();
  const changeSeats = useChangeSeats();
  const order = useQuery({
    queryKey: ["order", orderId],
    queryFn: () => service.getOrder(credentials!),
    enabled: Boolean(credentials),
    // A payment may be completed (or the hold may lapse) while this page is open, e.g. after the customer came
    // back from the payment page: keep asking the backend, which alone decides.
    refetchInterval: (query) => (query.state.data?.status === "PENDING" ? 5000 : false),
  });
  const form = useForm<CustomerForm>({
    resolver: zodResolver(customerSchema),
    defaultValues: {
      name: "",
      email: "",
      phone: "",
      billingCompany: "",
      billingTaxId: "",
    },
  });
  // Returning from the provider's page (Back arrow) lands here with ?payment=incomplete.
  const returnedUnpaid = new URLSearchParams(window.location.search).get("payment") === "incomplete";
  // The details were saved on the order before the payment started: restore them (the access token proves ownership).
  const savedCustomer = order.data?.customer;
  const formReset = form.reset;
  useEffect(() => {
    if (!savedCustomer) return;
    formReset({
      name: savedCustomer.name ?? "",
      email: savedCustomer.email ?? "",
      phone: savedCustomer.phone ?? "",
      billingCompany: savedCustomer.billingCompany ?? "",
      billingTaxId: savedCustomer.billingTaxId ?? "",
    });
  }, [savedCustomer, formReset]);
  const submit = useMutation({
    mutationFn: async (customer: CustomerForm) => {
      if (!credentials)
        throw new AppError("ORDER_NOT_FOUND", "Přístup k objednávce chybí.");
      await service.updateCustomer(credentials, customer);
      return service.startPayment(credentials);
    },
    onSuccess: async (result) => {
      if (result.kind === "redirect") {
        if (order.data) {
          const event = currentEvent();
          trackAddPaymentInfo(event.id, event.name, order.data.seats);
        }
        window.location.assign(result.url);
      }
      else await navigate({ to: "/objednavka/$orderId", params: { orderId } });
    },
    onError: (error) => trackCheckoutError("payment", error instanceof AppError ? error.code : undefined),
  });
  const orderStatus = order.data?.status;
  useEffect(() => {
    if (orderStatus === "PAID") void navigate({ to: "/objednavka/$orderId", params: { orderId }, replace: true });
  }, [orderStatus, orderId, navigate]);
  useEffect(() => {
    if (returnedUnpaid && order.data?.status === "PENDING") trackPaymentIncomplete(orderId);
  }, [returnedUnpaid, order.data?.status, orderId]);

  if (!credentials)
    return (
      <div className=" px-4 py-8">
        <EmptyState title="Přístup k objednávce chybí">
          <p className="text-sm text-slate-600">
            Vraťte se na mapu sedadel a vytvořte novou rezervaci.
          </p>
          <Link
            to="/"
            className="mt-2 inline-block text-sm font-medium text-rose-600 hover:text-rose-700 hover:underline"
          >
            Vybrat sedadla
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
          Tuto objednávku se nepodařilo načíst.
        </Notice>
      </div>
    );
  if (order.data.status !== "PENDING")
    return (
      <div className=" px-4 py-8">
        <EmptyState title={orderStatusLabel(order.data.status)}>
          {order.data.status === "EXPIRED" || order.data.status === "CANCELLED" ? (
            <p className="text-sm text-slate-600">
              {order.data.status === "EXPIRED"
                ? "Rezervace vypršela a sedadla byla uvolněna."
                : "Objednávka byla zrušena a sedadla jsou znovu k dispozici."}{" "}
              Vyberte prosím sedadla znovu.
            </p>
          ) : null}
          <Link
            to={order.data.status === "EXPIRED" || order.data.status === "CANCELLED" ? "/" : "/objednavka/$orderId"}
            params={{ orderId }}
            className="mt-2 inline-block text-sm font-medium text-rose-600 hover:text-rose-700 hover:underline"
          >
            {order.data.status === "EXPIRED" || order.data.status === "CANCELLED" ? "Vybrat sedadla znovu" : "Zobrazit stav objednávky"}
          </Link>
        </EmptyState>
      </div>
    );

  const error =
    submit.error instanceof AppError
      ? submit.error.message
      : submit.error
        ? "Platbu se nepodařilo zahájit."
        : null;

  return (
    <div className="mx-auto max-w-5xl px-4 py-8">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-primary">
            Pokladna · {order.data.orderNumber}
          </p>
          <h1 className="mt-1 text-3xl font-bold text-slate-900">Vaše údaje</h1>
        </div>
        <HoldCountdown
          expiresAt={order.data.expiresAt}
          onExpired={() => void order.refetch()}
        />
      </div>
      {returnedUnpaid ? (
        <Notice
          tone="warning"
          className="mb-6 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800"
        >
          Platba nebyla dokončena. Rezervace stále platí do původního času – můžete platbu zopakovat, nebo objednávku zrušit.
        </Notice>
      ) : null}
      <div className="grid grid-cols-1 gap-8 lg:grid-cols-[1fr_340px]">
        <Card className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
          <form
            onSubmit={form.handleSubmit((values) => submit.mutate(values))}
            className="flex flex-col gap-4"
          >
            <Field
              label="Celé jméno"
              error={form.formState.errors.name?.message}
            >
              <Input autoComplete="name" {...form.register("name")} />
            </Field>
            <Field label="E-mail" error={form.formState.errors.email?.message}>
              <Input
                type="email"
                autoComplete="email"
                {...form.register("email")}
              />
            </Field>
            <Field
              label="Telefon (volitelné)"
              error={form.formState.errors.phone?.message}
            >
              <Input
                type="tel"
                autoComplete="tel"
                {...form.register("phone")}
              />
            </Field>
            <details className="group rounded-xl border border-slate-200 px-4 py-3">
              <summary className="cursor-pointer text-sm font-medium text-slate-700 marker:content-none">
                Fakturační údaje společnosti (volitelné)
              </summary>
              <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field label="Společnost">
                  <Input {...form.register("billingCompany")} />
                </Field>
                <Field label="DIČ">
                  <Input {...form.register("billingTaxId")} />
                </Field>
              </div>
            </details>
            {testMode ? (
              <Notice className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
                Testovací platba je lokální. Tlačítko Zaplatit okamžitě dokončí
                tuto objednávku a vytvoří vstupenky.
              </Notice>
            ) : (
              <Notice className="flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-600">
                <LockKeyhole size={17} className="shrink-0 text-slate-400" />{" "}
                Budete pokračovat na zabezpečenou stránku poskytovatele plateb.
              </Notice>
            )}
            {error ? (
              <Notice className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
                {error}
              </Notice>
            ) : null}
            <p className="text-sm text-slate-600">
              Odesláním objednávky s povinností platby souhlasíte
              s{" "}
              <Link to="/podminky" className="text-rose-700 underline">
                obchodními podmínkami
              </Link>
              . Informace o zpracování vašich údajů najdete v{" "}
              <Link to="/gdpr" className="text-rose-700 underline">
                ochraně osobních údajů
              </Link>
              .
            </p>
            <Button
              className="mt-2 flex w-full items-center justify-center gap-2 rounded-full bg-primary px-4 py-3 text-base font-semibold text-white shadow-sm transition hover:bg-primary disabled:cursor-not-allowed disabled:opacity-50"
              type="submit"
              disabled={submit.isPending || changeSeats.isPending}
            >
              <CreditCard size={19} />{" "}
              {submit.isPending
                ? "Zpracovávám…"
                : testMode
                  ? `Zaplatit ${formatMoney(order.data.totalMinor, order.data.currency)}`
                  : "Pokračovat k platbě"}
            </Button>
          </form>
        </Card>
        <Card className="sticky top-4 h-fit rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
          <p className="text-xs font-semibold uppercase tracking-wide text-primary">
            Rezervovaná místa
          </p>
          <div>
            <h2 className="mt-1 text-xl font-semibold text-slate-900">
              {order.data.seats.length}{" "}
              {order.data.seats.length === 1
                ? "vstupenka"
                : order.data.seats.length >= 2 && order.data.seats.length <= 4
                  ? "vstupenky"
                  : "vstupenek"}
            </h2>
            <button
              className="mt-2 rounded-full bg-gray-500 px-4 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-gray-600 disabled:opacity-50"
              type="button"
              disabled={changeSeats.isPending || submit.isPending}
              onClick={() =>
                changeSeats.confirmChange(credentials, {
                  onSuccess: () =>
                    navigate({
                      to: "/",
                      state: {
                        releasedSeatIds: order.data.seats.map(
                          (seat) => seat.id,
                        ),
                      },
                    }),
                })
              }
            >
              {changeSeats.isPending
                ? "Uvolňuji sedadla…"
                : "Změnit nebo zrušit výběr sedadel"}
            </button>
            <button
              className="mt-2 block rounded-full border border-rose-300 bg-white px-4 py-2 text-sm font-semibold text-rose-700 transition hover:bg-rose-50 disabled:opacity-50"
              type="button"
              data-testid="cancel-order"
              disabled={changeSeats.isPending || submit.isPending}
              onClick={() =>
                changeSeats.confirmChange(
                  credentials,
                  { onSuccess: () => navigate({ to: "/" }) },
                  "cancel",
                )
              }
            >
              Zrušit objednávku
            </button>
            {changeSeats.error ? (
              <Notice className="mt-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
                {cancelErrorMessage(changeSeats.error)}
              </Notice>
            ) : null}
            {changeSeats.dialog}
          </div>
          <ul className="mt-4 flex flex-col gap-2 text-sm">
            {order.data.seats.map((seat) => (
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
          <div className="mt-4 flex items-center justify-between border-t border-slate-200 pt-4">
            <span className="text-sm font-medium text-slate-600">Celkem</span>
            <strong className="text-lg font-semibold text-slate-900">
              {formatMoney(order.data.totalMinor, order.data.currency)}
            </strong>
          </div>
        </Card>
      </div>
    </div>
  );
}
