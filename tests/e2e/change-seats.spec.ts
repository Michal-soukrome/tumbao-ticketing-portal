import { expect, test, type Page } from "@playwright/test";

const seatId = "seat-D-1-8";

async function reserveSeat(page: Page) {
  await page.goto("/");
  await page.locator(`[data-seat-id="${seatId}"]`).dispatchEvent("click");
  await page.getByRole("button", { name: "Rezervovat a pokračovat" }).click();
  await expect(page.getByRole("heading", { name: "Vaše údaje" })).toBeVisible();
}

test("the active reservation countdown stays visible in the header across pages", async ({ page }) => {
  await reserveSeat(page);
  const timer = page.getByRole("timer", { name: "Čas do uvolnění rezervace" });
  await expect(timer).toBeVisible();
  await expect(timer).toContainText("Zbývá");
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await expect.poll(async () => (await timer.boundingBox())?.y).toBeGreaterThanOrEqual(0);

  await page.goto("/");
  await expect(timer).toBeVisible();
});

test("changing seats at checkout releases the reservation and returns to the map", async ({ page }) => {
  await reserveSeat(page);
  const orderId = new URL(page.url()).pathname.split("/").pop();

  await page.getByRole("button", { name: "Změnit nebo zrušit výběr sedadel" }).click();
  await page.getByTestId("confirm-dialog-confirm").click();

  await expect(page).toHaveURL("/");
  await expect(page.locator(`[data-seat-id="${seatId}"]`)).toHaveAttribute("aria-disabled", "false");
  await expect(page.locator(`[data-seat-id="${seatId}"]`)).toHaveAttribute("aria-pressed", "true");
  expect(await page.evaluate(() => sessionStorage.getItem("tumbao:active-order"))).toBeNull();
  expect(await page.evaluate((id) => {
    const state = JSON.parse(localStorage.getItem("tumbao:test-data:v6")!);
    return state.orders.find((order: { id: string }) => order.id === id)?.status;
  }, orderId)).toBe("CANCELLED");
  await page.reload();
  await expect(page.locator(`[data-seat-id="${seatId}"]`)).toHaveAttribute("aria-pressed", "false");
});

test("changing seats at checkout preserves the original hold deadline", async ({ page }) => {
  await reserveSeat(page);
  const firstOrderId = new URL(page.url()).pathname.split("/").pop();
  const firstExpiry = await page.evaluate((id) => {
    const state = JSON.parse(localStorage.getItem("tumbao:test-data:v6")!);
    return state.orders.find((order: { id: string }) => order.id === id)?.expiresAt;
  }, firstOrderId);

  await page.getByRole("button", { name: "Změnit nebo zrušit výběr sedadel" }).click();
  await page.getByTestId("confirm-dialog-confirm").click();
  await expect(page).toHaveURL("/");

  const oldSeat = page.locator(`[data-seat-id="${seatId}"]`);
  await oldSeat.dispatchEvent("click");
  const newSeat = page
    .locator(`[data-seat-id]:not([data-seat-id="${seatId}"])[aria-disabled="false"]`)
    .first();
  await newSeat.dispatchEvent("click");
  const newSeatId = await newSeat.getAttribute("data-seat-id");
  await page.getByRole("button", { name: "Rezervovat a pokračovat" }).click();
  await expect(page.getByRole("heading", { name: "Vaše údaje" })).toBeVisible();

  const secondOrderId = new URL(page.url()).pathname.split("/").pop();
  const secondExpiry = await page.evaluate((id) => {
    const state = JSON.parse(localStorage.getItem("tumbao:test-data:v6")!);
    return state.orders.find((order: { id: string }) => order.id === id)?.expiresAt;
  }, secondOrderId);
  const secondSeatIds = await page.evaluate((id) => {
    const state = JSON.parse(localStorage.getItem("tumbao:test-data:v6")!);
    return state.orders.find((order: { id: string }) => order.id === id)?.seatIds;
  }, secondOrderId);
  expect(secondExpiry).toBe(firstExpiry);
  expect(secondSeatIds).toEqual([newSeatId]);
});

const expiryOf = (page: Page, orderId: string | undefined) =>
  page.evaluate((id) => {
    const state = JSON.parse(localStorage.getItem("tumbao:test-data:v6")!);
    return state.orders.find((order: { id: string }) => order.id === id)?.expiresAt as string;
  }, orderId);

test("explicitly cancelling the whole order starts a fresh hold for the next reservation", async ({ page }) => {
  await reserveSeat(page);
  const firstOrderId = new URL(page.url()).pathname.split("/").pop();
  const firstExpiry = await expiryOf(page, firstOrderId);

  await page.getByTestId("cancel-order").click();
  await page.getByTestId("confirm-dialog-confirm").click();
  await expect(page).toHaveURL("/");
  expect(await page.evaluate(() => sessionStorage.getItem("tumbao:seat-change-order"))).toBeNull();

  await page.waitForTimeout(1200); // timestamps have second resolution in the stored order
  await reserveSeat(page);
  const secondOrderId = new URL(page.url()).pathname.split("/").pop();
  expect(secondOrderId).not.toBe(firstOrderId);
  expect(Date.parse(await expiryOf(page, secondOrderId))).toBeGreaterThan(Date.parse(firstExpiry));
});

test("returning from the payment page keeps the order and its original deadline", async ({ page }) => {
  await reserveSeat(page);
  const orderId = new URL(page.url()).pathname.split("/").pop();
  const expiry = await expiryOf(page, orderId);

  await page.waitForTimeout(1200);
  await page.goto(`/pokladna/${orderId}?payment=incomplete`); // what the provider's Back link opens
  await expect(page.getByText("Platba nebyla dokončena.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Vaše údaje" })).toBeVisible();
  expect(new URL(page.url()).pathname.split("/").pop()).toBe(orderId);
  expect(await expiryOf(page, orderId)).toBe(expiry);
});

test("changing seats on the map retains the released selection", async ({ page }) => {
  await reserveSeat(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Změnit sedadla", exact: true }).click();
  await page.getByTestId("confirm-dialog-confirm").click();

  const seat = page.locator(`[data-seat-id="${seatId}"]`);
  await expect(seat).toHaveAttribute("aria-disabled", "false");
  await expect(seat).toHaveAttribute("aria-pressed", "true");
});

test("a failed cancellation stays at checkout and reports the error", async ({ page }) => {
  await reserveSeat(page);
  const orderId = new URL(page.url()).pathname.split("/").pop();
  await page.evaluate((id) => {
    const key = "tumbao:test-data:v6";
    const state = JSON.parse(localStorage.getItem(key)!);
    state.orders.find((order: { id: string }) => order.id === id).status = "PAID";
    localStorage.setItem(key, JSON.stringify(state));
  }, orderId);

  await page.getByRole("button", { name: "Změnit nebo zrušit výběr sedadel" }).click();
  await page.getByTestId("confirm-dialog-confirm").click();

  // The order turned out to be paid: it is not cancelled, and the page shows its real state instead of a stale form.
  await expect(page).toHaveURL(/\/pokladna\//);
  await expect(page.getByText("Zaplaceno")).toBeVisible();
  await expect(page.getByTestId("confirm-dialog")).not.toBeVisible();
});

test("dismissing the warning at checkout keeps the reservation and entered details", async ({ page }) => {
  await reserveSeat(page);
  const orderId = new URL(page.url()).pathname.split("/").pop();
  await page.getByLabel("Celé jméno").fill("Test Guest");
  await page.getByRole("button", { name: "Změnit nebo zrušit výběr sedadel" }).click();
  await page.getByTestId("confirm-dialog-cancel").click();

  await expect(page).toHaveURL(/\/pokladna\//);
  await expect(page.getByLabel("Celé jméno")).toHaveValue("Test Guest");
  expect(await page.evaluate(() => sessionStorage.getItem("tumbao:active-order"))).toBe(orderId);
  expect(await page.evaluate((id) => {
    const state = JSON.parse(localStorage.getItem("tumbao:test-data:v6")!);
    return state.orders.find((order: { id: string }) => order.id === id)?.status;
  }, orderId)).toBe("PENDING");
});

test("dismissing the warning on the map keeps the seat held", async ({ page }) => {
  await reserveSeat(page);
  await page.goto("/");
  const seat = page.locator(`[data-seat-id="${seatId}"]`);
  await expect(seat).toHaveAttribute("aria-disabled", "true");
  await page.getByRole("button", { name: "Změnit sedadla", exact: true }).click();
  await page.getByTestId("confirm-dialog-cancel").click();

  await expect(seat).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByRole("button", { name: "Změnit sedadla", exact: true })).toBeVisible();
});

test("clearing an unreserved selection requires confirmation", async ({ page }) => {
  await page.goto("/");
  const seat = page.locator(`[data-seat-id="${seatId}"]`);
  await seat.dispatchEvent("click");
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.getByRole("button", { name: "Zrušit výběr sedadel", exact: true }).click();
  await expect(seat).toHaveAttribute("aria-pressed", "true");
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Zrušit výběr sedadel", exact: true }).click();
  await expect(seat).toHaveAttribute("aria-pressed", "false");
});

test("a released seat is removed from selection if it becomes unavailable", async ({ page }) => {
  await reserveSeat(page);
  await page.getByRole("button", { name: "Změnit nebo zrušit výběr sedadel" }).click();
  await page.getByTestId("confirm-dialog-confirm").click();
  const seat = page.locator(`[data-seat-id="${seatId}"]`);
  await expect(seat).toHaveAttribute("aria-pressed", "true");

  await page.evaluate((id) => {
    const key = "tumbao:test-data:v6";
    const state = JSON.parse(localStorage.getItem(key)!);
    state.allocations[id] = {
      orderId: state.orders.find((order: { status: string }) => order.status === "PAID").id,
      status: "SOLD",
    };
    localStorage.setItem(key, JSON.stringify(state));
  }, seatId);

  await expect(seat).toHaveAttribute("aria-disabled", "true", { timeout: 10_000 });
  await expect(seat).toHaveAttribute("aria-pressed", "false");
});

test("a seat acquired during release is not restored as selected", async ({ page }) => {
  await reserveSeat(page);
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Změnit sedadla", exact: true })).toBeVisible();
  await page.evaluate((id) => {
    const original = Storage.prototype.setItem;
    const orderId = sessionStorage.getItem("tumbao:active-order");
    Storage.prototype.setItem = function (key, value) {
      if (key === "tumbao:test-data:v6") {
        const state = JSON.parse(value);
        const order = state.orders.find((item: { id: string }) => item.id === orderId);
        if (order?.status === "CANCELLED") {
          state.allocations[id] = {
            orderId: state.orders.find((item: { status: string }) => item.status === "PAID").id,
            status: "SOLD",
          };
          value = JSON.stringify(state);
          Storage.prototype.setItem = original;
        }
      }
      return original.call(this, key, value);
    };
  }, seatId);
  await page.getByRole("button", { name: "Změnit sedadla", exact: true }).click();
  await page.getByTestId("confirm-dialog-confirm").click();

  const seat = page.locator(`[data-seat-id="${seatId}"]`);
  await expect(seat).toHaveAttribute("aria-disabled", "true");
  await expect(seat).toHaveAttribute("aria-pressed", "false");
});

test("cancelling the order from checkout asks first, then clears the map and shows a Czech notice", async ({ page }) => {
  await reserveSeat(page);
  await page.getByTestId("cancel-order").click();
  await page.getByTestId("confirm-dialog-cancel").click();
  await expect(page).toHaveURL(/\/pokladna\//); // dismissing keeps everything

  await page.getByTestId("cancel-order").click();
  await page.getByTestId("confirm-dialog-confirm").click();
  await expect(page).toHaveURL("/");
  await expect(page.getByTestId("flash-notice")).toContainText("Objednávka byla zrušena");
  await expect(page.locator(`[data-seat-id="${seatId}"]`)).toHaveAttribute("aria-pressed", "false");
  expect(await page.evaluate(() => sessionStorage.getItem("tumbao:active-order"))).toBeNull();
});

test("a notice about a cancelled order does not follow the customer into a later purchase", async ({ page }) => {
  await reserveSeat(page);
  await page.getByTestId("cancel-order").click();
  await page.getByTestId("confirm-dialog-confirm").click();
  await expect(page.getByTestId("flash-notice")).toBeVisible(); // shown on the map, not dismissed

  await reserveSeat(page); // a new reservation starts: the old notice is obsolete
  await expect(page.getByTestId("flash-notice")).toHaveCount(0);
  await page.getByLabel("Celé jméno").fill("Test Guest");
  await page.getByLabel("E-mail").fill("guest@example.test");
  await page.getByRole("button", { name: /Zaplatit/ }).click();
  await expect(page).toHaveURL(/\/objednavka\//);
  await expect(page.getByTestId("flash-notice")).toHaveCount(0);
});
