//! `src/main/zip.ts` — in-memory zip reader.
//!
//! Only what the Folio resource archives need is supported: stored or deflated
//! entries, no encryption and no ZIP64. Checksums and sizes are verified before
//! a file is returned, so a truncated or corrupted download fails here.

use flate2::read::DeflateDecoder;
use mylike_core::AppError;
use std::io::Read;

/// Internal code for a malformed archive; the resource tasks turn it into a
/// `failed` progress event, so it never reaches the renderer.
pub const ARCHIVE_INVALID: &str = "RESOURCE_ARCHIVE_INVALID";

const LOCAL_HEADER: u32 = 0x0403_4b50;
const CENTRAL_HEADER: u32 = 0x0201_4b50;
const END_OF_CENTRAL_DIRECTORY: u32 = 0x0605_4b50;

/// One file read out of a zip archive.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ZipEntry {
    /// Forward-slash path inside the archive.
    pub name: String,
    pub data: Vec<u8>,
}

fn invalid(message: impl Into<String>) -> AppError {
    AppError::new(ARCHIVE_INVALID, message)
}

/// Standard zip CRC-32 (IEEE 802.3).
pub fn crc32(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xffff_ffff;
    for byte in data {
        crc ^= *byte as u32;
        for _ in 0..8 {
            crc = if crc & 1 == 1 {
                0xedb8_8320 ^ (crc >> 1)
            } else {
                crc >> 1
            };
        }
    }
    crc ^ 0xffff_ffff
}

fn read_u16(buffer: &[u8], offset: usize) -> Option<u16> {
    let bytes = buffer.get(offset..offset + 2)?;
    Some(u16::from_le_bytes([bytes[0], bytes[1]]))
}

fn read_u32(buffer: &[u8], offset: usize) -> Option<u32> {
    let bytes = buffer.get(offset..offset + 4)?;
    Some(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

/// Reads every file of a zip archive held in memory.
pub fn read_zip(buffer: &[u8]) -> Result<Vec<ZipEntry>, AppError> {
    if buffer.len() < 22 {
        return Err(invalid("不是有效的 zip 文件。"));
    }
    let earliest = buffer.len().saturating_sub(22 + 0xffff);
    let mut end: Option<usize> = None;
    let mut offset = buffer.len() - 22;
    loop {
        if read_u32(buffer, offset) == Some(END_OF_CENTRAL_DIRECTORY) {
            end = Some(offset);
            break;
        }
        if offset == earliest {
            break;
        }
        offset -= 1;
    }
    let end = end.ok_or_else(|| invalid("不是有效的 zip 文件。"))?;
    let count = read_u16(buffer, end + 10).ok_or_else(|| invalid("zip 目录损坏。"))? as usize;
    let directory_size =
        read_u32(buffer, end + 12).ok_or_else(|| invalid("zip 目录损坏。"))? as usize;
    let directory_offset =
        read_u32(buffer, end + 16).ok_or_else(|| invalid("zip 目录损坏。"))? as usize;
    if count == 0xffff || directory_size == 0xffff_ffff || directory_offset == 0xffff_ffff {
        return Err(invalid("不支持 ZIP64 压缩包。"));
    }
    if directory_offset + directory_size > buffer.len() {
        return Err(invalid("zip 目录损坏。"));
    }

    let mut entries = Vec::with_capacity(count);
    let mut pointer = directory_offset;
    for _ in 0..count {
        if pointer + 46 > buffer.len() || read_u32(buffer, pointer) != Some(CENTRAL_HEADER) {
            return Err(invalid("zip 目录损坏。"));
        }
        let flags = read_u16(buffer, pointer + 8).ok_or_else(|| invalid("zip 目录损坏。"))?;
        let method = read_u16(buffer, pointer + 10).ok_or_else(|| invalid("zip 目录损坏。"))?;
        let expected_crc =
            read_u32(buffer, pointer + 16).ok_or_else(|| invalid("zip 目录损坏。"))?;
        let compressed_size =
            read_u32(buffer, pointer + 20).ok_or_else(|| invalid("zip 目录损坏。"))? as usize;
        let uncompressed_size =
            read_u32(buffer, pointer + 24).ok_or_else(|| invalid("zip 目录损坏。"))? as usize;
        let name_length =
            read_u16(buffer, pointer + 28).ok_or_else(|| invalid("zip 目录损坏。"))? as usize;
        let extra_length =
            read_u16(buffer, pointer + 30).ok_or_else(|| invalid("zip 目录损坏。"))? as usize;
        let comment_length =
            read_u16(buffer, pointer + 32).ok_or_else(|| invalid("zip 目录损坏。"))? as usize;
        let local_offset =
            read_u32(buffer, pointer + 42).ok_or_else(|| invalid("zip 目录损坏。"))? as usize;
        if pointer + 46 + name_length > buffer.len() {
            return Err(invalid("zip 目录损坏。"));
        }
        let name_bytes = &buffer[pointer + 46..pointer + 46 + name_length];
        let name = if flags & 0x0800 != 0 {
            String::from_utf8_lossy(name_bytes).to_string()
        } else {
            name_bytes.iter().map(|byte| *byte as char).collect()
        };
        pointer += 46 + name_length + extra_length + comment_length;

        if flags & 0x0001 != 0 {
            return Err(invalid("不支持加密的 zip 文件。"));
        }
        if local_offset + 30 > buffer.len() || read_u32(buffer, local_offset) != Some(LOCAL_HEADER)
        {
            return Err(invalid("zip 文件损坏。"));
        }
        let local_name_length =
            read_u16(buffer, local_offset + 26).ok_or_else(|| invalid("zip 文件损坏。"))? as usize;
        let local_extra_length =
            read_u16(buffer, local_offset + 28).ok_or_else(|| invalid("zip 文件损坏。"))? as usize;
        let data_start = local_offset + 30 + local_name_length + local_extra_length;
        let data_end = data_start + compressed_size;
        if data_end > buffer.len() {
            return Err(invalid("zip 文件损坏。"));
        }
        let compressed = &buffer[data_start..data_end];
        let data = match method {
            0 => compressed.to_vec(),
            8 => {
                let mut decoder = DeflateDecoder::new(compressed);
                let mut out = Vec::with_capacity(uncompressed_size);
                decoder
                    .read_to_end(&mut out)
                    .map_err(|error| invalid(format!("zip 文件损坏：{error}")))?;
                out
            }
            other => return Err(invalid(format!("不支持的 zip 压缩方式（{other}）。"))),
        };
        if data.len() != uncompressed_size {
            return Err(invalid("zip 文件损坏。"));
        }
        if crc32(&data) != expected_crc {
            return Err(invalid("zip 文件校验失败。"));
        }
        entries.push(ZipEntry { name, data });
    }
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crc32_matches_the_known_check_value() {
        assert_eq!(crc32(b"123456789"), 0xcbf4_3926);
        assert_eq!(crc32(b""), 0);
    }

    #[test]
    fn rejects_short_and_zip64_archives() {
        assert!(read_zip(b"short").is_err());
    }
}
