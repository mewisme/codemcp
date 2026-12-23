//! The support report is a zip the owner reads before it leaves. The files are small text, so entries are stored
//! (method 0), which every unzip tool and the Mew diagnostics service read.

/// One file of a report.
pub struct ReportFile {
    /// A relative name with forward slashes.
    pub name: String,
    /// The bytes.
    pub data: Vec<u8>,
}

fn le16(out: &mut Vec<u8>, v: u16) {
    out.extend_from_slice(&v.to_le_bytes());
}

fn le32(out: &mut Vec<u8>, v: u32) {
    out.extend_from_slice(&v.to_le_bytes());
}

/// A zip of `files` with stored entries. `None` when a file or the whole is too large for the 32-bit format.
pub fn zip_stored(files: &[ReportFile]) -> Option<Vec<u8>> {
    // 1980-01-01 00:00:00 so the same files always give the same bytes.
    const DATE: u16 = 0x0021;
    let mut out = Vec::new();
    let mut central = Vec::new();
    let count = u16::try_from(files.len()).ok()?;
    for file in files {
        let name = file.name.as_bytes();
        let name_len = u16::try_from(name.len()).ok()?;
        let size = u32::try_from(file.data.len()).ok()?;
        let offset = u32::try_from(out.len()).ok()?;
        let crc = crc32fast::hash(&file.data);
        le32(&mut out, 0x0403_4b50);
        le16(&mut out, 20);
        le16(&mut out, 0x0800);
        le16(&mut out, 0);
        le16(&mut out, 0);
        le16(&mut out, DATE);
        le32(&mut out, crc);
        le32(&mut out, size);
        le32(&mut out, size);
        le16(&mut out, name_len);
        le16(&mut out, 0);
        out.extend_from_slice(name);
        out.extend_from_slice(&file.data);

        le32(&mut central, 0x0201_4b50);
        le16(&mut central, 20);
        le16(&mut central, 20);
        le16(&mut central, 0x0800);
        le16(&mut central, 0);
        le16(&mut central, 0);
        le16(&mut central, DATE);
        le32(&mut central, crc);
        le32(&mut central, size);
        le32(&mut central, size);
        le16(&mut central, name_len);
        le16(&mut central, 0);
        le16(&mut central, 0);
        le16(&mut central, 0);
        le16(&mut central, 0);
        le32(&mut central, 0);
        le32(&mut central, offset);
        central.extend_from_slice(name);
    }
    let central_offset = u32::try_from(out.len()).ok()?;
    let central_size = u32::try_from(central.len()).ok()?;
    out.extend_from_slice(&central);
    le32(&mut out, 0x0605_4b50);
    le16(&mut out, 0);
    le16(&mut out, 0);
    le16(&mut out, count);
    le16(&mut out, count);
    le32(&mut out, central_size);
    le32(&mut out, central_offset);
    le16(&mut out, 0);
    Some(out)
}
