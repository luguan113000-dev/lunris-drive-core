// Read selected OOXML parts in memory. Do not evaluate macros, formulas or HTML.
import { inflateRawSync } from 'node:zlib'
import { extname } from 'node:path'

const partsFor = {
  '.docx': /^word\/document\.xml$/,
  '.xlsx': /^xl\/(?:sharedStrings|workbook|worksheets\/sheet\d+)\.xml$/,
  '.pptx': /^ppt\/slides\/slide\d+\.xml$/
}
const partLimit = 2_000_000
const totalLimit = 8_000_000
const fileLimit = 24 * 1024 * 1024

function check(bytes) {
  if (!Buffer.isBuffer(bytes)) throw new TypeError('Expected Buffer')
  if (bytes.length > fileLimit) throw new RangeError('File exceeds 24 MiB')
}

function directoryOffset(bytes) {
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (bytes.readUInt32LE(i) === 0x06054b50 &&
        i + 22 + bytes.readUInt16LE(i + 20) === bytes.length) return i
  }
  throw new Error('Invalid Office ZIP directory')
}

export function officeParts(bytes, ext) {
  check(bytes)
  if (!Object.hasOwn(partsFor, ext)) throw new Error('Unsupported Office format')
  const end = directoryOffset(bytes)
  const count = bytes.readUInt16LE(end + 10)
  if (count > 5000) throw new Error('Too many ZIP entries')
  let offset = bytes.readUInt32LE(end + 16)
  const parts = Object.create(null)
  let total = 0
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('Invalid Office directory entry')
    }
    const flags = bytes.readUInt16LE(offset + 8)
    const method = bytes.readUInt16LE(offset + 10)
    const packed = bytes.readUInt32LE(offset + 20)
    const size = bytes.readUInt32LE(offset + 24)
    const length = bytes.readUInt16LE(offset + 28)
    const extra = bytes.readUInt16LE(offset + 30)
    const comment = bytes.readUInt16LE(offset + 32)
    const local = bytes.readUInt32LE(offset + 42)
    const name = bytes.toString('utf8', offset + 46, offset + 46 + length)
    offset += 46 + length + extra + comment
    if (offset > end) throw new Error('Truncated Office directory')
    if (!partsFor[ext].test(name)) continue
    total += size
    if (size > partLimit || total > totalLimit) throw new Error('Office content exceeds limit')
    if ((flags & 1) || ![0, 8].includes(method)) throw new Error('Unsupported compression or encryption')
    if (local + 30 > end || bytes.readUInt32LE(local) !== 0x04034b50) {
      throw new Error('Invalid Office data')
    }
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28)
    if (start + packed > end) throw new Error('Truncated Office data')
    const data = bytes.subarray(start, start + packed)
    const decoded = method === 0 ? data : inflateRawSync(data, { maxOutputLength: Math.max(1, size) })
    if (decoded.length !== size) throw new Error('Office size mismatch')
    parts[name] = decoded.toString('utf8')
  }
  return parts
}

export function preview(name, bytes) {
  check(bytes)
  const ext = extname(name).toLowerCase()
  if (Object.hasOwn(partsFor, ext)) return { kind: 'office', parts: officeParts(bytes, ext) }
  const image = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'].includes(ext)
  if (image || ext === '.pdf') {
    return { kind: image ? 'image' : 'pdf', base64: bytes.toString('base64') }
  }
  if (ext === '.zip' || bytes.subarray(0, 8000).includes(0)) return { kind: 'unsupported' }
  const kind = ext === '.md' ? 'markdown' : ['.csv', '.tsv'].includes(ext) ? 'table'
    : ['.htm', '.html'].includes(ext) ? 'html' : 'text'
  return { kind, text: bytes.toString('utf8', 0, partLimit), truncated: bytes.length > partLimit }
}
