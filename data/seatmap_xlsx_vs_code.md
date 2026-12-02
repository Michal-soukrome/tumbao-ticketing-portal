# Seat map: Excel layout vs. `SeatMap.tsx` — comparison and TODO

This is the original pre-implementation comparison. The inventory, colors, and
reserved-seat decisions below have since been implemented; see
[`docs/README.md`](../docs/README.md) for the current setup.

Source files:
- `Hlediště_Jirák.xlsx` (sheet `List2`, grid A1:BO29) — the venue layout as drawn by the client
- `SeatMap.tsx` — React/SVG component (viewBox 900×400, seats come from `SeatDto[]` via API)
- `seats_from_xlsx.json` — all 791 seats extracted from the Excel (see schema below)

Caveat: `SeatMap.tsx` contains **no seat data** (x, y, rotation, counts come from the API/DB), so seat positions and counts could not be compared. Only sector layout, colors and statuses were.

## 1. What matches

- Sectors A–L, same arrangement: top row `D C B A`, middle `H G F E`, bottom `L K J I`.
- Sector M exists twice (left and right of the middle row). Code rotates labels ±17°.
- Stage: Excel "Jeviště" = code "PODIUM", top center.
- Total seats in Excel: **791** (including 24 reserved). Code comment says "~800+" — consistent.

## 2. Differences (action needed)

| # | Area | Excel | Code | Action |
|---|------|-------|------|--------|
| 1 | Price categories | 4 colors: orange 650, green 600, blue 550, brown 350 CZK | `CATEGORY_FILL` knows `"1"` orange `#f59a23`, `"2"` blue `#83abe2`, `"3"` yellow `#f2ce2f`; anything else falls back to yellow | Add a 4th category and colors for green/brown, or map Excel colors to categories. Yellow does not exist in the Excel. |
| 2 | Category ↔ color mapping | Color names only | `category[0]` is used as `"1"|"2"|"3"` | Unknown how the backend assigns `priceCategory`. Check the DB seed/DTO and fix the mapping. |
| 3 | Reserved seats ("REZERVACE", grey) | 24 seats: 12 in sector J, 12 in sector K | Statuses are only `AVAILABLE`, `HELD`, `SOLD` | Decide: treat as `SOLD`, `HELD`, or exclude from the map. |
| 4 | Row labels (Ř) | Present for A–K; sector L has none | Not rendered (only in `aria-label`) | Optional: render row labels. Sector L row numbers must be defined. |
| 5 | Seat numbering direction | see §4 | Taken straight from `seat.seatNumber` | Verify the DB seed uses the same direction. |
| 6 | Decor | none | `VCHOD` (entrance) and two circles at x≈176 / x≈722 | Code-only decoration; nothing missing in Excel. |

Fill counts in the Excel (by color): orange 316, green 279, blue 117, brown 55, reserved 24 (grey), total 791 (sector breakdown in §3).
With the current `categoryFill`, the green (279) and brown (55) seats would render yellow.

## 3. Sector structure from the Excel

Columns are Excel column letters, seat numbers listed left → right as drawn.

| Sector | Rows | Seats per row | Row label col | Seat order left→right | Colors (seats) | Total |
|--------|------|---------------|---------------|-----------------------|----------------|-------|
| D | 1–7 | 10 | K (left) | 10…1 | green 42, blue 28 | 70 |
| C | 1–7 | 10 | W (left) | 1…10 | orange 70 | 70 |
| B | 1–7 | 10 | AS (right) | 10…1 | orange 70 | 70 |
| A | 1–7 | 10 | AU (left) | 1…10 | green 42, blue 28 | 70 |
| H | 1–7 | 10 | K | 10…1 | green 42, blue 28 | 70 |
| G | 1–7 | 10 | W | 1…10 | orange 70 | 70 |
| F | 1–7 | 10 | AS | 10…1 | orange 70 | 70 |
| E | 1–7 | 10 | AU | 1…10 | green 42, blue 28 | 70 |
| L | 4 (unlabeled) | 9 / 8 / 6 / 5 (right-aligned, triangular) | none | descending to 1 on the right | green 23, blue 5 | 28 |
| K | 1–6 | 10 | W | 1…10 | green 30, orange 18, reserved 12 | 60 |
| J | 1–6 | 10 | AS | 10…1 | green 30, orange 18, reserved 12 | 60 |
| I | 1–4 | 9 / 8 / 6 / 5, left-aligned | AU | 1…n | green 28 | 28 |
| M left | 1–6 | 3 / 4 / 5 / 6 / 6 / 7 (grows downward) | A | highest number toward center (right) | brown 31 | 31 |
| M right | 1–6 | 2 / 3 / 4 / 4 / 5 / 6 | BO | highest number toward center (left) | brown 24 | 24 |

Note: sector I/L/M row widths are reconstructed from the grid shape; the authoritative data is `seats_from_xlsx.json`.

## 4. `seats_from_xlsx.json` schema

Array of 791 objects:

```json
{
  "sector": "D",            // A–L, or "M"
  "side": null,             // "left" | "right" for sector M, otherwise null
  "row": 1,                 // row label from the Ř column; null for sector L
  "seat": 10,               // seat number as printed in the cell
  "color": "GREEN",         // ORANGE | GREEN | BLUE | BROWN | RESERVED
  "priceCzk": 600,          // 650 / 600 / 550 / 350, null for RESERVED
  "reserved": false,
  "xlsxCell": "L4",
  "gridCol": 12,            // 1-based Excel column
  "gridRow": 4              // 1-based Excel row
}
```

Price legend from the Excel: ORANŽOVÁ 650, ZELENÁ 600, MODRÁ 550, HNĚDÁ 350, REZERVACE (grey, no price). Currency assumed to be CZK (the code shows `priceMinor / 100` CZK).

## 5. Suggested tasks for the agent

1. Read the DB seed / `SeatDto` source and map `priceCategory` ↔ Excel colors (orange/green/blue/brown).
2. Extend `CATEGORY_FILL` / `categoryFill` for the missing categories; remove the silent yellow fallback or make it explicit.
3. Decide and implement how the 24 reserved seats (J, K) are represented.
4. Compare seeded seats to `seats_from_xlsx.json` by `(sector, row, seat)`: count per sector, missing/extra seats, price, numbering direction.
5. Compare seeded `x, y, rotation` against the grid shape (A–H are 10×7 blocks; I and L are triangular; J/K are 10×6).
6. Report any mismatch as a list; do not change venue data without confirmation.
