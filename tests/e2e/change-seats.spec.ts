import { expect, test, type Page } from "@playwright/test";

const seatId = "seat-D-1-8";

async function reserveSeat(page: Page) {
  await page.goto("/");
  await page.locator(`[data-seat-id="${seatId}"]`).click();
  await page.getByRole("button", { name: "Rezervovat a pokračovat" }).click();
  await expect(page.getByRole("heading", { name: "Vaše údaje" })).toBeVisible();
}

test("changing seats at checkout releases the reservation and returns to the map", async ({ page }) => {
  await reserveSeat(page);
  const orderId = new URL(page.url()).pathname.split("/").pop();

  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Změnit nebo zrušit výběr sedadel" }).click();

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

test("changing seats on the map retains the released selection", async ({ page }) => {
  await reserveSeat(page);
  await page.goto("/");
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Změnit sedadla", exact: true }).click();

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

  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Změnit nebo zrušit výběr sedadel" }).click();

  await expect(page.getByText("Držená místa nemohla být uvolněna. Zkuste to prosím znovu.")).toBeVisible();
  await expect(page).toHaveURL(/\/checkout\//);
  expect(await page.evaluate(() => sessionStorage.getItem("tumbao:active-order"))).toBe(orderId);
});

test("dismissing the warning at checkout keeps the reservation and entered details", async ({ page }) => {
  await reserveSeat(page);
  const orderId = new URL(page.url()).pathname.split("/").pop();
  await page.getByLabel("Celé jméno").fill("Test Guest");
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.getByRole("button", { name: "Změnit nebo zrušit výběr sedadel" }).click();

  await expect(page).toHaveURL(/\/checkout\//);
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
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.getByRole("button", { name: "Změnit sedadla", exact: true }).click();

  await expect(seat).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByRole("button", { name: "Změnit sedadla", exact: true })).toBeVisible();
});

test("clearing an unreserved selection requires confirmation", async ({ page }) => {
  await page.goto("/");
  const seat = page.locator(`[data-seat-id="${seatId}"]`);
  await seat.click();
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.getByRole("button", { name: "Zrušit výběr sedadel", exact: true }).click();
  await expect(seat).toHaveAttribute("aria-pressed", "true");
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Zrušit výběr sedadel", exact: true }).click();
  await expect(seat).toHaveAttribute("aria-pressed", "false");
});

test("a released seat is removed from selection if it becomes unavailable", async ({ page }) => {
  await reserveSeat(page);
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Změnit nebo zrušit výběr sedadel" }).click();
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
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Změnit sedadla", exact: true }).click();

  const seat = page.locator(`[data-seat-id="${seatId}"]`);
  await expect(seat).toHaveAttribute("aria-disabled", "true");
  await expect(seat).toHaveAttribute("aria-pressed", "false");
});
