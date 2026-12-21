import { expect, test } from "@playwright/test";

test("privacy policy is accessible from the site and by direct link", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Zásady ochrany osobních údajů" }).click();
  await expect(page).toHaveURL(/\/gdpr$/);
  await expect(page.getByRole("heading", { name: "Ochrana osobních údajů" })).toBeVisible();
  await expect(page.locator("main").getByText(/IČO\s+06408079/)).toBeVisible();
  await expect(page.locator("main").getByText(/Supabase/).first()).toBeVisible();
  await expect(page.getByRole("link", { name: "petra@tumbao.cz" }).first()).toHaveAttribute(
    "href",
    "mailto:petra@tumbao.cz",
  );
  await page.reload();
  await expect(page.getByRole("heading", { name: "Ochrana osobních údajů" })).toBeVisible();
});

test("terms and conditions are linked from the footer and name the seller", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Obchodní podmínky" }).click();
  await expect(page).toHaveURL(/\/podminky$/);
  await expect(page.getByRole("heading", { name: "Všeobecné obchodní podmínky" })).toBeVisible();
  await expect(page.locator("main").getByText(/IČO: 06408079/)).toBeVisible();
  await expect(page.locator("main").getByText(/Sídlo: Župní 8, 266 01 Tetín/)).toBeVisible();
  await expect(page.getByRole("heading", { name: /Práva z vadného plnění a reklamace/ })).toBeVisible();
});

test("former English paths redirect to the Czech ones, keeping query string and fragment", async ({ page }) => {
  await page.goto("/privacy");
  await expect(page).toHaveURL(/\/gdpr$/);
  await page.goto("/terms");
  await expect(page).toHaveURL(/\/podminky$/);
  await page.goto("/checkout/abc-123?payment=incomplete#frag");
  await expect(page).toHaveURL(/\/pokladna\/abc-123\?payment=incomplete#frag$/);
  await page.goto("/order/abc-123?x=1");
  await expect(page).toHaveURL(/\/objednavka\/abc-123\?x=1$/);
  await page.goto("/admin/scan");
  await expect(page).toHaveURL(/\/sprava\/overeni$/);
});
