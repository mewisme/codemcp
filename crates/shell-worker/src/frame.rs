//! Wire frames between the workspace host and the shell worker.
//!
//! Layout (little endian): `magic "CMSW"`, `version u8`, `kind u8`, `seq u32`, `len u32`, `nonce [u8; 16]`, payload.
//! The channel is the worker's stdin (host to worker) and stdout (worker to host). Script output never touches the
//! worker's own stdout: the engine hands the bytes of the script's stdout and stderr to this process as data, which
//! are re-framed as [`Kind::Stdout`] and [`Kind::Stderr`]. Every frame carries the run's nonce, which the host chose
//! and the script cannot learn, so bytes a script manages to write to the worker's stdout are never mistaken for a
//! frame: they fail the check and end the run as a protocol violation.

use std::io::{self, Read, Write};

/// Protocol version carried in every frame.
pub const VERSION: u8 = 1;
/// Largest payload either side accepts.
pub const MAX_PAYLOAD: usize = 1 << 20;
/// Largest data chunk the worker emits.
pub const MAX_DATA: usize = 32 * 1024;
/// Header size in bytes.
pub const HEADER: usize = 30;
const MAGIC: [u8; 4] = *b"CMSW";

/// What a frame carries.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Kind {
    /// Host to worker: protocol hello; its nonce is the run's nonce.
    Hello = 1,
    /// Worker to host: ready, with the worker's identity.
    Ready = 2,
    /// Host to worker: the script and its settings.
    Execute = 3,
    /// Host to worker: stop the script.
    Cancel = 4,
    /// Worker to host: a chunk of the script's stdout.
    Stdout = 5,
    /// Worker to host: a chunk of the script's stderr.
    Stderr = 6,
    /// Worker to host: the script ended.
    Done = 7,
    /// Worker to host: the run could not be carried out.
    Error = 8,
}

impl Kind {
    fn from_u8(v: u8) -> Option<Self> {
        Some(match v {
            1 => Self::Hello,
            2 => Self::Ready,
            3 => Self::Execute,
            4 => Self::Cancel,
            5 => Self::Stdout,
            6 => Self::Stderr,
            7 => Self::Done,
            8 => Self::Error,
            _ => return None,
        })
    }
}

/// One decoded frame.
#[derive(Debug, PartialEq, Eq)]
pub struct Frame {
    /// Frame kind.
    pub kind: Kind,
    /// Sequence number: strictly increasing per direction, starting at 0.
    pub seq: u32,
    /// The run's nonce.
    pub nonce: [u8; 16],
    /// Payload bytes.
    pub payload: Vec<u8>,
}

/// Why a frame could not be read.
#[derive(Debug, thiserror::Error)]
pub enum FrameError {
    /// The stream ended exactly between frames.
    #[error("end of stream")]
    Eof,
    /// The stream ended inside a frame.
    #[error("truncated frame")]
    Truncated,
    /// Magic, version, kind or length is invalid.
    #[error("malformed frame")]
    Malformed,
    /// The underlying read failed.
    #[error("io error")]
    Io(#[from] io::Error),
}

/// Writes one frame.
///
/// # Errors
/// Fails when the payload is larger than [`MAX_PAYLOAD`] or the write fails.
pub fn write_frame<W: Write>(
    w: &mut W,
    kind: Kind,
    seq: u32,
    nonce: &[u8; 16],
    payload: &[u8],
) -> io::Result<()> {
    let len = u32::try_from(payload.len())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "payload too large"))?;
    if payload.len() > MAX_PAYLOAD {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "payload too large",
        ));
    }
    let mut head = [0u8; HEADER];
    head[..4].copy_from_slice(&MAGIC);
    head[4] = VERSION;
    head[5] = kind as u8;
    head[6..10].copy_from_slice(&seq.to_le_bytes());
    head[10..14].copy_from_slice(&len.to_le_bytes());
    head[14..30].copy_from_slice(nonce);
    w.write_all(&head)?;
    w.write_all(payload)?;
    w.flush()
}

/// Reads one frame. The length is checked before any payload memory is reserved.
///
/// # Errors
/// [`FrameError::Eof`] at a clean end of stream, otherwise the reason the bytes are not a frame.
pub fn read_frame<R: Read>(r: &mut R) -> Result<Frame, FrameError> {
    let mut head = [0u8; HEADER];
    let mut got = 0;
    while got < HEADER {
        match r.read(&mut head[got..]) {
            Ok(0) if got == 0 => return Err(FrameError::Eof),
            Ok(0) => return Err(FrameError::Truncated),
            Ok(n) => got += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(FrameError::Io(e)),
        }
    }
    if head[..4] != MAGIC || head[4] != VERSION {
        return Err(FrameError::Malformed);
    }
    let kind = Kind::from_u8(head[5]).ok_or(FrameError::Malformed)?;
    let seq = u32::from_le_bytes([head[6], head[7], head[8], head[9]]);
    let len = u32::from_le_bytes([head[10], head[11], head[12], head[13]]) as usize;
    if len > MAX_PAYLOAD {
        return Err(FrameError::Malformed);
    }
    let mut nonce = [0u8; 16];
    nonce.copy_from_slice(&head[14..30]);
    let mut payload = vec![0u8; len];
    r.read_exact(&mut payload).map_err(|e| {
        if e.kind() == io::ErrorKind::UnexpectedEof {
            FrameError::Truncated
        } else {
            FrameError::Io(e)
        }
    })?;
    Ok(Frame {
        kind,
        seq,
        nonce,
        payload,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_frame_round_trips() {
        let mut buf = Vec::new();
        write_frame(&mut buf, Kind::Stdout, 7, &[9; 16], b"hello").unwrap();
        let f = read_frame(&mut buf.as_slice()).unwrap();
        assert_eq!(
            f,
            Frame {
                kind: Kind::Stdout,
                seq: 7,
                nonce: [9; 16],
                payload: b"hello".to_vec()
            }
        );
    }

    #[test]
    fn a_claimed_gigabyte_is_refused_before_it_is_allocated() {
        let mut buf = Vec::new();
        write_frame(&mut buf, Kind::Cancel, 0, &[0; 16], b"").unwrap();
        buf[10..14].copy_from_slice(&(1u32 << 30).to_le_bytes());
        assert!(matches!(
            read_frame(&mut buf.as_slice()),
            Err(FrameError::Malformed)
        ));
    }

    #[test]
    fn script_text_that_looks_like_json_is_not_a_frame() {
        let noise = br#"{"type":"done","exitCode":0}   padding padding padding"#;
        assert!(matches!(
            read_frame(&mut noise.as_slice()),
            Err(FrameError::Malformed)
        ));
    }

    #[test]
    fn truncation_and_clean_end_are_told_apart() {
        let mut buf = Vec::new();
        write_frame(&mut buf, Kind::Done, 1, &[1; 16], b"abc").unwrap();
        assert!(matches!(
            read_frame(&mut &buf[..HEADER - 3]),
            Err(FrameError::Truncated)
        ));
        assert!(matches!(
            read_frame(&mut &buf[..HEADER + 1]),
            Err(FrameError::Truncated)
        ));
        assert!(matches!(read_frame(&mut &b""[..]), Err(FrameError::Eof)));
    }
}
