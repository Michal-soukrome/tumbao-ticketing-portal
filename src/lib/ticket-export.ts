import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QRCodeSVG } from 'qrcode.react'
import type { TicketDto } from '../domain/models'
import { buildPdf, type PdfPage } from './pdf'

export interface ExportableTicket {
  ticketCode: string
  qrToken: string
  seat: TicketDto['seat']
}

export interface TicketExportMeta { orderNumber: string; eventLine: string }

const WIDTH = 900
const HEIGHT = 1200
const FONT = 'Inter, "Segoe UI", Roboto, Arial, sans-serif'

function loadImage(url: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('QR code could not be rendered.'))
    image.src = url
  })
}

// Draws one ticket on a canvas. The QR code is large (560 px) and keeps a white quiet zone, so it scans
// from a phone screen or from paper. Generated entirely in the browser: the QR token goes nowhere.
export async function renderTicketCanvas(ticket: ExportableTicket, meta: TicketExportMeta): Promise<HTMLCanvasElement> {
  // An SVG used as an image needs its namespace, which React's markup omits.
  const qrSvg = renderToStaticMarkup(createElement(QRCodeSVG, { value: ticket.qrToken, size: 560, level: 'M', marginSize: 0 }))
    .replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"')
  const qr = await loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrSvg)}`)

  const canvas = document.createElement('canvas')
  canvas.width = WIDTH
  canvas.height = HEIGHT
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas is not available.')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, WIDTH, HEIGHT)
  ctx.fillStyle = '#9b1642'
  ctx.fillRect(0, 0, WIDTH, 150)
  ctx.textAlign = 'center'
  ctx.fillStyle = '#ffffff'
  ctx.font = `800 54px ${FONT}`
  ctx.fillText('TUMBAO 2027', WIDTH / 2, 82)
  ctx.font = `500 28px ${FONT}`
  ctx.fillText('Galavečer · vstupenka', WIDTH / 2, 124)

  ctx.fillStyle = '#172236'
  ctx.font = `700 44px ${FONT}`
  ctx.fillText(`Sektor ${ticket.seat.section}`, WIDTH / 2, 250)
  ctx.font = `600 38px ${FONT}`
  ctx.fillText(`řada ${ticket.seat.rowLabel} · sedadlo ${ticket.seat.seatNumber}`, WIDTH / 2, 305)
  ctx.fillStyle = '#475569'
  ctx.font = `500 28px ${FONT}`
  ctx.fillText(meta.eventLine, WIDTH / 2, 360)

  ctx.strokeStyle = '#d2dce3'
  ctx.lineWidth = 3
  ctx.strokeRect(120, 400, 660, 660)
  ctx.drawImage(qr, 170, 450, 560, 560)

  ctx.fillStyle = '#172236'
  ctx.font = '700 40px "Courier New", monospace'
  ctx.fillText(ticket.ticketCode, WIDTH / 2, 1118)
  ctx.fillStyle = '#64748b'
  ctx.font = `500 24px ${FONT}`
  ctx.fillText(`Objednávka ${meta.orderNumber} · platí pro jedno odbavení`, WIDTH / 2, 1160)
  return canvas
}

const toBlob = (canvas: HTMLCanvasElement, type: string, quality?: number) =>
  new Promise<Blob>((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Export failed.'))), type, quality))

export function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

const safe = (value: string) => value.replace(/[^A-Za-z0-9._-]+/g, '-')

export async function downloadTicketImage(ticket: ExportableTicket, meta: TicketExportMeta) {
  const canvas = await renderTicketCanvas(ticket, meta)
  saveBlob(await toBlob(canvas, 'image/png'), `vstupenka-${safe(meta.orderNumber)}-${safe(ticket.ticketCode)}.png`)
}

export async function ticketsPdfBlob(tickets: ExportableTicket[], meta: TicketExportMeta) {
  const pages: PdfPage[] = []
  for (const ticket of tickets) {
    const canvas = await renderTicketCanvas(ticket, meta)
    const jpeg = new Uint8Array(await (await toBlob(canvas, 'image/jpeg', 0.95)).arrayBuffer())
    pages.push({ jpeg, imageWidth: canvas.width, imageHeight: canvas.height })
  }
  return new Blob([buildPdf(pages) as BlobPart], { type: 'application/pdf' })
}

export async function downloadTicketsPdf(tickets: ExportableTicket[], meta: TicketExportMeta) {
  saveBlob(await ticketsPdfBlob(tickets, meta), `vstupenky-${safe(meta.orderNumber)}.pdf`)
}
