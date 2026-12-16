// Local, offline preview of the confirmation e-mail. Sends nothing, touches no database or network.
//   npx vite-node scripts/preview-confirmation-email.ts -- <label>      e.g. before | after
// Renders the REAL renderConfirmationEmail with synthetic data and writes email-preview/<label>.html
// (inline CID images swapped for data: URIs, for browser preview ONLY), <label>.txt and index.html.
// Real QR PNGs are made with the same library and options as the Edge Function (npm:qrcode 1.5.4,
// margin 4, width 440, level M). Set PREVIEW_QR_FROM to a folder whose node_modules contains `qrcode`
// if it is not installed in the project.
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { renderConfirmationEmail, type ConfirmationEmailData } from '../supabase/functions/_shared/confirmation-email'

const label = process.argv.slice(2).filter((arg) => arg !== '--')[0] ?? 'after'
if (!/^[a-z0-9-]+$/.test(label)) throw new Error('label must be lowercase letters, digits or dashes')
const outDir = path.resolve('email-preview')
mkdirSync(outDir, { recursive: true })

const require = createRequire(path.join(process.env.PREVIEW_QR_FROM ?? process.cwd(), 'package.json'))
const QRCode = require('qrcode') as { toDataURL(text: string, options: Record<string, unknown>): Promise<string> }

// Everything below is invented for the preview: no real customer, order or credential.
const synthetic = [
  { code: 'TMB-K7QX2-M4RPD', seat: { section: 'ORANGE A', rowLabel: '4', seatNumber: '11' } },
  { code: 'TMB-9WZ3H-T6BNC', seat: { section: 'ORANGE A', rowLabel: '4', seatNumber: '12' } },
  { code: 'TMB-F2D8V-J5LKS', seat: { section: 'GREEN B', rowLabel: '9', seatNumber: '3' } },
]
const tickets = await Promise.all(synthetic.map(async (ticket, index) => {
  const dataUrl = await QRCode.toDataURL(`tumbao_ticket_PREVIEW_ONLY_${index + 1}`, { margin: 4, width: 440, errorCorrectionLevel: 'M' })
  return { ticketCode: ticket.code, seat: ticket.seat, qrPngBase64: dataUrl.replace(/^data:image\/png;base64,/, '') }
}))

const data = {
  orderNumber: 'TUM-2027-00042',
  customerName: 'Jana Nováková',
  event: { name: 'Galavečer Tumbao 2027', eventDate: '2027-05-29T17:00:00Z', timezone: 'Europe/Prague', venue: 'GoJa Music Hall, Praha' },
  totalMinor: 195_000,
  currency: 'CZK',
  tickets,
  // Placeholder contact for the preview only; the real values must come from the organizer.
  organizer: { name: 'Organizátor (ukázka)', email: 'vstupenky@example.invalid', phone: '+420 000 000 000' },
} as ConfirmationEmailData

const email = renderConfirmationEmail(data)

// Browser preview only: resolve cid: references to the attached PNGs. The e-mail itself keeps cid:.
let html = email.html
for (const attachment of email.attachments) {
  html = html.split(`cid:${attachment.content_id}`).join(`data:image/png;base64,${attachment.content}`)
}
writeFileSync(path.join(outDir, `${label}.html`), html)
writeFileSync(path.join(outDir, `${label}.txt`), `Subject: ${email.subject}\n\n${email.text}\n`)
console.log(`${label}: subject "${email.subject}", html ${email.html.length} bytes, ${email.attachments.length} CID attachments`)

const labels = readdirSync(outDir).filter((name) => name.endsWith('.html') && name !== 'index.html').map((name) => name.replace(/\.html$/, '')).sort()
const frame = (name: string, width: number) =>
  `<figure><figcaption>${name} · ${width}px</figcaption><iframe src="${name}.html" width="${width}" height="1500" title="${name} ${width}px"></iframe></figure>`
writeFileSync(path.join(outDir, 'index.html'), `<!doctype html><html lang="cs"><meta charset="utf-8"><title>Náhled e-mailu (syntetická data)</title>
<style>body{font:14px Arial,sans-serif;background:#2b2f3a;color:#fff;margin:0;padding:16px}h1{font-size:16px}
.row{display:flex;gap:24px;align-items:flex-start;overflow-x:auto;padding-bottom:16px}figure{margin:0}figcaption{margin:0 0 6px;opacity:.8}
iframe{background:#fff;border:0;border-radius:6px}a{color:#ffb3cf}</style>
<h1>Náhled potvrzovacího e-mailu: syntetická data, nic se neodesílá.
${labels.map((name) => `<a href="${name}.html">${name}</a> · <a href="${name}.txt">${name}.txt</a>`).join(' · ')}</h1>
${labels.map((name) => `<div class="row">${frame(name, 640)}${frame(name, 375)}</div>`).join('\n')}`)
