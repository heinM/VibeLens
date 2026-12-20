//! The event forwarder every SQL execute command uses: engine → (masking) → webview channel.

use tauri::ipc::Channel;
use tokio::sync::mpsc;
use vibelens_core::masking::ResultMasker;
use vibelens_core::model::{ConnectionProfile, QueryEvent};
use vibelens_core::pg::{PgTab, masked_tab_run};

/// Returns the sender an engine streams into; its events are forwarded to `on_event`. When the
/// stored `profile` masks personal data, rows and error text are masked here, before they cross
/// IPC. The decision comes from the profile the command loaded, never from the webview.
pub(crate) fn forward(
    profile: &ConnectionProfile,
    sql: &str,
    on_event: Channel<QueryEvent>,
) -> mpsc::Sender<QueryEvent> {
    let masker = profile
        .pii_masking
        .is_masked()
        .then(|| ResultMasker::for_script(profile.engine, sql));
    forward_masked(masker, on_event)
}

/// The masker for a run of a PostgreSQL SQL tab (`None`: the profile does not mask), and the
/// tab to run it as. On a masking profile a run that is exempt from value masking is never
/// one on a session the tab keeps: see [`masked_tab_run`], which decides both together.
/// `holds`: the engine holds a session for the tab, or one of its runs is going.
pub(crate) fn pg_tab_masker(
    profile: &ConnectionProfile,
    sql: &str,
    tab: Option<PgTab>,
    holds: bool,
) -> (Option<ResultMasker>, Option<PgTab>) {
    if !profile.pii_masking.is_masked() {
        return (None, tab);
    }
    let (masker, tab) = masked_tab_run(sql, tab, holds);
    (Some(masker), tab)
}

/// [`forward`] with the masker already chosen.
pub(crate) fn forward_masked(
    mut masker: Option<ResultMasker>,
    on_event: Channel<QueryEvent>,
) -> mpsc::Sender<QueryEvent> {
    let (tx, mut rx) = mpsc::channel::<QueryEvent>(16);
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

#[cfg(test)]
mod tests {
    use super::*;

    fn profile(masking: &str) -> ConnectionProfile {
        serde_json::from_value(serde_json::json!({
            "id": "p1", "name": "orders", "engine": "postgres", "host": "db.example.test",
            "port": 5432, "database": "shop", "auth": {"kind": "none"}, "tunnel": null,
            "color": null, "createdAt": null, "updatedAt": null, "piiMasking": masking
        }))
        .unwrap()
    }

    fn tab(manual: bool, expect_open: bool, alongside: bool) -> PgTab {
        PgTab {
            key: "t".into(),
            manual,
            expect_open,
            alongside,
        }
    }

    const CATALOG_READ: &str = "SELECT rolname FROM pg_roles";

    /// The exemption for catalog reads is judged from the statement's text, which says
    /// nothing on a session where the user has made a temporary table called `pg_roles`. So
    /// a run that gets the exemption is never a run on the session a tab keeps.
    #[test]
    fn a_run_exempt_from_masking_never_goes_to_a_kept_session() {
        let p = profile("mask");
        let exempt = |m: &Option<ResultMasker>| m.as_ref().is_some_and(ResultMasker::is_exempt);

        // Not from a SQL tab (the Roles and Permissions tabs): exempt, as before.
        let (m, t) = pg_tab_masker(&p, CATALOG_READ, None, false);
        assert!(exempt(&m) && t.is_none());

        // A tab the engine holds a session for, or whose run is going: masked, on its session.
        let (m, t) = pg_tab_masker(&p, CATALOG_READ, Some(tab(false, false, false)), true);
        assert!(m.is_some() && !exempt(&m) && !t.unwrap().alongside);
        // A tab that says it has a transaction, or is in manual commit mode (the run would
        // open one): the same.
        for t in [tab(false, true, false), tab(true, false, false)] {
            let (m, t) = pg_tab_masker(&p, CATALOG_READ, Some(t), false);
            assert!(m.is_some() && !exempt(&m) && !t.unwrap().alongside);
        }

        // An auto-commit tab with nothing held: exempt, and sent where no session is kept,
        // whatever the tab comes to hold before the run starts.
        let (m, t) = pg_tab_masker(&p, CATALOG_READ, Some(tab(false, false, false)), false);
        assert!(exempt(&m) && t.unwrap().alongside);
        let (m, t) = pg_tab_masker(&p, CATALOG_READ, Some(tab(false, false, true)), true);
        assert!(exempt(&m) && t.unwrap().alongside);

        // Anything that is not a catalog read is masked and runs where it would have.
        let (m, t) = pg_tab_masker(
            &p,
            "SELECT email FROM customers",
            Some(tab(false, false, false)),
            false,
        );
        assert!(m.is_some() && !exempt(&m) && !t.unwrap().alongside);

        // A profile that does not mask: no masker, and nothing about the run changes.
        let (m, t) = pg_tab_masker(
            &profile("off"),
            CATALOG_READ,
            Some(tab(false, false, false)),
            false,
        );
        assert!(m.is_none() && !t.unwrap().alongside);
    }
}
