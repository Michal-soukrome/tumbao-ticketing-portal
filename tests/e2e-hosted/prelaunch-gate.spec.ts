import { expect, test } from '@playwright/test'

const base = `${process.env.VITE_SUPABASE_URL}/functions/v1`
const password = process.env.PRELAUNCH_PASSWORD ?? ''
test.skip(!password || !process.env.VITE_SUPABASE_URL, 'PRELAUNCH_PASSWORD / VITE_SUPABASE_URL not set')

test('API rejects calls without a token (never sends the password)', async ({ request }) => {
  for (const fn of ['get-seat-map', 'get-seat-availability', 'reserve-seats', 'create-payment']) {
    const r = await request.post(`${base}/${fn}`, { data: {} })
    expect(r.status(), fn).toBe(401)
    expect((await r.json()).code, fn).toBe('PRELAUNCH_REQUIRED')
  }
  const forged = await request.post(`${base}/get-seat-map`, { data: {}, headers: { 'x-prelaunch-token': 'v1.9999999999.deadbeef' } })
  expect(forged.status()).toBe(401)
})

test('gate blocks the app, rejects a wrong password, accepts the right one', async ({ page, request }) => {
  const seatCalls: number[] = []
  page.on('response', (r) => { if (r.url().includes('/functions/v1/get-seat-map')) seatCalls.push(r.status()) })

  await page.goto('/')
  const field = page.getByTestId('prelaunch-password')
  await expect(field).toBeVisible()
  expect(seatCalls.filter((s) => s === 200)).toHaveLength(0)

  await field.fill('wrong-password-for-test')
  await page.getByTestId('prelaunch-submit').click()
  // The server delays a rejection by 400 ms and the gate then clears the field: wait for the error
  // before typing the right password, otherwise the late response wipes it.
  await expect(page.getByText('Nesprávné heslo.')).toBeVisible()
  await expect(field).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('tumbao:prelaunch-token'))).toBeNull()

  await field.fill(password)
  await page.getByTestId('prelaunch-submit').click()
  await expect(field).toBeHidden({ timeout: 15_000 })
  const token = await page.evaluate(() => localStorage.getItem('tumbao:prelaunch-token'))
  // Base64URL signature (see toBase64Url in _shared/prelaunch.ts). Boolean on purpose: a failure must not print the token.
  expect(/^v1\.\d+\.[A-Za-z0-9_-]+$/.test(token ?? '')).toBe(true)

  // the same token opens the API; reload keeps access without asking again
  const ok = await request.post(`${base}/get-seat-map`, { data: {}, headers: { 'x-prelaunch-token': token! } })
  expect(ok.status()).not.toBe(401)
  await page.reload()
  await expect(page.getByTestId('prelaunch-password')).toHaveCount(0)
  await expect.poll(() => seatCalls.includes(200), { timeout: 15_000 }).toBe(true)
})
