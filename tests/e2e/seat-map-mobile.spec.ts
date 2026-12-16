import { expect, test } from "@playwright/test";

// Mobile-first: on a phone the plan opens at a tappable size (seats about 24 px, not 4 px) in a tall viewport.
test("on a phone the seat map opens zoomed to a tappable seat size", async ({ page }) => {
  test.skip((page.viewportSize()?.width ?? 1024) >= 768, "phone layout only");
  await page.goto("/");
  await page.locator("[data-seat-id]").first().waitFor({ state: "attached" });
  const viewport = page.getByTestId("seat-map-viewport");
  const box = await viewport.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(360);

  const seat = await page.locator('[data-seat-id="seat-D-1-8"]').boundingBox();
  expect(seat!.width).toBeGreaterThanOrEqual(20);
  expect(seat!.height).toBeGreaterThanOrEqual(20);
  await expect(page.getByText("Mapu posouvejte tahem")).toBeVisible();
});

test("on a desktop the full plan stays visible", async ({ page }) => {
  test.skip((page.viewportSize()?.width ?? 0) < 768, "desktop layout only");
  await page.goto("/");
  await page.locator("[data-seat-id]").first().waitFor({ state: "attached" });
  await expect(page.getByText("Mapu posouvejte tahem")).toHaveCount(0);
});