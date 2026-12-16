// @vitest-environment jsdom
import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { SeatDto, SeatMapDto } from "../../src/domain/models";

const mocks = vi.hoisted(() => ({
  getSeatMap: vi.fn(),
  getSeatAvailability: vi.fn(),
  subscribeToSeatChanges: vi.fn(() => () => {}),
}));

vi.mock("../../src/app/runtime-context", () => ({
  useRuntime: () => ({ service: mocks }),
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  // EventPage reads router state through a selector; a fresh visit carries no state.
  useLocation: ({ select }: { select: (location: { state: Record<string, unknown> }) => unknown }) =>
    select({ state: {} }),
}));
vi.mock("../../src/components/seat-map", async () => {
  const { createElement } = await import("react");
  return {
    SeatMap: ({ seats, onToggle }: { seats: SeatDto[]; onToggle: (seat: SeatDto) => void }) => {
      const seat = seats[0];
      if (!seat) return null;
      return createElement(
        "button",
        { onClick: () => onToggle(seat), "data-testid": "seat" },
        seat.status,
      );
    },
  };
});

import { EventPage } from "../../src/routes/event-page";

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it("refreshes availability and blocks new reservations when refresh fails", async () => {
  const seatMap: SeatMapDto = {
    event: {
      id: "event",
      name: "Event",
      eventDate: "2027-05-29",
      venue: "Venue",
      timezone: "Europe/Prague",
      currency: "CZK",
    },
    seats: [{
      id: "seat",
      section: "A",
      rowLabel: "1",
      seatNumber: "1",
      priceCategory: "1",
      priceMinor: 10000,
      currency: "CZK",
      x: 0,
      y: 0,
      rotation: 0,
      accessible: false,
      status: "AVAILABLE",
    }],
    serverTime: "2026-12-02T00:00:00Z",
  };
  mocks.getSeatMap.mockResolvedValue(seatMap);
  mocks.getSeatAvailability
    .mockResolvedValueOnce({ unavailable: [] })
    .mockResolvedValueOnce({ unavailable: [{ id: "seat", status: "HELD" }] });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(createElement(QueryClientProvider, { client }, createElement(EventPage)));

  await waitFor(() => expect(screen.getByTestId("seat").textContent).toBe("AVAILABLE"));
  await waitFor(
    () => expect(screen.getByTestId("seat").textContent).toBe("HELD"),
    { timeout: 8000 },
  );
  expect(mocks.getSeatMap).toHaveBeenCalledTimes(1);

  mocks.getSeatAvailability.mockRejectedValue(new Error("offline"));
  await client.invalidateQueries({ queryKey: ["seat-availability"] });
  await waitFor(() => expect(screen.getByText(/Rezervace je do/)).toBeTruthy());
  fireEvent.click(screen.getByTestId("seat"));
  const reserve = screen.getByRole("button", { name: "Rezervovat a pokračovat" });
  expect(reserve).toBeInstanceOf(HTMLButtonElement);
  expect(reserve.hasAttribute("disabled")).toBe(true);
}, 12000);
