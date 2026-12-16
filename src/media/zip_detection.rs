//! Bounded ZIP classification. The archive is never extracted.
// 有界 ZIP 容器结构完整性核验与真实子格式分类模块（识别 XPI/JAR/APK/ODF/OOXML/普通 ZIP）。
// 上游：由 `src/media/content_detection.rs` 在检测到 `PK` 魔数时调用 `inspect` 或 `inspect_container`。
// 下游：独立手工解析 EOCD、中央目录与本地文件头，并与 `zip::ZipArchive` 逐项交叉比对，防范多义文件（polyglot）与解压炸弹。
// 关键不变量：全程不解压业务文件；仅读取上限 1 MiB 的容器描述条目；拒绝加密、ZIP64 哨兵、分卷及本地头间存在空隙或重叠的归档。

use crate::storage::media_type_selection::DetectedType;
use std::{
    collections::BTreeMap,
    io::{self, Read, Seek, SeekFrom},
};

/// 构造统一的 ZIP 格式非法错误。
fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid ZIP")
}
/// 读取小端序 `u16`。
fn u16le(b: &[u8]) -> u16 {
    u16::from_le_bytes([b[0], b[1]])
}
/// 读取小端序 `u32`。
fn u32le(b: &[u8]) -> u32 {
    u32::from_le_bytes([b[0], b[1], b[2], b[3]])
}
/// 构造内容检测返回的扩展名与 MIME 对。
fn detected(ext: &str, mime: &str) -> DetectedType {
    DetectedType {
        ext: ext.into(),
        mime: mime.into(),
    }
}

/// 经由中央目录与 `ZipArchive` 交叉核验后的单个归档条目元数据，用于按偏移连续扫描本地文件头。
struct Entry {
    header: u64,
    data: u64,
    compressed: u64,
    size: u64,
    crc: u32,
    method: u16,
    flags: u16,
    name: Vec<u8>,
}

/// 从中央目录（Central Directory）原始字节解析出的条目摘要，以本地文件头偏移量作为唯一键。
struct CentralEntry {
    flags: u16,
    method: u16,
    crc: u32,
    compressed: u32,
    size: u32,
    name: Vec<u8>,
}

/// 手工解析 ZIP 中央目录的全部 `count` 条记录并建立 `local_header_offset -> CentralEntry` 映射。
/// 拒绝多卷压缩（disk != 0）、ZIP64 哨兵值（`0xFFFF_FFFF`）、重复偏移及目录尾部多余字节。
fn central_entries(
    file: &mut std::fs::File,
    offset: u64,
    size: u64,
    count: usize,
) -> io::Result<BTreeMap<u64, CentralEntry>> {
    file.seek(SeekFrom::Start(offset))?;
    let mut bytes = vec![0; size as usize];
    file.read_exact(&mut bytes)?;
    let mut position = 0usize;
    let mut result = BTreeMap::new();
    for _ in 0..count {
        if position.checked_add(46).is_none_or(|n| n > bytes.len()) {
            return Err(invalid());
        }
        let h = &bytes[position..position + 46];
        // 核验中央目录签名 PK\x01\x02 且起始磁盘号为 0（禁止分卷）
        if &h[..4] != b"PK\x01\x02" || u16le(&h[34..]) != 0 {
            return Err(invalid());
        }
        let name_len = u16le(&h[28..]) as usize;
        let extra_len = u16le(&h[30..]) as usize;
        let comment_len = u16le(&h[32..]) as usize;
        let end = position
            .checked_add(46)
            .and_then(|n| n.checked_add(name_len))
            .and_then(|n| n.checked_add(extra_len))
            .and_then(|n| n.checked_add(comment_len))
            .filter(|n| *n <= bytes.len())
            .ok_or_else(invalid)?;
        // 拒绝需要 ZIP64 扩展头的大偏移或大尺寸哨兵，确保仅处理标准 32 位 ZIP
        let local_offset = u32le(&h[42..]);
        if local_offset == u32::MAX || u32le(&h[20..]) == u32::MAX || u32le(&h[24..]) == u32::MAX {
            return Err(invalid());
        }
        let entry = CentralEntry {
            flags: u16le(&h[8..]),
            method: u16le(&h[10..]),
            crc: u32le(&h[16..]),
            compressed: u32le(&h[20..]),
            size: u32le(&h[24..]),
            name: bytes[position + 46..position + 46 + name_len].to_vec(),
        };
        // 两个中央目录条目指向同一本地文件头属于典型重叠混淆攻击，直接拒绝
        if result.insert(local_offset as u64, entry).is_some() {
            return Err(invalid());
        }
        position = end;
    }
    if position != bytes.len() {
        return Err(invalid());
    }
    Ok(result)
}

/// 标准模式 ZIP 检查入口：校验结构完整性并识别子容器类型（命中首个合法办公文档描述符即返回）。
pub fn inspect(file: std::fs::File) -> io::Result<DetectedType> {
    inspect_container(file,false)
}

/// 执行完整的有界 ZIP 结构校验与类型分类。
/// 当 `strict` 为 `true` 时，禁止同时存在多个办公文档描述符，且要求 `[Content_Types].xml` 恰好只声明一个 `.main+xml"` 主文档类型，
/// 防止将恶意可执行包（如 JAR/APK）伪装在文档声明之后。
pub(super) fn inspect_container(mut file: std::fs::File, strict:bool) -> io::Result<DetectedType> {
    // 1. 校验文件总大小落在 [22B (最小空 ZIP), 500MiB] 之间，并倒序在尾部最多 64KiB+22B 中定位 EOCD
    let size = file.metadata()?.len();
    if !(22..=500 << 20).contains(&size) {
        return Err(invalid());
    }
    let tail_len = size.min(22 + 65535) as usize;
    file.seek(SeekFrom::End(-(tail_len as i64)))?;
    let mut tail = vec![0; tail_len];
    file.read_exact(&mut tail)?;
    let pos = (0..=tail_len - 22)
        .rev()
        .find(|&p| {
            &tail[p..p + 4] == b"PK\x05\x06" && p + 22 + u16le(&tail[p + 20..]) as usize == tail_len
        })
        .ok_or_else(invalid)?;
    let end = &tail[pos..];
    let entries = u16le(&end[10..]) as usize;
    let dir_size = u32le(&end[12..]) as u64;
    let dir_offset = u32le(&end[16..]) as u64;
    // 拒绝分卷、ZIP64 条目数哨兵、条目超 10000、中央目录超 4MiB，以及中央目录末尾与 EOCD 间存在夹带空隙的文件
    if u16le(&end[4..]) != 0
        || u16le(&end[6..]) != 0
        || u16le(&end[8..]) as usize != entries
        || entries == 65535
        || entries > 10_000
        || dir_size > 4 << 20
        || dir_offset.checked_add(dir_size) != Some(size - tail_len as u64 + pos as u64)
    {
        return Err(invalid());
    }
    // 2. 将手工解析的中央目录与 `zip::ZipArchive` 解析结果逐项交叉比对，仅放行 Stored(0) / Deflated(8) 且未加密条目
    let mut central = central_entries(&mut file, dir_offset, dir_size, entries)?;
    let mut archive = zip::ZipArchive::new(file.try_clone()?).map_err(|_| invalid())?;
    if archive.len() != entries {
        return Err(invalid());
    }
    let mut items = Vec::with_capacity(entries);
    for i in 0..entries {
        let entry = archive.by_index_raw(i).map_err(|_| invalid())?;
        if entry.encrypted()
            || entry.compressed_size() > u32::MAX as u64
            || entry.size() > u32::MAX as u64
        {
            return Err(invalid());
        }
        let source = central.remove(&entry.header_start()).ok_or_else(invalid)?;
        if source.name != entry.name_raw()
            || source.crc != entry.crc32()
            || source.compressed as u64 != entry.compressed_size()
            || source.size as u64 != entry.size()
        {
            return Err(invalid());
        }
        let method = match entry.compression() {
            zip::CompressionMethod::Stored => 0,
            zip::CompressionMethod::Deflated => 8,
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::Unsupported,
                    "ZIP compression unavailable",
                ))
            }
        };
        if source.method != method {
            return Err(invalid());
        }
        items.push(Entry {
            header: entry.header_start(),
            data: entry.data_start().ok_or_else(invalid)?,
            compressed: entry.compressed_size(),
            size: entry.size(),
            crc: entry.crc32(),
            method,
            flags: source.flags,
            name: entry.name_raw().to_vec(),
        });
    }
    // 3. 按偏移升序遍历所有本地文件头，强制要求从偏移 0 严密无隙拼接至 dir_offset，彻底阻断前置/中置夹带数据与头字段不一致
    items.sort_by_key(|e| e.header);
    let mut position = 0u64;
    for entry in &items {
        if entry.header != position || position.checked_add(30).is_none_or(|n| n > dir_offset) {
            return Err(invalid());
        }
        file.seek(SeekFrom::Start(position))?;
        let mut header = [0; 30];
        file.read_exact(&mut header)?;
        if &header[..4] != b"PK\x03\x04" {
            return Err(invalid());
        }
        // 位 0 为加密标记，同时校验本地标志位与压缩方式同中央目录完全一致
        let flags = u16le(&header[6..]);
        if flags & 1 != 0 || flags != entry.flags || u16le(&header[8..]) != entry.method {
            return Err(invalid());
        }
        let name_len = u16le(&header[26..]) as u64;
        let extra_len = u16le(&header[28..]) as u64;
        if position + 30 + name_len + extra_len != entry.data {
            return Err(invalid());
        }
        let mut name = vec![0; name_len as usize];
        file.read_exact(&mut name)?;
        if name != entry.name {
            return Err(invalid());
        }
        position = entry
            .data
            .checked_add(entry.compressed)
            .filter(|n| *n <= dir_offset)
            .ok_or_else(invalid)?;
        // 位 3 置位表示采用流式数据描述符（Data Descriptor）：兼容带/不带 PK\x07\x08 签名两种写法，否则直接校验本地头 CRC 与长度
        if flags & 8 == 0 {
            if u32le(&header[14..]) != entry.crc
                || u32le(&header[18..]) as u64 != entry.compressed
                || u32le(&header[22..]) as u64 != entry.size
            {
                return Err(invalid());
            }
        } else {
            file.seek(SeekFrom::Start(position))?;
            let mut first = [0; 4];
            file.read_exact(&mut first)?;
            let mut desc = [0; 12];
            if &first == b"PK\x07\x08" {
                file.read_exact(&mut desc)?;
                position += 16;
            } else {
                desc[..4].copy_from_slice(&first);
                file.read_exact(&mut desc[4..])?;
                position += 12;
            }
            if position > dir_offset
                || u32le(&desc) != entry.crc
                || u32le(&desc[4..]) as u64 != entry.compressed
                || u32le(&desc[8..]) as u64 != entry.size
            {
                return Err(invalid());
            }
        }
    }
    if position != dir_offset {
        return Err(invalid());
    }
    // 4. 基于条目名和受限元数据条目分类：优先识别高风险可执行容器（XPI/JAR/APK），再检查 ODF/OOXML 办公文档声明
    let mut approved=None;
    for entry in &items {
        let name = std::str::from_utf8(&entry.name).map_err(|_| invalid())?;
        if name == "META-INF/mozilla.rsa" {
            return Ok(detected("xpi", "application/x-xpinstall"));
        }
        if name == "META-INF/MANIFEST.MF" {
            return Ok(detected("jar", "application/java-archive"));
        }
        if name.starts_with("classes")
            && name.ends_with(".dex")
            && name[7..name.len() - 4].bytes().all(|b| b.is_ascii_digit())
        {
            return Ok(detected("apk", "application/vnd.android.package-archive"));
        }
        if name == "mimetype" || name == "[Content_Types].xml" {
            // 仅解压不超过 1 MiB 的文档类型描述符，并通过 take(1MiB + 1) 防止伪造解压后大小
            if entry.compressed > 1 << 20 || entry.size > 1 << 20 {
                return Err(invalid());
            }
            let mut inner = archive.by_name(name).map_err(|_| invalid())?;
            let mut data = Vec::new();
            (&mut inner).take((1 << 20) + 1).read_to_end(&mut data)?;
            if data.len() > 1 << 20 {
                return Err(invalid());
            }
            let text = std::str::from_utf8(&data).map_err(|_| invalid())?;
            let mime = if name == "mimetype" {
                text.trim().to_lowercase()
            } else if let Some(pos) = text.find(".main+xml\"") {
                text[..pos].rsplit('"').next().unwrap_or("").to_lowercase()
            } else {
                String::new()
            };
            let ext = match mime.as_str() {
                "application/vnd.oasis.opendocument.text" => "odt",
                "application/vnd.oasis.opendocument.spreadsheet" => "ods",
                "application/vnd.oasis.opendocument.presentation" => "odp",
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => "docx",
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" => "xlsx",
                "application/vnd.openxmlformats-officedocument.presentationml.presentation" => {
                    "pptx"
                }
                _ => {
                    return Err(io::Error::new(
                        io::ErrorKind::Unsupported,
                        "unrecognized ZIP metadata",
                    ))
                }
            };
            // 非严格模式命中首个合法文档类型即返回；严格模式继续扫描以防后续夹带 XPI/JAR/APK 或重复主文档声明
            if !strict{return Ok(detected(ext,&mime))}
            if approved.is_some() || (name=="[Content_Types].xml" && text.matches(".main+xml\"").count()!=1){return Err(invalid())}
            approved=Some(detected(ext,&mime));
        }
    }
    Ok(approved.unwrap_or_else(||detected("zip", "application/zip")))
}
