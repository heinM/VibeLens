//! The event forwarder every SQL execute command uses: engine → (masking) → webview channel.

use tauri::ipc::Channel;
use tokio::sync::mpsc;
use vibelens_core::masking::ResultMasker;
use vibelens_core::model::{ConnectionProfile, ExecOptions, QueryEvent};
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
/// `holds`: the engine holds a session for the tab, or one of its runs is going. An exempt
/// run is also marked in `opts` to resolve its names in `pg_catalog` only.
pub(crate) fn pg_tab_masker(
    profile: &ConnectionProfile,
    sql: &str,
    tab: Option<PgTab>,
    holds: bool,
    opts: &mut ExecOptions,
) -> (Option<ResultMasker>, Option<PgTab>) {
    if !profile.pii_masking.is_masked() {
        return (None, tab);
    }
    let (masker, tab) = masked_tab_run(sql, tab, holds, opts);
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

    /// What the command decides for one run: is its result exempt from value masking, does
    /// it run alongside (never on the tab's session), are its names pinned to `pg_catalog`.
    /// Starts from options that claim the pin, as a webview could not but a bug might.
    fn decide(
        p: &ConnectionProfile,
        sql: &str,
        tab: Option<PgTab>,
        holds: bool,
    ) -> (bool, Option<bool>, bool) {
        let mut opts = ExecOptions {
            names_in_catalog: true,
            ..ExecOptions::default()
        };
        let (m, t) = pg_tab_masker(p, sql, tab, holds, &mut opts);
        let exempt = m.as_ref().is_some_and(ResultMasker::is_exempt);
        // Masked at all, on a masking profile.
        assert_eq!(m.is_some(), p.pii_masking.is_masked());
        (exempt, t.map(|t| t.alongside), opts.names_in_catalog)
    }

    /// The exemption for catalog reads is judged from the statement's text, which says
    /// nothing on a session where the user has made a temporary table called `pg_roles`, or
    /// under a `search_path` that puts a schema of theirs before `pg_catalog`. So a run that
    /// gets the exemption is never a run on the session a tab keeps, and always one whose
    /// names are pinned to `pg_catalog`: exempt and pinned are decided together.
    #[test]
    fn a_run_exempt_from_masking_is_pinned_and_never_goes_to_a_kept_session() {
        let p = profile("mask");
        let plain = || Some(tab(false, false, false));

        // Not from a SQL tab (the Roles and Permissions tabs): exempt, as before, and pinned.
        assert_eq!(decide(&p, CATALOG_READ, None, false), (true, None, true));

        // A tab the engine holds a session for, or whose run is going: masked, on its
        // session, not pinned.
        assert_eq!(
            decide(&p, CATALOG_READ, plain(), true),
            (false, Some(false), false)
        );
        // A tab that says it has a transaction, or is in manual commit mode (the run would
        // open one): the same.
        for t in [tab(false, true, false), tab(true, false, false)] {
            assert_eq!(
                decide(&p, CATALOG_READ, Some(t), false),
                (false, Some(false), false)
            );
        }

        // An auto-commit tab with nothing held: exempt, pinned, and sent where no session is
        // kept, whatever the tab comes to hold before the run starts.
        assert_eq!(
            decide(&p, CATALOG_READ, plain(), false),
            (true, Some(true), true)
        );
        let side = Some(tab(false, false, true));
        assert_eq!(
            decide(&p, CATALOG_READ, side, true),
            (true, Some(true), true)
        );

        // Anything that is not a catalog read is masked, runs where it would have, and keeps
        // the user's own search_path.
        for sql in [
            "SELECT email FROM customers",
            "SELECT 1; SELECT rolname FROM pg_roles",
        ] {
            assert_eq!(decide(&p, sql, plain(), false), (false, Some(false), false));
            assert_eq!(decide(&p, sql, None, false), (false, None, false));
        }

        // A profile that does not mask: no masker, and nothing about the run changes (the
        // options are left as they came).
        let off = profile("off");
        assert_eq!(
            decide(&off, CATALOG_READ, plain(), false),
            (false, Some(false), true)
        );
    }
}
