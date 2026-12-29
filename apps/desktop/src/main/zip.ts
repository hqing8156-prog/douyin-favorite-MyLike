import { inflateRawSync } from 'node:zlib'

/** One file read out of a zip archive. */
export interface ZipEntry {
  /** Forward-slash path inside the archive. */
  name: string
  data: Buffer
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index++) {
    let value = index
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[index] = value >>> 0
  }
  return table
})()

/** Standard zip CRC-32 (IEEE 802.3). */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of data) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

const LOCAL_HEADER = 0x04034b50
const CENTRAL_HEADER = 0x02014b50
const END_OF_CENTRAL_DIRECTORY = 0x06054b50

/**
 * Reads every file of a zip archive held in memory. Only what the Folio
 * resource archives need is supported: stored or deflated entries, no
 * encryption and no ZIP64. Checksums and sizes are verified before a file is
 * returned, so a truncated or corrupted download fails here.
 */
export function readZip(buffer: Buffer): ZipEntry[] {
  if (buffer.length < 22) throw new Error('不是有效的 zip 文件。')
  const earliest = Math.max(0, buffer.length - 22 - 0xffff)
  let end = -1
  for (let offset = buffer.length - 22; offset >= earliest; offset--) {
    if (buffer.readUInt32LE(offset) === END_OF_CENTRAL_DIRECTORY) {
      end = offset
      break
    }
  }
  if (end < 0) throw new Error('不是有效的 zip 文件。')
  const count = buffer.readUInt16LE(end + 10)
  const directorySize = buffer.readUInt32LE(end + 12)
  const directoryOffset = buffer.readUInt32LE(end + 16)
  if (count === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff)
    throw new Error('不支持 ZIP64 压缩包。')
  if (directoryOffset + directorySize > buffer.length) throw new Error('zip 目录损坏。')
  const entries: ZipEntry[] = []
  let pointer = directoryOffset
  for (let index = 0; index < count; index++) {
    if (pointer + 46 > buffer.length || buffer.readUInt32LE(pointer) !== CENTRAL_HEADER)
      throw new Error('zip 目录损坏。')
    const flags = buffer.readUInt16LE(pointer + 8)
    const method = buffer.readUInt16LE(pointer + 10)
    const expectedCrc = buffer.readUInt32LE(pointer + 16)
    const compressedSize = buffer.readUInt32LE(pointer + 20)
    const uncompressedSize = buffer.readUInt32LE(pointer + 24)
    const nameLength = buffer.readUInt16LE(pointer + 28)
    const extraLength = buffer.readUInt16LE(pointer + 30)
    const commentLength = buffer.readUInt16LE(pointer + 32)
    const localOffset = buffer.readUInt32LE(pointer + 42)
    if (pointer + 46 + nameLength > buffer.length) throw new Error('zip 目录损坏。')
    const name = buffer
      .subarray(pointer + 46, pointer + 46 + nameLength)
      .toString(flags & 0x0800 ? 'utf8' : 'latin1')
    pointer += 46 + nameLength + extraLength + commentLength
    if (flags & 0x0001) throw new Error('不支持加密的 zip 文件。')
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== LOCAL_HEADER)
      throw new Error('zip 文件损坏。')
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const dataEnd = dataStart + compressedSize
    if (dataEnd > buffer.length) throw new Error('zip 文件损坏。')
    const compressed = buffer.subarray(dataStart, dataEnd)
    let data: Buffer
    if (method === 0) data = Buffer.from(compressed)
    else if (method === 8) data = inflateRawSync(compressed)
    else throw new Error(`不支持的 zip 压缩方式（${method}）。`)
    if (data.length !== uncompressedSize) throw new Error('zip 文件损坏。')
    if (crc32(data) !== expectedCrc) throw new Error('zip 文件校验失败。')
    entries.push({ name, data })
  }
  return entries
}
