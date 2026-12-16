// 固定 4×3 分量（28 字符）的 BlurHash 编码与格式校验实现。
// 上游由 `preview::decode` 在缩略图生成阶段调用 `encode` 产出占位哈希，
// 下游由 `preview::published_variants` 调用 `valid` 校验数据库中的公开预览元数据。
// 关键不变量：固定 X=4、Y=3 分量，首字符固定为 Base83 编码值 21（即 `'L'`），总长度恒为 28 字节。

use image::RgbImage;

/// BlurHash 协议定义的 83 字符 Base83 编码表。
const BASE: &[u8] =
    b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~";

/// 校验字符串是否为合法的固定 4×3 BlurHash（长度 28、以 `'L'` 开头且全为 Base83 字符）。
pub(super) fn valid(value: &str) -> bool {
    value.len() == 28 && value.starts_with('L') && value.bytes().all(|b| BASE.contains(&b))
}

/// 将无符号整数 `n` 按大端基数 83 编码为固定 `width` 位字符并追加到 `out`。
fn base83(out: &mut String, n: u32, width: u32) {
    for p in (0..width).rev() {
        out.push(BASE[((n / 83u32.pow(p)) % 83) as usize] as char);
    }
}

/// 将 8 位 sRGB 通道值按 IEC 61966-2-1 分段传输函数转为 `[0, 1]` 线性光强。
fn linear(c: u8) -> f64 {
    let v = f64::from(c) / 255.;
    if v <= 0.04045 {
        v / 12.92
    } else {
        ((v + 0.055) / 1.055).powf(2.4)
    }
}

/// 将 `[0, 1]` 线性光强钳位后反变换回 8 位 sRGB 整数，用于编码 DC 直流均值颜色。
fn srgb(v: f64) -> u32 {
    let v = v.clamp(0., 1.);
    ((if v <= 0.0031308 {
        12.92 * v
    } else {
        1.055 * v.powf(1. / 2.4) - 0.055
    }) * 255.)
        .round() as u32
}

/// 对输入 RGB 缩略图执行 4×3 2D-DCT 变换并编码为 28 字符 BlurHash。
pub(super) fn encode(image: &RgbImage) -> String {
    let (w, h) = image.dimensions();
    // 12 个 DCT 分量依次存储 1 个 DC 均值与 11 个 AC 高频系数（行主序 j=0..3, i=0..4）。
    let mut factors = [[0.; 3]; 12];
    // 预计算 256 项 sRGB→线性查找表，避免在双重像素循环中重复执行浮点幂运算。
    let lut: [f64; 256] = std::array::from_fn(|i| linear(i as u8));
    for j in 0..3 {
        for i in 0..4 {
            let factor = &mut factors[j * 4 + i];
            // 预先缓存水平方向余弦基函数，减少内层像素循环的三角函数开销。
            let cos_x: Vec<_> = (0..w)
                .map(|x| (std::f64::consts::PI * i as f64 * f64::from(x) / f64::from(w)).cos())
                .collect();
            for y in 0..h {
                let cy = (std::f64::consts::PI * j as f64 * f64::from(y) / f64::from(h)).cos();
                for (x, cx) in cos_x.iter().enumerate() {
                    let p = image.get_pixel(x as u32, y);
                    for k in 0..3 {
                        factor[k] += cx * cy * lut[p[k] as usize];
                    }
                }
            }
            // 按 BlurHash 规范归一化：DC 分量系数为 1，其余 AC 分量系数为 2。
            for c in factor {
                *c *= if i + j == 0 { 1. } else { 2. };
                *c /= f64::from(w) * f64::from(h);
            }
        }
    }
    // 计算全部 AC 分量的最大绝对值并量化到 [0, 82]，作为后续 AC 编码的统一缩放基准。
    let max = factors[1..]
        .iter()
        .flatten()
        .map(|x| x.abs())
        .fold(0., f64::max);
    let quant = (max * 166. - 0.5).floor().clamp(0., 82.) as u32;
    let scale = f64::from(quant + 1) / 166.;
    let mut out = String::with_capacity(28);
    // 分量头固定写入 (Y - 1) * 9 + (X - 1) = (3 - 1) * 9 + (4 - 1) = 21（对应字符 'L'）。
    base83(&mut out, 21, 1);
    base83(&mut out, quant, 1);
    let dc = factors[0].map(srgb);
    // 将 DC 三通道打包为 24 位 RGB 整数写入 4 位 Base83。
    base83(&mut out, (dc[0] << 16) | (dc[1] << 8) | dc[2], 4);
    // 逐个 AC 分量执行带符号平方根非线性量化（0..=18），再以 19 进制打包为 2 位 Base83。
    for ac in &factors[1..] {
        let q = ac.map(|v| {
            let n = v / scale;
            (n.signum() * n.abs().sqrt() * 9. + 9.5)
                .floor()
                .clamp(0., 18.) as u32
        });
        base83(&mut out, q[0] * 361 + q[1] * 19 + q[2], 2);
    }
    out
}
