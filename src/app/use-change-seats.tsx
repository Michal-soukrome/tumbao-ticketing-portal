import { useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ConfirmDialog } from "../components/confirm-dialog";
import { trackReservationCancelled } from "../analytics/analytics";
import { AppError } from "../domain/models";
import { clearActiveOrder, clearSeatChangeContinuation, rememberSeatChange, setFlashNotice } from "./order-session";
import { useRuntime } from "./runtime-context";
import type { OrderCredentials } from "../services/ticketing-service";

// "change": release the hold so the seats can be re-picked. "cancel": abandon the order (clean map + notice).
export type ReleaseMode = "change" | "cancel";

export function cancelErrorMessage(error: unknown) {
  if (error instanceof AppError && error.code === "PAYMENT_PROVIDER_UNAVAILABLE")
    return "Platbu se nepodařilo bezpečně ukončit u poskytovatele plateb. Rezervace zůstává beze změny, zkuste to prosím za chvíli znovu.";
  if (error instanceof AppError && error.code === "ORDER_NOT_CANCELLABLE")
    return "Tuto objednávku už nelze zrušit – mohla být zaplacena nebo vypršet. Zkontrolujte její stav.";
  return "Držená místa nemohla být uvolněna. Zkuste to prosím znovu.";
}

export function useChangeSeats() {
  const { service } = useRuntime();
  const queryClient = useQueryClient();
  const [pending, setPending] = useState<{
    credentials: OrderCredentials;
    mode: ReleaseMode;
    options?: Parameters<typeof mutation.mutate>[1];
  } | null>(null);

  const mutation = useMutation({
    mutationFn: (credentials: OrderCredentials) => service.cancelOrder(credentials),
    onSuccess: async (_result, credentials) => {
      clearActiveOrder(credentials.orderId);
      await queryClient.invalidateQueries({ queryKey: ["seat-availability"] });
      queryClient.removeQueries({ queryKey: ["active-order", credentials.orderId] });
    },
    onError: () => {
      // The order may have been paid or expired meanwhile: show its real state instead of a stale one.
      void queryClient.invalidateQueries({ queryKey: ["order"] });
      void queryClient.invalidateQueries({ queryKey: ["active-order"] });
    },
  });

  const confirmChange = (
    credentials: OrderCredentials,
    options?: Parameters<typeof mutation.mutate>[1],
    mode: ReleaseMode = "change",
  ) => setPending({ credentials, mode, options });

  const dialog: ReactNode = (
    <ConfirmDialog
      open={Boolean(pending)}
      title={pending?.mode === "cancel" ? "Zrušit objednávku?" : "Uvolnit rezervaci?"}
      confirmLabel={pending?.mode === "cancel" ? "Zrušit objednávku" : "Uvolnit a změnit sedadla"}
      cancelLabel="Ponechat rezervaci"
      busy={mutation.isPending}
      onCancel={() => setPending(null)}
      onConfirm={() => {
        if (!pending) return;
        const { credentials, mode, options } = pending;
        mutation.mutate(credentials, {
          ...options,
          onSuccess: (...args) => {
            // Changing seats continues the same hold window (the server keeps the old deadline);
            // abandoning the order starts from scratch: a later reservation gets a fresh hold.
            trackReservationCancelled(mode === "cancel" ? "customer_cancel" : "seat_change", 1);
            if (mode === "cancel") {
              clearSeatChangeContinuation();
              setFlashNotice("cancelled");
            } else rememberSeatChange(credentials);
            setPending(null);
            options?.onSuccess?.(...args);
          },
          onError: (...args) => {
            setPending(null);
            options?.onError?.(...args);
          },
        });
      }}
    >
      {pending?.mode === "cancel"
        ? "Rezervace bude zrušena, nezaplacená platba ukončena a místa si může koupit někdo jiný."
        : "Změnou uvolníte rezervaci a místa si může koupit někdo jiný. Zadané údaje v pokladně se neuloží."}
    </ConfirmDialog>
  );

  return { ...mutation, confirmChange, dialog };
}
