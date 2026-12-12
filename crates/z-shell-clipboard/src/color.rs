//! Pure-Rust CSS Color 4 parsing and color-space formatting for clipboard previews.

use serde::Serialize;

/// Parsed CSS color with normalized sRGB bytes and formatted representations.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ColorInfo {
    /// Clamped sRGB channels `[r, g, b, a]` in `0..=255`.
    pub rgba: [u8; 4],
    /// Hex representation (`#rrggbb` or `#rrggbbaa` when translucent).
    pub hex: String,
    /// CSS `rgb(...)` representation.
    pub rgb: String,
    /// CSS `hsl(...)` representation.
    pub hsl: String,
    /// CSS `oklch(...)` representation.
    pub oklch: String,
    /// True when dark foreground text provides higher contrast against this color.
    pub is_light: bool,
}

/// Parses a single CSS color token into normalized representations.
#[must_use]
pub fn parse_color(input: &str) -> Option<ColorInfo> {
    let trimmed = input.trim();
    if trimmed.is_empty() || trimmed.len() > 96 {
        return None;
    }
    let (r, g, b, a) = if let Some(hex) = trimmed.strip_prefix('#') {
        parse_hex(hex)?
    } else if let Some(open) = trimmed.find('(') {
        if !trimmed.ends_with(')') {
            return None;
        }
        let func = trimmed[..open].trim().to_ascii_lowercase();
        let body = &trimmed[open + 1..trimmed.len() - 1];
        match func.as_str() {
            "rgb" | "rgba" => parse_rgb_fn(body)?,
            "hsl" | "hsla" => parse_hsl_fn(body)?,
            "hwb" => parse_hwb_fn(body)?,
            "oklab" => parse_oklab_fn(body)?,
            "oklch" => parse_oklch_fn(body)?,
            "lab" => parse_lab_fn(body)?,
            "lch" => parse_lch_fn(body)?,
            _ => return None,
        }
    } else {
        parse_named_color(trimmed)?
    };

    Some(build_color_info(r, g, b, a))
}

fn build_color_info(r: f64, g: f64, b: f64, a: f64) -> ColorInfo {
    let rf = r.clamp(0.0, 1.0);
    let gf = g.clamp(0.0, 1.0);
    let bf = b.clamp(0.0, 1.0);
    let af = a.clamp(0.0, 1.0);

    let r8 = (rf * 255.0).round() as u8;
    let g8 = (gf * 255.0).round() as u8;
    let b8 = (bf * 255.0).round() as u8;
    let a8 = (af * 255.0).round() as u8;

    let hex = if a8 == 255 {
        format!("#{r8:02x}{g8:02x}{b8:02x}")
    } else {
        format!("#{r8:02x}{g8:02x}{b8:02x}{a8:02x}")
    };

    let alpha_pct = ((af * 1000.0).round() / 10.0).clamp(0.0, 100.0);
    let rgb = if a8 == 255 {
        format!("rgb({r8}, {g8}, {b8})")
    } else {
        format!("rgb({r8} {g8} {b8} / {})", format_percent(alpha_pct))
    };

    let (h, s, l) = srgb_to_hsl(rf, gf, bf);
    let h_deg = h.round() as i32;
    let s_pct = (s * 100.0).round() as i32;
    let l_pct = (l * 100.0).round() as i32;
    let hsl = if a8 == 255 {
        format!("hsl({h_deg} {s_pct}% {l_pct}%)")
    } else {
        format!(
            "hsl({h_deg} {s_pct}% {l_pct}% / {})",
            format_percent(alpha_pct)
        )
    };

    let (ol, oc, oh) = srgb_to_oklch(rf, gf, bf);
    let ol_pct = ((ol * 1000.0).round() / 10.0).clamp(0.0, 100.0);
    let oc_round = (oc * 10000.0).round() / 10000.0;
    let oh_round = (oh * 10.0).round() / 10.0;
    let oklch = if a8 == 255 {
        format!(
            "oklch({} {} {})",
            format_percent(ol_pct),
            format_decimal(oc_round, 4),
            format_decimal(oh_round, 1)
        )
    } else {
        format!(
            "oklch({} {} {} / {})",
            format_percent(ol_pct),
            format_decimal(oc_round, 4),
            format_decimal(oh_round, 1),
            format_percent(alpha_pct)
        )
    };

    let lum = relative_luminance(rf, gf, bf);
    ColorInfo {
        rgba: [r8, g8, b8, a8],
        hex,
        rgb,
        hsl,
        oklch,
        is_light: lum >= 0.42,
    }
}

fn format_percent(value: f64) -> String {
    format!("{}%", format_decimal(value, 1))
}

fn format_decimal(value: f64, places: usize) -> String {
    let clean = if value.abs() < 1e-9 { 0.0 } else { value };
    let formatted = format!("{clean:.places$}");
    if formatted.contains('.') {
        formatted
            .trim_end_matches('0')
            .trim_end_matches('.')
            .to_owned()
    } else {
        formatted
    }
}

fn parse_hex(hex: &str) -> Option<(f64, f64, f64, f64)> {
    let bytes = hex.as_bytes();
    let nibble = |b: u8| -> Option<u8> {
        match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            b'A'..=b'F' => Some(b - b'A' + 10),
            _ => None,
        }
    };
    let pair =
        |hi: u8, lo: u8| -> Option<f64> { Some(f64::from(nibble(hi)? * 16 + nibble(lo)?) / 255.0) };
    let dup = |c: u8| -> Option<f64> {
        let v = nibble(c)?;
        Some(f64::from(v * 16 + v) / 255.0)
    };
    match bytes.len() {
        3 => Some((dup(bytes[0])?, dup(bytes[1])?, dup(bytes[2])?, 1.0)),
        4 => Some((
            dup(bytes[0])?,
            dup(bytes[1])?,
            dup(bytes[2])?,
            dup(bytes[3])?,
        )),
        6 => Some((
            pair(bytes[0], bytes[1])?,
            pair(bytes[2], bytes[3])?,
            pair(bytes[4], bytes[5])?,
            1.0,
        )),
        8 => Some((
            pair(bytes[0], bytes[1])?,
            pair(bytes[2], bytes[3])?,
            pair(bytes[4], bytes[5])?,
            pair(bytes[6], bytes[7])?,
        )),
        _ => None,
    }
}

fn split_channels(body: &str) -> Option<(Vec<&str>, Option<&str>)> {
    let body = body.trim();
    if body.contains(',') {
        if body.contains('/') {
            return None;
        }
        let parts: Vec<&str> = body.split(',').map(str::trim).collect();
        if parts.iter().any(|p| p.is_empty()) {
            return None;
        }
        match parts.len() {
            3 => Some((parts, None)),
            4 => Some((parts[..3].to_vec(), Some(parts[3]))),
            _ => None,
        }
    } else if let Some((left, right)) = body.split_once('/') {
        if right.contains('/') {
            return None;
        }
        let parts: Vec<&str> = left.split_whitespace().collect();
        let alpha = right.trim();
        if parts.len() == 3 && !alpha.is_empty() && !alpha.contains(char::is_whitespace) {
            Some((parts, Some(alpha)))
        } else {
            None
        }
    } else {
        let parts: Vec<&str> = body.split_whitespace().collect();
        if parts.len() == 3 {
            Some((parts, None))
        } else {
            None
        }
    }
}

fn parse_alpha(token: Option<&str>) -> Option<f64> {
    let Some(token) = token else {
        return Some(1.0);
    };
    if token.eq_ignore_ascii_case("none") {
        return Some(0.0);
    }
    if let Some(pct) = token.strip_suffix('%') {
        let val: f64 = pct.parse().ok()?;
        val.is_finite().then_some((val / 100.0).clamp(0.0, 1.0))
    } else {
        let val: f64 = token.parse().ok()?;
        val.is_finite().then_some(val.clamp(0.0, 1.0))
    }
}

fn parse_percent_or_number(token: &str, pct_scale: f64, num_scale: f64) -> Option<f64> {
    if token.eq_ignore_ascii_case("none") {
        return Some(0.0);
    }
    if let Some(pct) = token.strip_suffix('%') {
        let val: f64 = pct.parse().ok()?;
        val.is_finite().then_some(val * pct_scale / 100.0)
    } else {
        let val: f64 = token.parse().ok()?;
        val.is_finite().then_some(val * num_scale)
    }
}

fn parse_angle_deg(token: &str) -> Option<f64> {
    if token.eq_ignore_ascii_case("none") {
        return Some(0.0);
    }
    let lower = token.to_ascii_lowercase();
    let deg = if let Some(v) = lower.strip_suffix("deg") {
        v.parse::<f64>().ok()?
    } else if let Some(v) = lower.strip_suffix("grad") {
        v.parse::<f64>().ok()? * 0.9
    } else if let Some(v) = lower.strip_suffix("rad") {
        v.parse::<f64>().ok()?.to_degrees()
    } else if let Some(v) = lower.strip_suffix("turn") {
        v.parse::<f64>().ok()? * 360.0
    } else {
        lower.parse::<f64>().ok()?
    };
    deg.is_finite().then_some(deg.rem_euclid(360.0))
}

fn parse_rgb_fn(body: &str) -> Option<(f64, f64, f64, f64)> {
    let (ch, alpha) = split_channels(body)?;
    let r = parse_percent_or_number(ch[0], 1.0, 1.0 / 255.0)?;
    let g = parse_percent_or_number(ch[1], 1.0, 1.0 / 255.0)?;
    let b = parse_percent_or_number(ch[2], 1.0, 1.0 / 255.0)?;
    let a = parse_alpha(alpha)?;
    Some((r.clamp(0.0, 1.0), g.clamp(0.0, 1.0), b.clamp(0.0, 1.0), a))
}

fn parse_hsl_fn(body: &str) -> Option<(f64, f64, f64, f64)> {
    let (ch, alpha) = split_channels(body)?;
    let h = parse_angle_deg(ch[0])?;
    let s = parse_percent_or_number(ch[1], 1.0, 1.0 / 100.0)?.clamp(0.0, 1.0);
    let l = parse_percent_or_number(ch[2], 1.0, 1.0 / 100.0)?.clamp(0.0, 1.0);
    let a = parse_alpha(alpha)?;
    let (r, g, b) = hsl_to_srgb(h, s, l);
    Some((r, g, b, a))
}

fn parse_hwb_fn(body: &str) -> Option<(f64, f64, f64, f64)> {
    if body.contains(',') {
        return None;
    }
    let (ch, alpha) = split_channels(body)?;
    let h = parse_angle_deg(ch[0])?;
    let w = parse_percent_or_number(ch[1], 1.0, 1.0 / 100.0)?.clamp(0.0, 1.0);
    let bl = parse_percent_or_number(ch[2], 1.0, 1.0 / 100.0)?.clamp(0.0, 1.0);
    let a = parse_alpha(alpha)?;
    let sum = w + bl;
    if sum >= 1.0 {
        let gray = w / sum;
        return Some((gray, gray, gray, a));
    }
    let (r0, g0, b0) = hsl_to_srgb(h, 1.0, 0.5);
    let scale = 1.0 - w - bl;
    Some((r0 * scale + w, g0 * scale + w, b0 * scale + w, a))
}

fn parse_oklab_fn(body: &str) -> Option<(f64, f64, f64, f64)> {
    if body.contains(',') {
        return None;
    }
    let (ch, alpha) = split_channels(body)?;
    let l = parse_percent_or_number(ch[0], 1.0, 1.0)?.clamp(0.0, 1.0);
    let a_axis = parse_percent_or_number(ch[1], 0.4, 1.0)?;
    let b_axis = parse_percent_or_number(ch[2], 0.4, 1.0)?;
    let alpha = parse_alpha(alpha)?;
    let (r, g, b) = oklab_to_srgb(l, a_axis, b_axis);
    Some((r, g, b, alpha))
}

fn parse_oklch_fn(body: &str) -> Option<(f64, f64, f64, f64)> {
    if body.contains(',') {
        return None;
    }
    let (ch, alpha) = split_channels(body)?;
    let l = parse_percent_or_number(ch[0], 1.0, 1.0)?.clamp(0.0, 1.0);
    let c = parse_percent_or_number(ch[1], 0.4, 1.0)?.max(0.0);
    let h = parse_angle_deg(ch[2])?.to_radians();
    let alpha = parse_alpha(alpha)?;
    let (r, g, b) = oklab_to_srgb(l, c * h.cos(), c * h.sin());
    Some((r, g, b, alpha))
}

fn parse_lab_fn(body: &str) -> Option<(f64, f64, f64, f64)> {
    if body.contains(',') {
        return None;
    }
    let (ch, alpha) = split_channels(body)?;
    let l = parse_percent_or_number(ch[0], 100.0, 1.0)?.clamp(0.0, 100.0);
    let a_axis = parse_percent_or_number(ch[1], 125.0, 1.0)?;
    let b_axis = parse_percent_or_number(ch[2], 125.0, 1.0)?;
    let alpha = parse_alpha(alpha)?;
    let (r, g, b) = lab_to_srgb(l, a_axis, b_axis);
    Some((r, g, b, alpha))
}

fn parse_lch_fn(body: &str) -> Option<(f64, f64, f64, f64)> {
    if body.contains(',') {
        return None;
    }
    let (ch, alpha) = split_channels(body)?;
    let l = parse_percent_or_number(ch[0], 100.0, 1.0)?.clamp(0.0, 100.0);
    let c = parse_percent_or_number(ch[1], 150.0, 1.0)?.max(0.0);
    let h = parse_angle_deg(ch[2])?.to_radians();
    let alpha = parse_alpha(alpha)?;
    let (r, g, b) = lab_to_srgb(l, c * h.cos(), c * h.sin());
    Some((r, g, b, alpha))
}

fn hsl_to_srgb(h: f64, s: f64, l: f64) -> (f64, f64, f64) {
    let c = (1.0 - (2.0 * l - 1.0).abs()) * s;
    let h_prime = h / 60.0;
    let x = c * (1.0 - (h_prime.rem_euclid(2.0) - 1.0).abs());
    let (r1, g1, b1) = match h_prime as i32 {
        0 => (c, x, 0.0),
        1 => (x, c, 0.0),
        2 => (0.0, c, x),
        3 => (0.0, x, c),
        4 => (x, 0.0, c),
        _ => (c, 0.0, x),
    };
    let m = l - c / 2.0;
    (r1 + m, g1 + m, b1 + m)
}

fn srgb_to_hsl(r: f64, g: f64, b: f64) -> (f64, f64, f64) {
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let delta = max - min;
    let l = (max + min) / 2.0;
    if delta < 1e-9 {
        return (0.0, 0.0, l);
    }
    let s = delta / (1.0 - (2.0 * l - 1.0).abs());
    let h = if (max - r).abs() < 1e-9 {
        60.0 * (((g - b) / delta).rem_euclid(6.0))
    } else if (max - g).abs() < 1e-9 {
        60.0 * (((b - r) / delta) + 2.0)
    } else {
        60.0 * (((r - g) / delta) + 4.0)
    };
    (h.rem_euclid(360.0), s.clamp(0.0, 1.0), l.clamp(0.0, 1.0))
}

fn srgb_to_linear(c: f64) -> f64 {
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

fn linear_to_srgb(c: f64) -> f64 {
    let clamped = c.clamp(0.0, 1.0);
    if clamped <= 0.0031308 {
        clamped * 12.92
    } else {
        1.055 * clamped.powf(1.0 / 2.4) - 0.055
    }
}

fn relative_luminance(r: f64, g: f64, b: f64) -> f64 {
    0.2126 * srgb_to_linear(r) + 0.7152 * srgb_to_linear(g) + 0.0722 * srgb_to_linear(b)
}

fn oklab_to_srgb(l: f64, a: f64, b: f64) -> (f64, f64, f64) {
    let l_ = l + 0.3963377774 * a + 0.2158037573 * b;
    let m_ = l - 0.1055613458 * a - 0.0638541728 * b;
    let s_ = l - 0.0894841775 * a - 1.2914855480 * b;

    let l3 = l_ * l_ * l_;
    let m3 = m_ * m_ * m_;
    let s3 = s_ * s_ * s_;

    let lr = 4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3;
    let lg = -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3;
    let lb = -0.0041960863 * l3 - 0.7034186147 * m3 + 1.7076147010 * s3;
    (linear_to_srgb(lr), linear_to_srgb(lg), linear_to_srgb(lb))
}

fn srgb_to_oklch(r: f64, g: f64, b: f64) -> (f64, f64, f64) {
    let lr = srgb_to_linear(r);
    let lg = srgb_to_linear(g);
    let lb = srgb_to_linear(b);

    let l = (0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb).cbrt();
    let m = (0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb).cbrt();
    let s = (0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb).cbrt();

    let ol = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
    let oa = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
    let ob = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;

    let c = (oa * oa + ob * ob).sqrt();
    let h = if c < 1e-6 {
        0.0
    } else {
        ob.atan2(oa).to_degrees().rem_euclid(360.0)
    };
    (ol.clamp(0.0, 1.0), c.max(0.0), h)
}

fn lab_to_srgb(l: f64, a: f64, b: f64) -> (f64, f64, f64) {
    // CIE Lab (D50) -> XYZ (D50) -> XYZ (D65) -> linear sRGB.
    const KAPPA: f64 = 24389.0 / 27.0;
    const EPSILON: f64 = 216.0 / 24389.0;

    let fy = (l + 16.0) / 116.0;
    let fx = a / 500.0 + fy;
    let fz = fy - b / 200.0;

    let xr = if fx.powi(3) > EPSILON {
        fx.powi(3)
    } else {
        (116.0 * fx - 16.0) / KAPPA
    };
    let yr = if l > KAPPA * EPSILON {
        fy.powi(3)
    } else {
        l / KAPPA
    };
    let zr = if fz.powi(3) > EPSILON {
        fz.powi(3)
    } else {
        (116.0 * fz - 16.0) / KAPPA
    };

    // D50 reference white
    let x50 = xr * 0.96422;
    let y50 = yr;
    let z50 = zr * 0.82521;

    // Bradford chromatic adaptation D50 -> D65
    let x65 = 0.9555766 * x50 - 0.0230393 * y50 + 0.0631636 * z50;
    let y65 = -0.0282895 * x50 + 1.0099416 * y50 + 0.0210077 * z50;
    let z65 = 0.0122982 * x50 - 0.0204830 * y50 + 1.3299098 * z50;

    let lr = 3.2404542 * x65 - 1.5371385 * y65 - 0.4985314 * z65;
    let lg = -0.9692660 * x65 + 1.8760108 * y65 + 0.0415560 * z65;
    let lb = 0.0556434 * x65 - 0.2040259 * y65 + 1.0572252 * z65;
    (linear_to_srgb(lr), linear_to_srgb(lg), linear_to_srgb(lb))
}

fn parse_named_color(name: &str) -> Option<(f64, f64, f64, f64)> {
    let lower = name.to_ascii_lowercase();
    let hex = match lower.as_str() {
        "transparent" => return Some((0.0, 0.0, 0.0, 0.0)),
        "black" => 0x000000_u32,
        "white" => 0xffffff,
        "red" => 0xff0000,
        "lime" => 0x00ff00,
        "blue" => 0x0000ff,
        "yellow" => 0xffff00,
        "cyan" | "aqua" => 0x00ffff,
        "magenta" | "fuchsia" => 0xff00ff,
        "silver" => 0xc0c0c0,
        "gray" | "grey" => 0x808080,
        "maroon" => 0x800000,
        "olive" => 0x808000,
        "green" => 0x008000,
        "purple" => 0x800080,
        "teal" => 0x008080,
        "navy" => 0x000080,
        "orange" => 0xffa500,
        "pink" => 0xffc0cb,
        "coral" => 0xff7f50,
        "crimson" => 0xdc143c,
        "gold" => 0xffd700,
        "indigo" => 0x4b0082,
        "violet" => 0xee82ee,
        "salmon" => 0xfa8072,
        "tomato" => 0xff6347,
        "turquoise" => 0x40e0d0,
        "rebeccapurple" => 0x663399,
        "slategray" | "slategrey" => 0x708090,
        "steelblue" => 0x4682b4,
        "royalblue" => 0x4169e1,
        "skyblue" => 0x87ceeb,
        "forestgreen" => 0x228b22,
        "seagreen" => 0x2e8b57,
        "khaki" => 0xf0e68c,
        "chocolate" => 0xd2691e,
        "brown" => 0xa52a2a,
        "beige" => 0xf5f5dc,
        "ivory" => 0xfffff0,
        "lavender" => 0xe6e6fa,
        _ => return None,
    };
    let r = f64::from((hex >> 16) & 0xff) / 255.0;
    let g = f64::from((hex >> 8) & 0xff) / 255.0;
    let b = f64::from(hex & 0xff) / 255.0;
    Some((r, g, b, 1.0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_hex_rgb_hsl_oklch_and_named_colors() {
        let hex = parse_color("#2f81f7").expect("hex parses");
        assert_eq!(hex.rgba, [0x2f, 0x81, 0xf7, 0xff]);
        assert_eq!(hex.hex, "#2f81f7");
        assert_eq!(hex.rgb, "rgb(47, 129, 247)");
        assert!(hex.hsl.starts_with("hsl("));
        assert!(hex.oklch.starts_with("oklch("));

        let short = parse_color("#0f8a").expect("4-digit hex parses");
        assert_eq!(short.rgba, [0x00, 0xff, 0x88, 0xaa]);
        assert_eq!(short.hex, "#00ff88aa");

        let rgb = parse_color("rgb(255 128 0 / 50%)").expect("modern rgb parses");
        assert_eq!(rgb.rgba, [255, 128, 0, 128]);

        let hsl = parse_color("hsl(120deg 100% 50%)").expect("hsl parses");
        assert_eq!(hsl.rgba, [0, 255, 0, 255]);

        let oklch = parse_color("oklch(65% 0.2 260)").expect("oklch parses");
        assert_eq!(oklch.rgba[3], 255);

        let named = parse_color("RebeccaPurple").expect("named color parses");
        assert_eq!(named.hex, "#663399");
        assert!(!named.is_light);
        assert!(parse_color("#ffffff").expect("white").is_light);
    }

    #[test]
    fn rejects_plain_words_and_invalid_syntax() {
        assert!(parse_color("hello").is_none());
        assert!(parse_color("#12345").is_none());
        assert!(parse_color("rgb(1, 2, 3 / 50%)").is_none());
        assert!(parse_color("oklch(1, 2, 3)").is_none());
    }
}
