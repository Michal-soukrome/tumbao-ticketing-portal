import postgres from "postgres";
import { afterAll, describe, expect, it } from "vitest";
import venueSeats from "../../data/seats_from_xlsx.json";

const connectionString = process.env.SUPABASE_LOCAL_DB_URL;
const describeDatabase = connectionString ? describe : describe.skip;
const sql = connectionString ? postgres(connectionString) : null;
const eventId = "00000000-0000-4000-8000-000000000001";

describeDatabase("venue inventory", () => {
  afterAll(async () => { await sql?.end(); });

  it("matches the source seats, prices, coordinates and reserved status", async () => {
    const rows = await sql!<{
      id: string;
      section: string;
      row_label: string;
      seat_number: string;
      price_category: string;
      price_minor: number;
      pos_x: number;
      pos_y: number;
      status: string;
    }[]>`
      select item.* from jsonb_to_recordset(
        (public.get_public_seat_map(${eventId}::uuid))->'seats'
      ) as item(id uuid, section text, row_label text, seat_number text,
        price_category text, price_minor int, pos_x numeric, pos_y numeric, status text)
    `;
    expect(rows).toHaveLength(791);
    const bySeat = new Map(rows.map((seat) => [`${seat.section}-${seat.row_label}-${seat.seat_number}`, seat]));
    expect(bySeat.size).toBe(791);
    for (const source of venueSeats) {
      const section = source.side ? `${source.sector}-${source.side}` : source.sector;
      const row = source.row ?? source.gridRow - 21;
      expect(bySeat.get(`${section}-${row}-${source.seat}`)).toMatchObject({
        section,
        row_label: String(row),
        seat_number: String(source.seat),
        price_category: source.color,
        price_minor: (source.priceCzk ?? 0) * 100,
        pos_x: String(40 + (source.gridCol - 1) * 12),
        pos_y: String(50 + (source.gridRow - 4) * 13),
        status: source.reserved ? "RESERVED" : expect.stringMatching(/^(AVAILABLE|HELD|SOLD)$/),
      });
    }
    const reserved = rows.find((seat) => seat.status === "RESERVED");
    if (!reserved) throw new Error("Expected an organizer-reserved seat");
    await expect(
      sql!`select public.reserve_seats(${eventId}::uuid, array[${reserved.id}::uuid], 'test-session', 'test-access')`,
    ).rejects.toMatchObject({ message: "INVALID_SEAT" });
  });
});
