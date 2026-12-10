//! The event forwarder every SQL execute command uses: engine → (masking) → webview channel.

use tauri::ipc::Channel;
use tokio::sync::mpsc;
use vibelens_core::masking::ResultMasker;
use vibelens_core::model::{ConnectionProfile, QueryEvent};

/// Returns the sender an engine streams into; its events are forwarded to `on_event`. When the
/// stored `profile` masks personal data, rows and error text are masked here, before they cross
/// IPC. The decision comes from the profile the command loaded, never from the webview.
pub(crate) fn forward(
    profile: &ConnectionProfile,
    sql: &str,
    on_event: Channel<QueryEvent>,
) -> mpsc::Sender<QueryEvent> {
    let (tx, mut rx) = mpsc::channel::<QueryEvent>(16);
    let mut masker = profile
        .pii_masking
        .is_masked()
        .then(|| ResultMasker::for_script(profile.engine, sql));
    tauri::async_runtime::spawn(async move {
        while let Some(ev) = rx.recv().await {
            let ev = match masker.as_mut() {
                Some(m) => m.apply(ev),
                None => ev,
            };
            if on_event.send(ev).is_err() {
                break;
            }
        }
    });
    tx
}
