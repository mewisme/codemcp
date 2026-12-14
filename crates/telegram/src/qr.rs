//! Local QR encoder for pairing links. Pure computation: no network, no external resources.

use qrcode::QrCode;
use qrcode::render::svg;

/// Longest link accepted (a pairing link is well under 100 bytes).
pub const MAX_LINK_BYTES: usize = 512;

/// QR encoding failure.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum QrError {
    /// The input exceeds [`MAX_LINK_BYTES`] or is empty.
    #[error("link length is outside the accepted range")]
    Length,
    /// The encoder rejected the data.
    #[error("data cannot be encoded as a QR code")]
    Encode,
}

/// Renders `link` as a self-contained SVG: black modules on a white background with a 4-module quiet zone
/// (readable on dark themes), crisp edges, no scripts, links or images. Output is deterministic.
///
/// # Errors
/// [`QrError`] when the link is empty, too long or not encodable.
pub fn svg(link: &str) -> Result<String, QrError> {
    if link.is_empty() || link.len() > MAX_LINK_BYTES {
        return Err(QrError::Length);
    }
    let code = QrCode::new(link.as_bytes()).map_err(|_| QrError::Encode)?;
    let rendered = code
        .render::<svg::Color>()
        .quiet_zone(true)
        .min_dimensions(256, 256)
        .dark_color(svg::Color("#000000"))
        .light_color(svg::Color("#ffffff"))
        .build();
    let start = rendered.find("<svg").ok_or(QrError::Encode)?;
    let mut svg = rendered[start..].to_owned();
    if !svg.contains("shape-rendering") {
        svg = svg.replacen("<svg", "<svg shape-rendering=\"crispEdges\"", 1);
    }
    Ok(svg)
}

#[cfg(test)]
mod tests {
    use super::*;

    const LINK: &str = "https://t.me/codemcp_test_bot?start=AbCdEfGhIjKlMnOpQrStUv";

    #[test]
    fn svg_is_self_contained_and_deterministic() {
        let a = svg(LINK).unwrap();
        assert!(a.starts_with("<svg"));
        assert!(a.contains("crispEdges"));
        assert!(a.contains("#ffffff") && a.contains("#000000"));
        for bad in ["<script", "href", "<image", "url("] {
            assert!(!a.contains(bad), "unexpected {bad}");
        }
        assert_eq!(a, svg(LINK).unwrap());
        assert_ne!(
            a,
            svg("https://t.me/other_bot?start=zzzzzzzzzzzzzzzzzzzzzz").unwrap()
        );
    }

    #[test]
    fn rejects_bad_input() {
        assert_eq!(svg(""), Err(QrError::Length));
        assert_eq!(svg(&"a".repeat(MAX_LINK_BYTES + 1)), Err(QrError::Length));
    }
}
