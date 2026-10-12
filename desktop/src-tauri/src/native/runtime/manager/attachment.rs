//! Credential-free native attachment progress and sanitized failure status.
use super::*;

#[derive(Clone, Debug, Serialize)]
pub struct RuntimeAttachmentStatus {
    pub stage: &'static str,
    pub target_id: Option<String>,
    pub elapsed_ms: u64,
    pub attempt: u32,
    pub error: Option<String>,
}

pub(super) struct AttachmentProgress {
    stage: &'static str,
    target_id: Option<String>,
    started: Instant,
    attempt: u32,
    error: Option<String>,
}

impl Default for AttachmentProgress {
    fn default() -> Self {
        Self {
            stage: "idle",
            target_id: None,
            started: Instant::now(),
            attempt: 0,
            error: None,
        }
    }
}

impl RuntimeTargetManager {
    /// Read-only, credential-free progress for UI and diagnostics. This does
    /// not project candidate session identity before transactional cutover.
    pub fn attachment_status(&self) -> RuntimeAttachmentStatus {
        match self.attachment.lock() {
            Ok(progress) => RuntimeAttachmentStatus {
                stage: progress.stage,
                target_id: progress.target_id.clone(),
                elapsed_ms: progress
                    .started
                    .elapsed()
                    .as_millis()
                    .min(u128::from(u64::MAX)) as u64,
                attempt: progress.attempt,
                error: progress.error.clone(),
            },
            Err(_) => RuntimeAttachmentStatus {
                stage: "failed",
                target_id: None,
                elapsed_ms: 0,
                attempt: 0,
                error: Some("Desktop attachment state is unavailable".to_owned()),
            },
        }
    }

    pub(super) fn set_attachment_stage(
        &self,
        stage: &'static str,
        target: Option<&str>,
        error: Option<String>,
    ) {
        if let Ok(mut progress) = self.attachment.lock() {
            if stage == "inspecting" {
                progress.attempt = progress.attempt.saturating_add(1);
            }
            progress.started = Instant::now();
            progress.stage = stage;
            progress.target_id = target.map(str::to_owned);
            progress.error = error;
            eprintln!(
                "CodeMCP Desktop attachment stage={stage} attempt={} target={}",
                progress.attempt,
                target.unwrap_or("none"),
            );
        }
    }

    pub(super) fn attachment_failed(&self, target: &str, stage: &'static str, error: &str) {
        // Do not project arbitrary backend strings, paths or credentials.
        // Full internal error diagnostics are deliberately kept off the IPC.
        let message = sanitized_attachment_error(stage, error);
        self.set_attachment_stage("failed", Some(target), Some(message));
        if let Ok(mut last) = self.last_attach_failure.lock() {
            *last = Some(Instant::now());
        }
    }
}

fn sanitized_attachment_error(stage: &str, error: &str) -> String {
    if error.contains("timed out") || error.contains("time limit") {
        format!("Desktop runtime attachment timed out during {stage}")
    } else if error.contains("runtime command failed") {
        format!("Desktop runtime WSL command failed during {stage}")
    } else if error.contains("rejected") || error.contains("authentication") {
        "Desktop runtime rejected the session".to_owned()
    } else if error.contains("protocol") || error.contains("incompatible") {
        "Desktop runtime protocol is incompatible".to_owned()
    } else {
        format!("Desktop runtime attachment failed during {stage}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attachment_failure_projection_redacts_backend_paths_and_credentials() {
        let private = "bootstrap token=abc123 at /home/private/run.sock";
        for detail in [
            private.to_owned(),
            format!("authentication rejected: {private}"),
            format!("runtime command failed: {private}"),
            format!("protocol incompatible: {private}"),
            format!("command timed out: {private}"),
        ] {
            let projected = sanitized_attachment_error("connecting", &detail);
            assert!(!projected.contains("token="));
            assert!(!projected.contains("/home/private"));
            assert!(!projected.contains("run.sock"));
        }
        assert_eq!(
            sanitized_attachment_error("connecting", "authentication rejected"),
            "Desktop runtime rejected the session"
        );
        assert_eq!(AttachmentProgress::default().attempt, 0);
    }
}
