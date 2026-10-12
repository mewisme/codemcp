//! Periodic channel heartbeats sharing the bound session cancellation signal.
use super::*;

pub(super) fn spawn_heartbeat(
    binding: SessionBinding,
    channel: ChannelRole,
    sender: mpsc::Sender<WireFrame>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    tokio::spawn(async move {
        loop {
            tokio::select! {
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        return;
                    }
                }
                _ = sleep(HEARTBEAT_INTERVAL) => {
                    let envelope = Envelope::with_binding(MessageKind::Heartbeat, channel, &binding);
                    if sender.send(WireFrame::unauthenticated(envelope)).await.is_err() {
                        return;
                    }
                }
            }
        }
    });
}
