use image::RgbImage;
const BASE: &[u8] =
    b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~";
pub(super) fn valid(value: &str) -> bool {
    value.len() == 28 && value.starts_with('L') && value.bytes().all(|b| BASE.contains(&b))
}

fn base83(out: &mut String, n: u32, width: u32) {
    for p in (0..width).rev() {
        out.push(BASE[((n / 83u32.pow(p)) % 83) as usize] as char);
    }
}
fn linear(c: u8) -> f64 {
    let v = f64::from(c) / 255.;
    if v <= 0.04045 {
        v / 12.92
    } else {
        ((v + 0.055) / 1.055).powf(2.4)
    }
}
fn srgb(v: f64) -> u32 {
    let v = v.clamp(0., 1.);
    ((if v <= 0.0031308 {
        12.92 * v
    } else {
        1.055 * v.powf(1. / 2.4) - 0.055
    }) * 255.)
        .round() as u32
}
pub(super) fn encode(image: &RgbImage) -> String {
    let (w, h) = image.dimensions();
    let mut factors = [[0.; 3]; 12];
    let lut: [f64; 256] = std::array::from_fn(|i| linear(i as u8));
    for j in 0..3 {
        for i in 0..4 {
            let factor = &mut factors[j * 4 + i];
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
            for c in factor {
                *c *= if i + j == 0 { 1. } else { 2. };
                *c /= f64::from(w) * f64::from(h);
            }
        }
    }
    let max = factors[1..]
        .iter()
        .flatten()
        .map(|x| x.abs())
        .fold(0., f64::max);
    let quant = (max * 166. - 0.5).floor().clamp(0., 82.) as u32;
    let scale = f64::from(quant + 1) / 166.;
    let mut out = String::with_capacity(28);
    base83(&mut out, 21, 1);
    base83(&mut out, quant, 1);
    let dc = factors[0].map(srgb);
    base83(&mut out, (dc[0] << 16) | (dc[1] << 8) | dc[2], 4);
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
