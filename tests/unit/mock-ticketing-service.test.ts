import { beforeEach, describe, expect, it } from "vitest";
import {
  createMemoryStorage,
  MockTicketingService,
} from "../../src/test-mode/mock-ticketing-service";
import venueSeats from "../../data/seats_from_xlsx.json";

const eventId = "00000000-0000-4000-8000-000000000001";

describe("MockTicketingService", () => {
  let now: number;
  let service: MockTicketingService;

  beforeEach(() => {
    now = Date.parse("2026-08-20T12:00:00Z");
    service = new MockTicketingService(createMemoryStorage(), () => now);
  });

  it("matches every source seat's identity, coordinates, price and reservation", async () => {
    const { seats } = await service.getSeatMap();
    expect(seats).toHaveLength(791);
    expect(seats.filter((seat) => seat.status === "RESERVED")).toHaveLength(24);
    const byId = new Map(seats.map((seat) => [seat.id, seat]));
    expect(byId.size).toBe(791);
    for (const source of venueSeats) {
      const section = source.side ? `${source.sector}-${source.side}` : source.sector;
      const row = source.row ?? source.gridRow - 21;
      expect(byId.get(`seat-${section}-${row}-${source.seat}`)).toMatchObject({
        section,
        rowLabel: String(row),
        seatNumber: String(source.seat),
        priceCategory: source.color,
        priceMinor: (source.priceCzk ?? 0) * 100,
        x: 40 + (source.gridCol - 1) * 12,
        y: 50 + (source.gridRow - 4) * 13,
        ...(source.reserved ? { status: "RESERVED" } : {}),
      });
    }
    const reserved = seats.find((seat) => seat.status === "RESERVED");
    if (!reserved) throw new Error("Expected an organizer-reserved seat");
    await expect(service.reserveSeats(eventId, [reserved.id])).rejects.toMatchObject({
      code: "SEAT_UNAVAILABLE",
    });
  });

  it("atomically rejects a second reservation for an allocated seat", async () => {
    const map = await service.getSeatMap();
    const seat = map.seats.find(
      (candidate) => candidate.status === "AVAILABLE",
    )!;
    await service.reserveSeats(eventId, [seat.id]);

    await expect(
      service.reserveSeats(eventId, [seat.id]),
    ).rejects.toMatchObject({
      code: "SEAT_UNAVAILABLE",
      seatIds: [seat.id],
    });
  });

  it("releases all held seats when an order expires", async () => {
    const map = await service.getSeatMap();
    const seatIds = map.seats
      .filter((seat) => seat.status === "AVAILABLE")
      .slice(0, 2)
      .map((seat) => seat.id);
    const reservation = await service.reserveSeats(eventId, seatIds);
    now = new Date(reservation.expiresAt).getTime() + 1;

    const expired = await service.getOrder({
      orderId: reservation.orderId,
      accessToken: reservation.accessToken,
    });
    expect(expired.status).toBe("EXPIRED");
    const refreshed = await service.getSeatMap();
    expect(
      refreshed.seats
        .filter((seat) => seatIds.includes(seat.id))
        .every((seat) => seat.status === "AVAILABLE"),
    ).toBe(true);
  });

  it("keeps the original hold deadline when changing seats", async () => {
    const map = await service.getSeatMap();
    const seatIds = map.seats
      .filter((seat) => seat.status === "AVAILABLE")
      .slice(0, 3)
      .map((seat) => seat.id);
    const first = await service.reserveSeats(eventId, [seatIds[0]!]);
    const previousCredentials = {
      orderId: first.orderId,
      accessToken: first.accessToken,
    };
    await service.cancelOrder(previousCredentials);

    now += 5 * 60 * 1000;
    const changed = await service.reserveSeats(
      eventId,
      [seatIds[1]!],
      previousCredentials,
    );
    expect(changed.expiresAt).toBe(first.expiresAt);

    now = Date.parse(first.expiresAt) + 1;
    await expect(
      service.reserveSeats(eventId, [seatIds[2]!], previousCredentials),
    ).rejects.toMatchObject({ code: "HOLD_WINDOW_EXPIRED" });
    const newReservation = await service.reserveSeats(eventId, [seatIds[2]!]);
    expect(newReservation.expiresAt).toBe(
      new Date(now + 10 * 60 * 1000).toISOString(),
    );
  });

  it("reports current unavailable seats without exposing order credentials", async () => {
    const map = await service.getSeatMap();
    const seat = map.seats.find((candidate) => candidate.status === "AVAILABLE");
    if (!seat) throw new Error("Expected an available seat");
    const reservation = await service.reserveSeats(eventId, [seat.id]);
    const held = await service.getSeatAvailability(eventId);
    expect(held.unavailable.find((entry) => entry.id === seat.id)).toEqual({
      id: seat.id,
      status: "HELD",
      holdExpiresAt: reservation.expiresAt,
    });

    now = Date.parse(reservation.expiresAt) + 1;
    const expired = await service.getSeatAvailability(eventId);
    expect(expired.unavailable.some((entry) => entry.id === seat.id)).toBe(false);
    await expect(service.getSeatAvailability("invalid")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
  });

  it("simulates payment, sold allocations, and one ticket per seat", async () => {
    const map = await service.getSeatMap();
    const seatIds = map.seats
      .filter((seat) => seat.status === "AVAILABLE")
      .slice(0, 2)
      .map((seat) => seat.id);
    const reservation = await service.reserveSeats(eventId, seatIds);
    const credentials = {
      orderId: reservation.orderId,
      accessToken: reservation.accessToken,
    };
    await service.updateCustomer(credentials, {
      name: "Ada Lovelace",
      email: "ada@example.test",
    });
    const payment = await service.startPayment(credentials);

    expect(payment.kind).toBe("paid");
    if (payment.kind !== "paid") return;
    expect(payment.order.status).toBe("PAID");
    expect(payment.order.tickets).toHaveLength(2);
    const codes = payment.order.tickets.map((ticket) => ticket.ticketCode);
    expect(new Set(codes).size).toBe(2);
    for (const code of codes) {
      expect(code).toMatch(/^TUM-(?:[0-9A-F]{8}-){3}[0-9A-F]{8}$/);
    }
    const firstCode = codes[0];
    if (!firstCode) throw new Error("Expected a ticket code");
    expect((await service.checkinTicket(firstCode.toLowerCase())).result).toBe(
      "CHECKED_IN",
    );
    expect((await service.checkinTicket(firstCode)).result).toBe("ALREADY_USED");
    expect(
      (await service.getSeatMap()).seats
        .filter((seat) => seatIds.includes(seat.id))
        .every((seat) => seat.status === "SOLD"),
    ).toBe(true);
  });

  it("checks a ticket in exactly once", async () => {
    const first = await service.checkinTicket("TUM-DEMO-001");
    const second = await service.checkinTicket("TUM-DEMO-001");
    expect(first.result).toBe("CHECKED_IN");
    expect(second.result).toBe("ALREADY_USED");
  });

  it("lists each paid order's ticket codes, seats, and current check-in status", async () => {
    const map = await service.getSeatMap();
    const seatIds = map.seats
      .filter((seat) => seat.status === "AVAILABLE")
      .slice(0, 2)
      .map((seat) => seat.id);
    const reservation = await service.reserveSeats(eventId, seatIds);
    const credentials = {
      orderId: reservation.orderId,
      accessToken: reservation.accessToken,
    };
    const pending = (await service.listOrders()).find(
      (order) => order.id === reservation.orderId,
    );
    expect(pending?.tickets).toEqual([]);
    await service.updateCustomer(credentials, {
      name: "Ada Lovelace",
      email: "ada@example.test",
    });
    const payment = await service.startPayment(credentials);
    if (payment.kind !== "paid") throw new Error("Expected a paid order");
    const firstTicket = payment.order.tickets[0];
    if (!firstTicket) throw new Error("Expected a ticket");
    await service.checkinTicket(firstTicket.ticketCode);

    const paid = (await service.listOrders()).find(
      (order) => order.id === reservation.orderId,
    );
    expect(paid?.tickets).toEqual(
      payment.order.tickets.map(({ ticketCode, seat }, index) => ({
        ticketCode,
        seat,
        status: index === 0 ? "CHECKED_IN" : "VALID",
      })),
    );
    expect(paid?.tickets?.map((ticket) => ticket.seat.id)).toEqual(seatIds);
  });

  it("pages and searches orders by number, customer and ticket code", async () => {
    const all = await service.listOrders({ limit: 1000 });
    expect(await service.listOrders({ limit: 1 })).toHaveLength(1);
    expect(await service.listOrders({ offset: all.length })).toEqual([]);
    const target = all.find((order) => order.tickets?.length);
    if (!target?.tickets) throw new Error("Expected a seeded paid order");
    const byCode = await service.listOrders({
      search: target.tickets[0]!.ticketCode.toLowerCase(),
    });
    expect(byCode.map((order) => order.id)).toContain(target.id);
    const byNumber = await service.listOrders({ search: target.orderNumber });
    expect(byNumber.map((order) => order.id)).toContain(target.id);
    expect(await service.listOrders({ search: "no-such-order-zzz" })).toEqual(
      [],
    );
  });

  it("restores the deterministic sample after reset", async () => {
    await service.checkinTicket("TUM-DEMO-001");
    await service.reset();
    expect((await service.checkinTicket("TUM-DEMO-001")).result).toBe(
      "CHECKED_IN",
    );
  });
});
