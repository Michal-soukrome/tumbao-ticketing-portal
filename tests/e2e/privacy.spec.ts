import { expect, test } from "@playwright/test";

test("privacy draft is accessible from the site and by direct link", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Ochrana osobních údajů" }).click();
  await expect(page).toHaveURL(/\/privacy$/);
  await expect(page.getByRole("heading", { name: "Ochrana osobních údajů" })).toBeVisible();
  await expect(page.getByText(/Návrh informací, nikoli konečné zásady/)).toBeVisible();
  await expect(page.getByRole("link", { name: "petra@tumbao.cz" })).toHaveAttribute(
    "href",
    "mailto:petra@tumbao.cz",
  );
  await page.reload();
  await expect(page.getByRole("heading", { name: "Ochrana osobních údajů" })).toBeVisible();
});
