use image::{DynamicImage, ImageFormat};
use std::io::Cursor;
use z_shell_clipboard::{MAX_IMAGE_BYTES, MAX_TEXT_BYTES, Payload, PayloadKind};

fn encoded_image(format: ImageFormat) -> Vec<u8> {
    let mut output = Cursor::new(Vec::new());
    DynamicImage::new_rgb8(2, 3)
        .write_to(&mut output, format)
        .expect("test image encodes");
    output.into_inner()
}

#[test]
fn text_encoding_preserves_latin1_and_restricts_non_ascii_utf8_aliases() {
    let latin1 =
        Payload::new("STRING", &[0x63, 0x61, 0x66, 0xe9][..]).expect("Latin-1 is valid text");
    assert_eq!(latin1.kind(), PayloadKind::Text);
    assert_eq!(latin1.bytes(), &[0x63, 0x61, 0x66, 0xe9]);
    assert_eq!(latin1.text_preview(20), "café");
    assert_eq!(latin1.copy_mimes(), vec!["STRING"]);
    assert!(latin1.matches_query("CAFÉ"));

    let utf8 = Payload::new("UTF8_STRING", "日本語".as_bytes()).expect("valid UTF-8");
    let mimes = utf8.copy_mimes();
    assert!(mimes.contains(&"text/plain;charset=utf-8".to_owned()));
    assert!(!mimes.contains(&"TEXT".to_owned()));
    assert!(!mimes.contains(&"STRING".to_owned()));
}

#[test]
fn payload_validation_enforces_bounds_and_image_decoding() {
    for mime in ["text/plain", "TEXT", "STRING"] {
        assert!(
            Payload::new(mime, b" \t\r\n".as_slice()).is_err(),
            "mime {mime}"
        );
    }
    assert!(Payload::new("text/plain", [0xff].as_slice()).is_err());
    assert!(Payload::new("text/plain", vec![b'x'; MAX_TEXT_BYTES + 1]).is_err());
    assert!(Payload::new("image/png", vec![0; MAX_IMAGE_BYTES + 1]).is_err());
    assert!(Payload::new("application/octet-stream", b"data".as_slice()).is_err());
    assert!(Payload::new("image/png", b"not a png".as_slice()).is_err());

    let payload = Payload::new("image/png", encoded_image(ImageFormat::Png)).expect("valid PNG");
    assert_eq!(payload.kind(), PayloadKind::Image);
    let dimensions = payload.dimensions().expect("image dimensions");
    assert_eq!((dimensions.width, dimensions.height), (2, 3));
}
