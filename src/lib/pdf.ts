// Minimal PDF writer: one JPEG per page, no dependencies. Enough for "save my tickets as a file".
export interface PdfPage { jpeg: Uint8Array; imageWidth: number; imageHeight: number }

const text = (value: string) => new TextEncoder().encode(value)

// A5 portrait in points; the image is scaled to fit with a margin and centred.
const PAGE_W = 420
const PAGE_H = 595
const MARGIN = 18

export function buildPdf(pages: PdfPage[]): Uint8Array {
  const chunks: Uint8Array[] = []
  const offsets: number[] = []
  let length = 0
  const push = (bytes: Uint8Array) => { chunks.push(bytes); length += bytes.length }
  const startObject = (id: number) => { offsets[id] = length; push(text(`${id} 0 obj\n`)) }

  // The second line holds high bytes so tools treat the file as binary.
  push(new Uint8Array([...text('%PDF-1.4\n%'), 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]))
  // Object ids: 1 catalog, 2 pages, then per page: page, content, image.
  const pageIds = pages.map((_, index) => 3 + index * 3)
  startObject(1); push(text('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'))
  startObject(2); push(text(`<< /Type /Pages /Count ${pages.length} /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] >>\nendobj\n`))

  pages.forEach((page, index) => {
    const pageId = 3 + index * 3
    const scale = Math.min((PAGE_W - 2 * MARGIN) / page.imageWidth, (PAGE_H - 2 * MARGIN) / page.imageHeight)
    const w = page.imageWidth * scale
    const h = page.imageHeight * scale
    const x = (PAGE_W - w) / 2
    const y = (PAGE_H - h) / 2
    const content = `q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)} cm /Im0 Do Q`
    startObject(pageId)
    push(text(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /XObject << /Im0 ${pageId + 2} 0 R >> >> /Contents ${pageId + 1} 0 R >>\nendobj\n`))
    startObject(pageId + 1)
    push(text(`<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`))
    startObject(pageId + 2)
    push(text(`<< /Type /XObject /Subtype /Image /Width ${page.imageWidth} /Height ${page.imageHeight} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpeg.length} >>\nstream\n`))
    push(page.jpeg)
    push(text('\nendstream\nendobj\n'))
  })

  const objectCount = 2 + pages.length * 3
  const xrefAt = length
  let xref = `xref\n0 ${objectCount + 1}\n0000000000 65535 f \n`
  for (let id = 1; id <= objectCount; id += 1) xref += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`
  push(text(`${xref}trailer\n<< /Size ${objectCount + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`))

  const out = new Uint8Array(length)
  let at = 0
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.length }
  return out
}
