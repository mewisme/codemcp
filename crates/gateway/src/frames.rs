//! Bounded newline-delimited frames over any async byte stream.

use codemcp_protocol::MAX_FRAME_BYTES;
use tokio::io::{AsyncBufRead, AsyncBufReadExt};

/// Reads one line of at most [`MAX_FRAME_BYTES`]. `Ok(None)` = EOF. `Ok(Some(Err(())))` = oversize line, which is
/// discarded up to its newline so the stream stays in sync.
pub async fn read_bounded_line<R: AsyncBufRead + Unpin>(
    r: &mut R,
) -> std::io::Result<Option<Result<Vec<u8>, ()>>> {
    let mut buf = Vec::new();
    let mut overflow = false;
    loop {
        let chunk = r.fill_buf().await?;
        if chunk.is_empty() {
            return Ok(if buf.is_empty() && !overflow {
                None
            } else if overflow {
                Some(Err(()))
            } else {
                Some(Ok(buf))
            });
        }
        let (take, found) = match chunk.iter().position(|b| *b == b'\n') {
            Some(i) => (i, true),
            None => (chunk.len(), false),
        };
        if !overflow {
            if buf.len() + take > MAX_FRAME_BYTES {
                overflow = true;
                buf.clear();
            } else {
                buf.extend_from_slice(&chunk[..take]);
            }
        }
        r.consume(take + usize::from(found));
        if found {
            return Ok(Some(if overflow { Err(()) } else { Ok(buf) }));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::BufReader;

    #[tokio::test]
    async fn splits_lines_and_survives_oversize() {
        let mut data = b"one\n".to_vec();
        data.extend(vec![b'x'; MAX_FRAME_BYTES + 5]);
        data.extend_from_slice(b"\ntwo\n");
        let mut r = BufReader::with_capacity(4096, &data[..]);
        assert_eq!(
            read_bounded_line(&mut r).await.unwrap(),
            Some(Ok(b"one".to_vec()))
        );
        assert_eq!(read_bounded_line(&mut r).await.unwrap(), Some(Err(())));
        assert_eq!(
            read_bounded_line(&mut r).await.unwrap(),
            Some(Ok(b"two".to_vec()))
        );
        assert_eq!(read_bounded_line(&mut r).await.unwrap(), None);
    }

    #[tokio::test]
    async fn unterminated_final_line_is_returned() {
        let mut r = BufReader::new(&b"tail"[..]);
        assert_eq!(
            read_bounded_line(&mut r).await.unwrap(),
            Some(Ok(b"tail".to_vec()))
        );
    }
}
