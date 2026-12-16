// 轻量级 WAV（RIFF/WAVE PCM 与 IEEE Float）音频时长解析模块。
// 上游：由 `src/media/upload.rs` 在 `audio/wav` 上传且 `ffprobe` 不可用或未解析出时长时作为回退路径调用。
// 核心策略：仅通过 `seek` 顺序读取 RIFF 头与各 Chunk 头，不缓存音频采样数据，并在返回前复位文件游标。

use tokio::io::{AsyncReadExt, AsyncSeekExt};

// Only chunk headers are read; the uploaded audio payload is never buffered.
/// 解析标准未压缩 WAV（PCM / IEEE Float）音频的取整时长（秒），并在退出前将文件游标复位至开头。
pub async fn pcm_duration(file: &mut tokio::fs::File) -> Option<f64> {
    let result = read_duration(file).await;
    file.seek(std::io::SeekFrom::Start(0)).await.ok()?;
    result
}

/// 逐块校验 RIFF/WAVE 容器结构、`fmt ` 音频参数一致性及唯一 `data` 块长度，计算四舍五入秒数。
async fn read_duration(file: &mut tokio::fs::File) -> Option<f64> {
    let length = file.metadata().await.ok()?.len();
    file.seek(std::io::SeekFrom::Start(0)).await.ok()?;
    // 校验 12 字节 RIFF/WAVE 头，且声明的总大小不超过实际文件长度
    let mut header = [0u8; 12];
    file.read_exact(&mut header).await.ok()?;
    if &header[..4] != b"RIFF" || &header[8..] != b"WAVE" {
        return None;
    }
    let end = u64::from(u32::from_le_bytes(header[4..8].try_into().ok()?)) + 8;
    if end < 12 || end > length {
        return None;
    }
    let (mut position, mut rate, mut align, mut data) = (12u64, 0u32, 0u16, None);
    // 限制最多扫描 1024 个 Chunk，防范恶意构造大量空块拖慢解析
    for _ in 0..1024 {
        if position + 8 > end {
            break;
        }
        file.seek(std::io::SeekFrom::Start(position)).await.ok()?;
        let mut chunk = [0u8; 8];
        file.read_exact(&mut chunk).await.ok()?;
        let size = u64::from(u32::from_le_bytes(chunk[4..].try_into().ok()?));
        let start = position + 8;
        // RIFF 规范要求奇数长度的块后补 1 字节填充对齐（size & 1），须确保未越出 RIFF 边界
        if size + (size & 1) > end - start {
            return None;
        }
        match &chunk[..4] {
            b"fmt " => {
                // 拒绝重复的 fmt 块或长度不足 16 字节的截断格式头
                if rate != 0 || size < 16 {
                    return None;
                }
                let mut fmt = [0u8; 16];
                file.read_exact(&mut fmt).await.ok()?;
                let kind = u16::from_le_bytes(fmt[0..2].try_into().ok()?);
                let channels = u16::from_le_bytes(fmt[2..4].try_into().ok()?);
                let sample_rate = u32::from_le_bytes(fmt[4..8].try_into().ok()?);
                let bytes = u32::from_le_bytes(fmt[8..12].try_into().ok()?);
                let block = u16::from_le_bytes(fmt[12..14].try_into().ok()?);
                let bits = u16::from_le_bytes(fmt[14..16].try_into().ok()?);
                // 仅接受线性 PCM(1) 与 IEEE Float(3)，并验证 block_align 与 byte_rate 精确自洽
                if !matches!(kind, 1 | 3)
                    || channels == 0
                    || sample_rate == 0
                    || bits == 0
                    || bits % 8 != 0
                    || u64::from(channels) * u64::from(bits / 8) != u64::from(block)
                    || u64::from(sample_rate) * u64::from(block) != u64::from(bytes)
                {
                    return None;
                }
                rate = bytes;
                align = block;
            }
            b"data" => {
                // 仅允许出现单个 data 块，防止多段拼接造成歧义
                if data.replace(size).is_some() {
                    return None;
                }
            }
            _ => {}
        }
        position = start + size + (size & 1);
    }
    let data = data?;
    // 要求块遍历恰好终止于 RIFF 声明末尾，且音频数据字节数能按帧对齐整除
    if position != end || rate == 0 || data % u64::from(align) != 0 {
        return None;
    }
    // 采用半入取整（与 JS Math.round 正数语义对齐）
    Some((data as f64 / f64::from(rate) + 0.5).floor())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;

    fn wav() -> Vec<u8> {
        let mut bytes = Vec::from(&b"RIFF"[..]);
        bytes.extend_from_slice(&16036u32.to_le_bytes());
        bytes.extend_from_slice(b"WAVEfmt ");
        bytes.extend_from_slice(&16u32.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&8000u32.to_le_bytes());
        bytes.extend_from_slice(&16000u32.to_le_bytes());
        bytes.extend_from_slice(&2u16.to_le_bytes());
        bytes.extend_from_slice(&16u16.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&16000u32.to_le_bytes());
        bytes.resize(16044, 0);
        bytes
    }

    #[tokio::test]
    async fn validates_pcm_and_restores_file_position() {
        for case in 0..5 {
            let mut bytes = wav();
            match case {
                1 => bytes[0] = b'x',
                2 => {
                    bytes.pop();
                }
                3 => bytes[28..32].copy_from_slice(&1u32.to_le_bytes()),
                4 => bytes[20..22].copy_from_slice(&6u16.to_le_bytes()),
                _ => {}
            }
            let mut file = tokio::fs::File::from_std(tempfile::tempfile().unwrap());
            file.write_all(&bytes).await.unwrap();
            file.flush().await.unwrap();
            assert_eq!(
                pcm_duration(&mut file).await,
                if case == 0 { Some(1.0) } else { None },
                "case {case}"
            );
            assert_eq!(file.stream_position().await.unwrap(), 0);
        }
    }
}
