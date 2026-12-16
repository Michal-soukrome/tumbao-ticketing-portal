import { useMutation, useQueryClient } from "@tanstack/react-query";
import { clearActiveOrder, rememberSeatChange } from "./order-session";
import { useRuntime } from "./runtime-context";
import type { OrderCredentials } from "../services/ticketing-service";

export function useChangeSeats() {
  const { service } = useRuntime();
  const queryClient = useQueryClient();

  const mutation = useMutation({
    mutationFn: (credentials: OrderCredentials) => service.cancelOrder(credentials),
    onSuccess: async (_result, credentials) => {
      rememberSeatChange(credentials);
      clearActiveOrder(credentials.orderId);
      await queryClient.invalidateQueries({ queryKey: ["seat-availability"] });
      queryClient.removeQueries({ queryKey: ["active-order", credentials.orderId] });
    },
  });

  const confirmChange = (
    credentials: OrderCredentials,
    options?: Parameters<typeof mutation.mutate>[1],
  ) => {
    if (!window.confirm("Změnou uvolníte rezervaci a místa si může koupit někdo jiný. Zadané údaje v pokladně se neuloží. Pokračovat?")) return;
    mutation.mutate(credentials, options);
  };

  return { ...mutation, confirmChange };
}
