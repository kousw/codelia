use image::codecs::jpeg::{JpegDecoder, JpegEncoder};
use image::{DynamicImage, ExtendedColorType, ImageDecoder, ImageEncoder, Limits};
use png::{BitDepth, ColorType, Transformations};
use std::error::Error;
use std::io::{Cursor, Read};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

const INPUT_LIMIT: u64 = 32 * 1024 * 1024;
const MAX_DIMENSION: u32 = 12_288;
const PIXEL_LIMIT: u64 = 20_000_000;
const JPEG_ALLOC_LIMIT: u64 = 128 * 1024 * 1024;

struct DecodedImage {
    width: u32,
    height: u32,
    pixels: Vec<u8>,
    icc_profile: Option<Vec<u8>>,
}

pub fn convert(input: impl Read) -> Result<Option<Vec<u8>>> {
    let mut bytes = Vec::new();
    input.take(INPUT_LIMIT + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > INPUT_LIMIT {
        return Err("image input exceeds 32 MiB".into());
    }

    let decoded = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        let Some(decoded) = decode_png(&bytes)? else {
            return Ok(None);
        };
        decoded
    } else if bytes.starts_with(b"\xff\xd8") {
        decode_jpeg(&bytes)?
    } else if is_ineligible_image_format(&bytes) {
        return Ok(None);
    } else {
        return Err("expected a PNG or JPEG image".into());
    };

    let mut jpeg = Vec::new();
    let mut encoder = JpegEncoder::new_with_quality(&mut jpeg, 90);
    if let Some(icc) = decoded.icc_profile {
        if encoder.set_icc_profile(icc).is_err() {
            return Ok(None);
        }
    }
    encoder.encode(
        &decoded.pixels,
        decoded.width,
        decoded.height,
        ExtendedColorType::Rgb8,
    )?;
    Ok((jpeg.len() < bytes.len()).then_some(jpeg))
}

fn is_ineligible_image_format(bytes: &[u8]) -> bool {
    (bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP")
        || bytes.starts_with(b"GIF87a")
        || bytes.starts_with(b"GIF89a")
}

fn check_dimensions(width: u32, height: u32) -> Result<()> {
    if width == 0
        || height == 0
        || width > MAX_DIMENSION
        || height > MAX_DIMENSION
        || u64::from(width) * u64::from(height) > PIXEL_LIMIT
    {
        return Err("image dimensions exceed model view limits".into());
    }
    Ok(())
}

fn decode_png(bytes: &[u8]) -> Result<Option<DecodedImage>> {
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    // Expand palettes, tRNS and sub-byte grayscale. Preserve 16-bit alpha
    // until the opacity check so values such as 0xfffe still cause a skip.
    decoder.set_transformations(Transformations::EXPAND);
    let header = decoder.read_header_info()?;
    check_dimensions(header.width, header.height)?;
    let mut reader = decoder.read_info()?;
    if reader.info().animation_control().is_some() {
        return Ok(None);
    }
    let icc_profile = reader.info().icc_profile.as_deref().map(ToOwned::to_owned);
    // Custom non-sRGB gamma/chromaticity chunks without an ICC profile cannot
    // be carried in JPEG; skip rather than shifting colors.
    if icc_profile.is_none()
        && reader.info().srgb.is_none()
        && (reader.info().source_gamma.is_some() || reader.info().source_chromaticities.is_some())
    {
        return Ok(None);
    }

    let mut pixels = vec![0; reader.output_buffer_size().ok_or("invalid PNG size")?];
    let frame = reader.next_frame(&mut pixels)?;
    reader.finish()?;
    pixels.truncate(frame.buffer_size());
    if frame.color_type == ColorType::Rgb && frame.bit_depth == BitDepth::Eight {
        return Ok(Some(DecodedImage {
            width: frame.width,
            height: frame.height,
            pixels,
            icc_profile,
        }));
    }

    let bytes_per_sample = if frame.bit_depth == BitDepth::Sixteen {
        2
    } else {
        1
    };
    let channels = frame.color_type.samples();
    let samples_per_pixel = channels * bytes_per_sample;
    let has_alpha = matches!(
        frame.color_type,
        ColorType::GrayscaleAlpha | ColorType::Rgba
    );
    let mut rgb = Vec::with_capacity(frame.width as usize * frame.height as usize * 3);
    for pixel in pixels.chunks_exact(samples_per_pixel) {
        if has_alpha
            && pixel[(channels - 1) * bytes_per_sample..]
                .iter()
                .any(|&byte| byte != 255)
        {
            return Ok(None);
        }
        if channels <= 2 {
            rgb.extend_from_slice(&[pixel[0]; 3]);
        } else {
            rgb.extend_from_slice(&[
                pixel[0],
                pixel[bytes_per_sample],
                pixel[2 * bytes_per_sample],
            ]);
        }
    }
    Ok(Some(DecodedImage {
        width: frame.width,
        height: frame.height,
        pixels: rgb,
        icc_profile,
    }))
}

fn decode_jpeg(bytes: &[u8]) -> Result<DecodedImage> {
    // Reject truncated JPEG streams that lack an EOI marker, while allowing
    // benign trailing padding bytes after EOI.
    if !bytes.windows(2).any(|pair| pair == b"\xff\xd9") {
        return Err("JPEG end marker is missing".into());
    }
    let mut decoder = JpegDecoder::new(Cursor::new(bytes))?;
    let (width, height) = decoder.dimensions();
    check_dimensions(width, height)?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_DIMENSION);
    limits.max_image_height = Some(MAX_DIMENSION);
    limits.max_alloc = Some(JPEG_ALLOC_LIMIT);
    limits.reserve(decoder.total_bytes())?;
    decoder.set_limits(limits)?;
    let icc_profile = decoder.icc_profile()?;
    let rgb = DynamicImage::from_decoder(decoder)?.into_rgb8();
    Ok(DecodedImage {
        width,
        height,
        pixels: rgb.into_raw(),
        icc_profile,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jpeg_segment(jpeg: &[u8], marker: u8) -> &[u8] {
        let mut position = 2;
        while position + 4 <= jpeg.len() {
            assert_eq!(jpeg[position], 0xff);
            assert_ne!(jpeg[position + 1], 0xda, "marker missing before SOS");
            let length = u16::from_be_bytes([jpeg[position + 2], jpeg[position + 3]]) as usize;
            if jpeg[position + 1] == marker {
                return &jpeg[position + 4..position + 2 + length];
            }
            position += 2 + length;
        }
        panic!("JPEG marker {marker:#x} missing");
    }

    #[test]
    fn writes_a_q90_jpeg_with_full_chroma_sampling() {
        let mut input = Vec::new();
        let mut png = png::Encoder::new(&mut input, 512, 512);
        png.set_color(ColorType::Rgba);
        png.set_compression(png::Compression::NoCompression);
        let mut writer = png.write_header().unwrap();
        writer
            .write_image_data(&[25, 100, 240, 255].repeat(512 * 512))
            .unwrap();
        writer.finish().unwrap();

        let jpeg = convert(input.as_slice()).unwrap().unwrap();
        assert!(jpeg.len() < input.len());
        let sof0 = jpeg_segment(&jpeg, 0xc0);
        assert_eq!(&sof0[..6], &[8, 2, 0, 2, 0, 3]);
        assert_eq!([sof0[7], sof0[10], sof0[13]], [0x11; 3]);
        // The first luma quantization coefficient at quality 90 is 3.
        let dqt = jpeg_segment(&jpeg, 0xdb);
        assert_eq!(&dqt[..2], &[0, 3]);
    }

    #[test]
    fn preserves_icc_profile_from_png_into_jpeg() {
        let fake_icc = b"FAKE_DISPLAY_P3_ICC_PROFILE_BYTES".to_vec();
        let mut input = Vec::new();
        let mut info = png::Info::with_size(512, 512);
        info.color_type = ColorType::Rgb;
        info.bit_depth = BitDepth::Eight;
        info.icc_profile = Some(std::borrow::Cow::Owned(fake_icc.clone()));
        let mut encoder = png::Encoder::with_info(&mut input, info).unwrap();
        encoder.set_compression(png::Compression::NoCompression);
        let mut writer = encoder.write_header().unwrap();
        writer
            .write_image_data(&[230, 60, 11].repeat(512 * 512))
            .unwrap();
        writer.finish().unwrap();

        let jpeg = convert(input.as_slice()).unwrap().unwrap();
        let app2 = jpeg_segment(&jpeg, 0xe2);
        assert!(app2.starts_with(b"ICC_PROFILE\0"));
        assert_eq!(&app2[14..], fake_icc.as_slice());
    }

    #[test]
    fn skips_webp_and_gif_without_error() {
        assert_eq!(convert(&b"RIFF\x20\x00\x00\x00WEBPVP8 "[..]).unwrap(), None);
        assert_eq!(convert(&b"GIF89a\x01\x00\x01\x00"[..]).unwrap(), None);
    }

    #[test]
    fn accepts_jpeg_with_trailing_padding_after_eoi() {
        let mut input = Vec::new();
        JpegEncoder::new_with_quality(&mut input, 100)
            .encode(
                &[40, 120, 200].repeat(512 * 512),
                512,
                512,
                ExtendedColorType::Rgb8,
            )
            .unwrap();
        input.extend_from_slice(&[0x00; 16]);
        let jpeg = convert(input.as_slice()).unwrap().unwrap();
        assert!(jpeg.len() < input.len());
    }
}
