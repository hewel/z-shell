//! Bounded two-tier in-memory image derivatives for clipboard list thumbnails and detail previews.

use crate::Payload;
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, ImageEncoder, ImageFormat, ImageReader, Limits};
use std::io::Cursor;
use std::sync::Arc;

/// Maximum binary image payload accepted by `media-<display>.sock` (`8 MiB - 1`).
pub const MAX_MEDIA_IMAGE_BYTES: usize = 8 * 1024 * 1024 - 1;
const THUMB_MAX_DIMENSION: u32 = 96;
const PREVIEW_MAX_DIMENSION: u32 = 1600;
const DECODE_MAX_DIMENSION: u32 = 16_384;
const DECODE_MAX_ALLOC: u64 = 128 * 1024 * 1024;

/// Encoded image derivative ready to serve over `media-<display>.sock`.
#[derive(Clone, Debug)]
pub struct ImageDerivative {
    /// MIME type of `bytes` (e.g. `image/png` or `image/jpeg`).
    pub mime: String,
    /// Encoded image bytes guaranteed `<= MAX_MEDIA_IMAGE_BYTES`.
    pub bytes: Arc<[u8]>,
}

/// Pair of derived thumbnails/previews for one image clipboard entry.
#[derive(Clone, Debug)]
pub struct ImageDerivatives {
    /// Compact thumbnail (`<= 96x96`) for fast list-row rendering.
    pub thumb: ImageDerivative,
    /// High-resolution preview guaranteed `<= MAX_MEDIA_IMAGE_BYTES`.
    pub preview: ImageDerivative,
}

/// Builds thumbnail and preview derivatives for a validated image payload.
///
/// Original bytes are reused zero-copy for `preview` whenever they already fit within
/// [`MAX_MEDIA_IMAGE_BYTES`]. Larger images are downscaled and re-encoded until strictly
/// within [`MAX_MEDIA_IMAGE_BYTES`].
#[must_use]
pub fn build_image_derivatives(payload: &Payload) -> Option<ImageDerivatives> {
    let format = ImageFormat::from_mime_type(payload.mime())?;
    let decoded = decode_bounded(payload.bytes(), format)?;

    let thumb = encode_bounded_png(&decoded.thumbnail(THUMB_MAX_DIMENSION, THUMB_MAX_DIMENSION))
        .filter(|d| d.bytes.len() <= MAX_MEDIA_IMAGE_BYTES)?;

    let preview = if payload.bytes().len() <= MAX_MEDIA_IMAGE_BYTES {
        ImageDerivative {
            mime: payload.mime().to_owned(),
            bytes: Arc::clone(&payload.bytes),
        }
    } else {
        encode_bounded_preview(&decoded)?
    };

    Some(ImageDerivatives { thumb, preview })
}

fn decode_bounded(bytes: &[u8], format: ImageFormat) -> Option<DynamicImage> {
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    let mut limits = Limits::default();
    limits.max_image_width = Some(DECODE_MAX_DIMENSION);
    limits.max_image_height = Some(DECODE_MAX_DIMENSION);
    limits.max_alloc = Some(DECODE_MAX_ALLOC);
    reader.limits(limits);
    reader.decode().ok()
}

fn encode_bounded_png(image: &DynamicImage) -> Option<ImageDerivative> {
    let rgba = image.to_rgba8();
    let mut buf = Vec::new();
    let encoder = PngEncoder::new(&mut buf);
    encoder
        .write_image(
            rgba.as_raw(),
            rgba.width(),
            rgba.height(),
            image::ExtendedColorType::Rgba8,
        )
        .ok()?;
    Some(ImageDerivative {
        mime: "image/png".to_owned(),
        bytes: Arc::from(buf),
    })
}

fn encode_bounded_jpeg(image: &DynamicImage, quality: u8) -> Option<ImageDerivative> {
    let rgb = image.to_rgb8();
    let mut buf = Vec::new();
    let mut encoder = JpegEncoder::new_with_quality(&mut buf, quality);
    encoder
        .encode(
            rgb.as_raw(),
            rgb.width(),
            rgb.height(),
            image::ExtendedColorType::Rgb8,
        )
        .ok()?;
    Some(ImageDerivative {
        mime: "image/jpeg".to_owned(),
        bytes: Arc::from(buf),
    })
}

fn encode_bounded_preview(decoded: &DynamicImage) -> Option<ImageDerivative> {
    // First try PNG downscaled to PREVIEW_MAX_DIMENSION (preserves alpha for screenshots).
    let mut max_dim = PREVIEW_MAX_DIMENSION;
    for _ in 0..3 {
        let resized = resize_to_fit(decoded, max_dim);
        if let Some(png) = encode_bounded_png(&resized)
            && png.bytes.len() <= MAX_MEDIA_IMAGE_BYTES
        {
            return Some(png);
        }
        max_dim = (max_dim * 3 / 4).max(256);
    }
    // Fallback to JPEG with decreasing quality/size to guarantee <= MAX_MEDIA_IMAGE_BYTES.
    let mut jpeg_dim = PREVIEW_MAX_DIMENSION;
    for quality in [85_u8, 72, 58, 45] {
        let resized = resize_to_fit(decoded, jpeg_dim);
        if let Some(jpeg) = encode_bounded_jpeg(&resized, quality)
            && jpeg.bytes.len() <= MAX_MEDIA_IMAGE_BYTES
        {
            return Some(jpeg);
        }
        jpeg_dim = (jpeg_dim * 3 / 4).max(256);
    }
    None
}

fn resize_to_fit(image: &DynamicImage, max_dim: u32) -> DynamicImage {
    if image.width() <= max_dim && image.height() <= max_dim {
        image.clone()
    } else {
        image.resize(max_dim, max_dim, FilterType::Triangle)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgba, RgbaImage};

    #[test]
    fn generates_small_thumb_and_reuses_preview_under_cap() {
        let mut raw = RgbaImage::new(240, 120);
        for pixel in raw.pixels_mut() {
            *pixel = Rgba([32, 128, 224, 255]);
        }
        let mut encoded = Vec::new();
        PngEncoder::new(&mut encoded)
            .write_image(raw.as_raw(), 240, 120, image::ExtendedColorType::Rgba8)
            .expect("png encodes");
        let payload = Payload::new("image/png", encoded).expect("valid payload");

        let derivatives = build_image_derivatives(&payload).expect("derivatives build");
        assert!(derivatives.thumb.bytes.len() <= MAX_MEDIA_IMAGE_BYTES);
        assert_eq!(derivatives.preview.bytes.as_ref(), payload.bytes());
        assert_eq!(derivatives.preview.mime, "image/png");
    }
}
