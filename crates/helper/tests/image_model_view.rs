mod common;

use common::{assert_code, helper};
use image::codecs::jpeg::JpegEncoder;
use image::ExtendedColorType;
use png::{BitDepth, ColorType};

fn png_image(
    width: u32,
    height: u32,
    color: ColorType,
    depth: BitDepth,
    data: &[u8],
    configure: impl FnOnce(&mut png::Encoder<'_, &mut Vec<u8>>),
) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, width, height);
    encoder.set_color(color);
    encoder.set_depth(depth);
    configure(&mut encoder);
    let mut writer = encoder.write_header().unwrap();
    writer.write_image_data(data).unwrap();
    writer.finish().unwrap();
    bytes
}

#[test]
fn stdout_is_a_smaller_jpeg_for_opaque_png() {
    let input = png_image(
        512,
        512,
        ColorType::Rgba,
        BitDepth::Eight,
        &[25, 100, 240, 255].repeat(512 * 512),
        |encoder| {
            encoder.set_compression(png::Compression::NoCompression);
        },
    );
    let output = helper(["image-model-view"], &input);
    assert_code(&output, 0);
    assert!(output.stderr.is_empty());
    assert!(output.stdout.len() < input.len());
    let decoded =
        image::load_from_memory_with_format(&output.stdout, image::ImageFormat::Jpeg).unwrap();
    assert_eq!((decoded.width(), decoded.height()), (512, 512));
}

#[test]
fn jpeg_input_can_also_produce_a_smaller_view() {
    let mut input = Vec::new();
    let pixels: Vec<_> = (0..64 * 64 * 3).map(|i| (i * 71 % 256) as u8).collect();
    JpegEncoder::new_with_quality(&mut input, 100)
        .encode(&pixels, 64, 64, ExtendedColorType::Rgb8)
        .unwrap();
    let output = helper(["image-model-view"], &input);
    assert_code(&output, 0);
    assert!(output.stdout.len() < input.len());
}

#[test]
fn skips_transparency_for_each_png_alpha_representation() {
    let rgba = png_image(
        2,
        1,
        ColorType::Rgba,
        BitDepth::Eight,
        &[0, 0, 0, 255, 0, 0, 0, 254],
        |_| {},
    );
    let grayscale = png_image(
        1,
        1,
        ColorType::GrayscaleAlpha,
        BitDepth::Sixteen,
        &[0, 0, 255, 254],
        |_| {},
    );
    let indexed = png_image(
        2,
        1,
        ColorType::Indexed,
        BitDepth::Eight,
        &[0, 1],
        |encoder| {
            encoder.set_palette(vec![0, 0, 0, 255, 255, 255]);
            encoder.set_trns(vec![255, 0]);
        },
    );
    for image in [rgba, grayscale, indexed] {
        let output = helper(["image-model-view"], &image);
        assert_code(&output, 2);
        assert!(output.stdout.is_empty());
        assert!(output.stderr.is_empty());
    }
}

#[test]
fn skips_small_non_shrinking_png_and_apng() {
    let small = png_image(1, 1, ColorType::Rgb, BitDepth::Eight, &[0, 0, 0], |_| {});
    let apng = png_image(
        64,
        64,
        ColorType::Rgb,
        BitDepth::Eight,
        &vec![0; 64 * 64 * 3],
        |encoder| {
            encoder.set_animated(1, 0).unwrap();
            encoder.set_compression(png::Compression::NoCompression);
        },
    );
    for image in [small, apng] {
        let output = helper(["image-model-view"], &image);
        assert_code(&output, 2);
        assert!(output.stdout.is_empty());
        assert!(output.stderr.is_empty());
    }
}

#[test]
fn rejects_oversize_png_at_the_header() {
    for (width, height) in [(24_577, 1), (8_500, 8_500)] {
        let mut png = Vec::new();
        png::Encoder::new(&mut png, width, height)
            .write_header()
            .unwrap()
            .finish()
            .unwrap();
        let output = helper(["image-model-view"], &png);
        assert_code(&output, 1);
        assert!(output.stdout.is_empty());
        assert!(String::from_utf8_lossy(&output.stderr).contains("dimensions exceed"));
    }
}

#[test]
fn rejects_corrupt_or_oversize_input_without_stdout() {
    let oversized = vec![0; 128 * 1024 * 1024 + 1];
    for input in [
        &b"broken"[..],
        b"\xff\xd8\xff\xd9",
        b"\x89PNG\r\n\x1a\n",
        &oversized,
    ] {
        let output = helper(["image-model-view"], input);
        assert_code(&output, 1);
        assert!(output.stdout.is_empty());
        assert!(!output.stderr.is_empty());
    }
}

#[test]
fn displays_the_package_version() {
    let output = helper(["--version"], b"");
    assert_code(&output, 0);
    assert_eq!(
        output.stdout,
        concat!("codelia-helper ", env!("CARGO_PKG_VERSION"), "\n").as_bytes()
    );
}
