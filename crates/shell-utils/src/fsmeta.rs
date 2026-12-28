//! Formatting shared by utilities that consume filesystem-provider metadata.

use std::time::SystemTime;

use codemcp_shell_vfs::Metadata;
use uucore::fsext::MetadataTimeField;

/// Formats provider mode bits for `ls`, `stat`, and `find` without requiring native metadata.
pub(crate) fn display_permissions(metadata: &Metadata, display_file_type: bool) -> String {
	uucore::fs::display_permissions_unix(file_mode(metadata), display_file_type)
}

/// POSIX `st_mode`.
#[cfg(not(windows))]
pub(crate) fn file_mode(metadata: &Metadata) -> u32 {
	metadata.mode()
}

/// POSIX `st_mode`, which host files synthesize from Windows attributes: the
/// file type bits plus a best-effort permission mask (read-only files and
/// directories drop their write bits; directories and symlinks are
/// traversable). Providers without Windows attributes report their own mode.
#[cfg(windows)]
pub(crate) fn file_mode(metadata: &Metadata) -> u32 {
	/// `FILE_ATTRIBUTE_READONLY`.
	const READONLY: u32 = 0x0000_0001;
	let Some(attributes) = metadata.file_attributes() else {
		return metadata.mode();
	};
	let readonly = attributes & READONLY != 0;
	let file_type = metadata.file_type();
	if file_type.is_symlink() {
		0o120_777
	} else if file_type.is_dir() {
		0o040_000 | if readonly { 0o555 } else { 0o755 }
	} else {
		0o100_000 | if readonly { 0o444 } else { 0o644 }
	}
}

/// Selects an available provider timestamp for metadata-reporting utilities.
pub(crate) fn metadata_get_time(metadata: &Metadata, field: MetadataTimeField) -> Option<SystemTime> {
	match field {
		MetadataTimeField::Modification => metadata.modified().ok(),
		MetadataTimeField::Access => metadata.accessed().ok(),
		MetadataTimeField::Change => metadata.changed().ok(),
		MetadataTimeField::Birth => metadata.created().ok(),
	}
}
