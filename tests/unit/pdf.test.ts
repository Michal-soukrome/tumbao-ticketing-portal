import { describe, expect, it } from 'vitest'
import { buildPdf } from '../../src/lib/pdf'

const fakeJpeg = (size: number) => Uint8Array.from({ length: size }, (_, index) => (index * 7) % 256)
const latin1 = (bytes: Uint8Array) => Array.from(bytes, (byte) => String.fromCharCode(byte)).join('')

describe('buildPdf', () => {
  const pdf = buildPdf([
    { jpeg: fakeJpeg(500), imageWidth: 900, imageHeight: 1200 },
    { jpeg: fakeJpeg(321), imageWidth: 900, imageHeight: 1200 },
  ])
  const text = latin1(pdf)

  it('has a valid header, trailer and page count', () => {
    expect(text.startsWith('%PDF-1.4\n')).toBe(true)
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true)
    expect(text).toContain('/Count 2')
    expect(text).toContain('/Size 9')
  })

  it('xref offsets point at the matching objects and startxref at the table', () => {
    const startxref = Number(/startxref\n(\d+)\n/.exec(text)![1])
    expect(text.slice(startxref, startxref + 4)).toBe('xref')
    const entries = text.slice(startxref).split('\n').filter((line) => /^\d{10} 00000 n $/.test(line))
    expect(entries).toHaveLength(8)
    entries.forEach((entry, index) => {
      const offset = Number(entry.slice(0, 10))
      expect(text.slice(offset, offset + `${index + 1} 0 obj`.length)).toBe(`${index + 1} 0 obj`)
    })
  })

  it('embeds each JPEG with its exact length', () => {
    expect(text).toContain('/Length 500 >>\nstream\n')
    expect(text).toContain('/Length 321 >>\nstream\n')
    expect(text).toContain('/Filter /DCTDecode')
  })
})
