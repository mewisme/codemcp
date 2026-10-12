//! Single bounded outgoing writer per control or stream channel.
use super::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ChannelFailure {
    Control,
    Stream,
}

pub(super) fn spawn_writer<W>(
    mut writer: W,
    mut outgoing: mpsc::Receiver<WireFrame>,
    failure: ChannelFailure,
    failure_tx: mpsc::Sender<ChannelFailure>,
    mut shutdown_rx: watch::Receiver<bool>,
) where
    W: AsyncWrite + Unpin + Send + 'static,
{
    tokio::spawn(async move {
        loop {
            tokio::select! {
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        return;
                    }
                }
                frame = outgoing.recv() => {
                    let Some(frame) = frame else {
                        return;
                    };
                    match timeout(WRITE_TIMEOUT, write_wire_frame(&mut writer, &frame)).await {
                        Ok(Ok(())) => {}
                        _ => {
                            let _ = failure_tx.try_send(failure);
                            return;
                        }
                    }
                }
            }
        }
    });
}
