//! Sessions a SQL tab keeps: a transaction that stays open between runs.
//!
//! Everything else in this engine borrows a pooled session for one run and resets it on the way
//! back, which would roll an open transaction back. A tab that has one open (manual commit
//! mode, or the user's own `BEGIN`) therefore **pins** its session: the very same pooled
//! connection, parked here under the tab's key instead of being returned.
//!
//! A pinned session is released
//! - when a run, Commit or Rollback leaves no transaction open (checked on the server, not
//!   guessed from the text),
//! - when the tab closes or switches connection ([`PgHandle::tab_release`]); a release that
//!   arrives while a run of the tab is still going is honoured when that run ends,
//! - when the webview starts and no longer has the tab ([`PgHandle::tab_sweep`]),
//! - when the connection is disconnected or replaced ([`PgHandle::close`]),
//!
//! and always through `PooledConn::release` (session reset, then back to the pool) or by
//! closing it, exactly like a session that was never pinned.
//!
//! If a pinned session dies, its transaction died with it. That is never papered over by
//! running on a fresh session: the tab is told the transaction is gone, once, and only then
//! starts again from nothing.
//!
//! A tab has one main run at a time, enforced here: its key is registered when the run starts,
//! not when it ends with something to keep. And in manual commit mode nothing becomes permanent
//! except by a `COMMIT`: a script that ends the transaction and goes on gets a new one.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use tokio::sync::{OwnedMutexGuard, mpsc};
use tokio_postgres::error::SqlState;
use tokio_postgres::{Client, SimpleQueryMessage};
use tokio_util::sync::CancellationToken;

use super::PgHandle;
use super::connect::LIVENESS_TIMEOUT;
use super::error::{is_connection_lost, map_pg_error};
use super::exec::{
    End, NO_STATEMENT, Outcome, PooledConn, REOPENED_NOTICE, ScriptCtx, TX_CLEAN, TX_OPEN, commits,
    is_tx_control, leading_words, normalise, run_script, split_script, tx_effect,
};
use crate::error::{CoreError, Result};
use crate::masking::ResultMasker;
use crate::model::*;

/// The SQL tab a run belongs to.
#[derive(Debug, Clone)]
pub struct PgTab {
    /// Identifies the tab for as long as it is open. Sessions are looked up by this key inside
    /// one handle, that is one (profile, database), so a key never reaches another connection.
    pub key: String,
    /// Manual commit: statements run in a transaction the app opens, ended only by Commit or
    /// Rollback. Off is auto-commit, where a session is kept only while a transaction the
    /// user opened themselves (`BEGIN`) is open.
    pub manual: bool,
    /// The tab believes it has a transaction open. If no such session exists (it was lost, or
    /// the whole connection was replaced), the run is refused instead of starting afresh.
    pub expect_open: bool,
    /// A run started next to the tab's main one while that is still going. It gets a session
    /// of its own, which is never kept: such a run is not part of the tab's transaction, and a
    /// transaction it leaves open is rolled back, as for a run without a tab.
    pub alongside: bool,
}

pub(super) const LOST: &str = "The connection was lost while this tab had an open transaction. The transaction is gone and nothing in it was committed. Run the statements again to redo the work.";
const COMMIT_UNKNOWN: &str = "The connection was lost while the transaction was being committed. It may or may not have been committed; check the data before you repeat the work.";
const RUNNING: &str = "This tab is already running a statement. Wait for it to finish or cancel it; to run a second query next to it, use Run alongside.";
const BUSY: &str = "This tab's session is still busy with another statement. A tab with an open transaction has one session, so its statements run one at a time: wait for the statement to finish, or cancel it.";
const ABORTED: &str = "A statement in this tab's transaction failed, so the server refuses everything until the transaction is rolled back. Roll it back, then run the statements again.";
const NO_READ_ONLY_INSIDE: &str = "This tab has an open transaction, and read-only mode cannot be enforced inside it. Commit or roll it back first, or turn read-only off.";
/// Why manual commit is not offered through a pg-proxy in shunt mode (also shown in the UI).
pub const MANUAL_UNAVAILABLE: &str = "Manual commit is not available on this connection: its PGProxy runs in shunt mode, which refuses BEGIN, COMMIT and ROLLBACK, so every statement commits on its own.";

/// How long a `ROLLBACK` may take before the session is closed instead (which also rolls back).
const ROLLBACK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

const LOST_TX: TabTx = TabTx {
    state: TxState::Lost,
    since_ms: None,
    busy: false,
    ended: None,
};

/// The status and the words for a transaction that went with its session. `commit_unknown`:
/// a `COMMIT` was in flight, so "nothing was committed" cannot be said.
fn lost_tx(commit_unknown: bool) -> (TabTx, &'static str) {
    if commit_unknown {
        (
            TabTx {
                ended: Some(TxEnd::CommitUnknown),
                ..LOST_TX
            },
            COMMIT_UNKNOWN,
        )
    } else {
        (LOST_TX, LOST)
    }
}

/// How the statements that completed (`done`) left the transaction the run started in, if one
/// of them ended it: the first that did decides, later ones act on transactions of their own.
fn ended_by(done: &[String]) -> Option<TxEnd> {
    done.iter().find_map(|s| {
        (tx_effect(s) == Some(TX_CLEAN)).then(|| {
            if commits(s) {
                TxEnd::Committed
            } else {
                TxEnd::RolledBack
            }
        })
    })
}

/// What a tab is told when it asks for something on a transaction that ended while a cancel
/// was settling, before the tab had heard of it. Never "nothing was committed" unless that
/// is known.
fn ended_words(ended: TxEnd) -> &'static str {
    match ended {
        TxEnd::Committed => {
            "This tab's transaction was committed before the last run was cancelled, so none is open now. Nothing was run this time; run the statements again if you still want them."
        }
        TxEnd::RolledBack => {
            "This tab's transaction was rolled back before the last run was cancelled, so none is open now and nothing in it was committed. Nothing was run this time."
        }
        TxEnd::CommitUnknown => {
            "The last run was cancelled while COMMIT was still waiting for the server, and the transaction is no longer open: it may or may not have been committed. Nothing was run this time; check the data before you repeat the work."
        }
        TxEnd::Unknown => {
            "This tab's transaction ended while the last run was being cancelled, and the server did not say how. Nothing was run this time; check the data before you repeat the work."
        }
    }
}

/// A first run's registration (see [`Pin::provisional`]): forgotten when the run is over
/// unless the run kept its session, however the run ends.
struct FirstRun<'a> {
    handle: &'a PgHandle,
    key: &'a str,
    pin: Arc<Pin>,
}

impl Drop for FirstRun<'_> {
    fn drop(&mut self) {
        if self.pin.provisional.load(Ordering::SeqCst) {
            self.handle.unpin(self.key, &self.pin);
        }
    }
}

/// Holds one of the handle's slots for tab runs (see [`PgHandle::tab_slot`]).
pub(super) struct TabSlot<'a>(&'a PgHandle);

impl Drop for TabSlot<'_> {
    fn drop(&mut self) {
        self.0.tab_running.fetch_sub(1, Ordering::SeqCst);
    }
}

struct Pin {
    /// `None` inside while a run, a cancel or a commit has the session out.
    conn: Arc<tokio::sync::Mutex<Option<PooledConn>>>,
    status: Mutex<TabTx>,
    /// The tab's first run is going and nothing is kept yet. The pin is registered from the
    /// start all the same, so that a release that arrives meanwhile (the tab was closed) is
    /// seen when the run ends, and a second run for the tab cannot start next to it.
    provisional: AtomicBool,
}

impl Pin {
    fn status(&self) -> TabTx {
        *self.status.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// The sessions tabs keep on one handle.
#[derive(Default)]
pub(super) struct TabSessions {
    pins: HashMap<String, Arc<Pin>>,
    /// Tabs whose session died outside a run (found by a status check, or while a cancel was
    /// settling). The tab's next run is refused with [`LOST`] and clears the entry, so the
    /// loss cannot go unnoticed. `true`: a `COMMIT` was in flight ([`COMMIT_UNKNOWN`]).
    lost: HashMap<String, bool>,
    /// Tabs whose transaction ended while a cancel was settling, after the run had reported:
    /// how it ended, for the tab's next status check. Cleared by its next run or release.
    ended: HashMap<String, TxEnd>,
}

impl TabSessions {
    /// Sessions kept for a transaction. A first run still going is counted as a run.
    pub(super) fn count(&self) -> usize {
        self.pins
            .values()
            .filter(|p| !p.provisional.load(Ordering::SeqCst))
            .count()
    }

    pub(super) fn clear(&mut self) {
        // Dropping a pinned connection closes it, which ends its transaction on the server.
        self.pins.clear();
        self.lost.clear();
        self.ended.clear();
    }
}

pub(super) enum Probe {
    Idle,
    Open,
    Aborted,
    Lost,
}

/// Asks the server whether the session is inside a transaction block. Outside one, a statement
/// is its own transaction, so the transaction's start time is the statement's; inside one it is
/// the earlier time the block began. In an aborted transaction the server refuses the question
/// itself with SQLSTATE 25P02. The driver does not expose the protocol's own status byte.
///
/// Every name in it is schema-qualified, the operator too: the session is the user's, and a
/// `<>` of their own earlier in `search_path` must not answer in the server's place.
pub(super) async fn probe(client: &Client) -> Probe {
    let q = client.simple_query(
        "SELECT pg_catalog.transaction_timestamp() OPERATOR(pg_catalog.<>) pg_catalog.statement_timestamp()",
    );
    match tokio::time::timeout(LIVENESS_TIMEOUT, q).await {
        Err(_) => Probe::Lost,
        Ok(Ok(msgs)) => {
            let answer = msgs.iter().find_map(|m| match m {
                SimpleQueryMessage::Row(r) => r.get(0).map(str::to_owned),
                _ => None,
            });
            match answer.as_deref() {
                Some("t") => Probe::Open,
                Some("f") => Probe::Idle,
                // Not an answer we can read: do not keep a session we cannot vouch for.
                _ => Probe::Lost,
            }
        }
        Ok(Err(e)) if e.code() == Some(&SqlState::IN_FAILED_SQL_TRANSACTION) => Probe::Aborted,
        Ok(Err(e)) => {
            tracing::debug!(error = %map_pg_error(&e), "transaction state check failed");
            Probe::Lost
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

fn first_word(sql: &str) -> Option<String> {
    leading_words(&normalise(sql), 1).into_iter().next()
}

/// The script contains a statement that commits (`COMMIT`, `END`), as the server's scanner
/// reads it. On a production connection that makes the run a write, whatever else is in it.
pub fn script_commits(sql: &str) -> bool {
    split_script(sql)
        .iter()
        .any(|s| matches!(first_word(s).as_deref(), Some("COMMIT" | "END")))
}

/// What the production write guard says about committing a tab's transaction.
pub const COMMIT_GUARD: &str = "COMMIT makes every change in this tab's open transaction permanent";

/// Why a tab's run on a production connection needs typed confirmation on account of its
/// transaction, or `None`. The SQL classifier calls `COMMIT` session control, which is right
/// for a script that carries its own writes (those are what it flags). A tab that holds a
/// transaction open is different: the writes were sent earlier, and this is the statement
/// that makes them permanent.
///
/// Whether the tab holds a transaction is deliberately not asked: the answer could change
/// between this check and the run (a first run of the tab may still be on its way to keeping
/// its session), and a `COMMIT` would then run unguarded. Every `COMMIT` in a tab's own run
/// is confirmed instead; one that finds no transaction open does nothing. A run alongside
/// never uses the tab's session, so its `COMMIT` cannot end the tab's transaction.
pub fn commit_guard_reason(sql: &str, tab: &PgTab) -> Option<String> {
    (!tab.alongside && script_commits(sql)).then(|| COMMIT_GUARD.to_string())
}

/// The masker for a run on a connection that masks personal data, and the tab to run it as.
///
/// One statement that only reads role and privilege catalogs is exempt from value masking
/// ([`ResultMasker::for_script`]). That judgement is made from the statement's text, which is
/// only sound on a session nothing of the user's has touched: on a session a tab keeps, a
/// temporary table named like a catalog is found first, and its rows would arrive unmasked.
/// So an exempt run never runs on a kept session, by construction rather than by checking
/// what the tab holds at this moment (a first run may be about to keep one):
/// - a tab in manual commit mode, or one that holds or expects a transaction, gets no
///   exemption and runs where it would have;
/// - any other tab run that is exempt is sent down the path of a run alongside: a pooled
///   session, reset before and after, never the tab's, never kept.
///
/// The text is also only sound if its unqualified names mean the catalogs. A role or database
/// default `search_path` can say otherwise on any session, kept or not. So every exempt run,
/// from a tab or not, is marked in `opts` to have its names resolved in `pg_catalog` only
/// (`ExecOptions::names_in_catalog`, applied in the run's setup; the run fails if it cannot
/// be). Exempt and marked go together: this function is the only place either is decided.
pub fn masked_tab_run(
    sql: &str,
    tab: Option<PgTab>,
    holds: bool,
    opts: &mut ExecOptions,
) -> (ResultMasker, Option<PgTab>) {
    opts.names_in_catalog = false;
    let masker = ResultMasker::for_script(EngineKind::Postgres, sql);
    if !masker.is_exempt() {
        return (masker, tab);
    }
    let tab = match tab {
        None => None,
        Some(t) if t.alongside => Some(t),
        Some(t) if !t.manual && !t.expect_open && !holds => Some(PgTab {
            alongside: true,
            ..t
        }),
        Some(t) => return (ResultMasker::default(), Some(t)),
    };
    // The exemption and the pin are one decision: set here and nowhere else.
    opts.names_in_catalog = true;
    (masker, tab)
}

fn failed(statement_index: Option<usize>, error: CoreError) -> End {
    End::Failed {
        statement_index,
        error,
    }
}

async fn tell(tx: &mpsc::Sender<QueryEvent>, status: TabTx) {
    let _ = tx.send(QueryEvent::Transaction { status }).await;
}

impl PgHandle {
    fn tabs(&self) -> MutexGuard<'_, TabSessions> {
        self.tabs.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Manual commit can be used on this connection (not through a pg-proxy in shunt mode).
    pub fn supports_manual_commit(&self) -> bool {
        !self.shared.no_transactions()
    }

    /// How many sessions tabs may use at once on this connection: all of the pool but one,
    /// which stays free for the sidebar's catalog reads (a pool of one has nothing to spare).
    pub fn tab_session_limit(&self) -> usize {
        let pool = self.shared.params.options.max_pool_size.max(1);
        pool.saturating_sub(1).max(1)
    }

    /// Claims a session for a tab run, or says why not. Sessions in use by tabs are the runs
    /// in flight plus the sessions kept for open transactions. A file import claims one too:
    /// it holds a session for as long as the file takes, and without a claim it would wait in
    /// the pool's queue behind sessions that tabs keep, or take the one left for browsing. Refusing at once is the point:
    /// the alternative is the run waiting in the pool's queue with no word to the user, and
    /// the sidebar waiting behind it.
    pub(super) fn tab_slot(&self) -> std::result::Result<TabSlot<'_>, CoreError> {
        let limit = self.tab_session_limit();
        let running = self.tab_running.fetch_add(1, Ordering::SeqCst);
        let slot = TabSlot(self);
        let kept = self.kept_sessions();
        if running + kept >= limit {
            let pool = self.shared.params.options.max_pool_size.max(1);
            let held = match kept {
                0 => String::new(),
                1 => ", 1 of them kept by a tab with an open transaction".into(),
                n => format!(", {n} of them kept by tabs with open transactions"),
            };
            return Err(CoreError::Invalid(format!(
                "This connection is already using {} of its {pool} sessions for queries{held}, and one stays free for browsing. Wait for a query to finish, cancel one, or raise the pool size in the connection's settings.",
                running + kept
            )));
        }
        Ok(slot)
    }

    /// Forgets `key`'s pin if it is still `pin`.
    fn unpin(&self, key: &str, pin: &Arc<Pin>) {
        let mut tabs = self.tabs();
        if tabs.pins.get(key).is_some_and(|p| Arc::ptr_eq(p, pin)) {
            tabs.pins.remove(key);
        }
    }

    /// Parks `conn` under `key`, where `pin` has been registered since the run began. If it
    /// no longer is, the tab was released meanwhile (closed, or moved to another connection):
    /// the session goes back through the reset instead, which rolls its transaction back.
    fn park(
        &self,
        key: &str,
        pin: &Arc<Pin>,
        mut slot: OwnedMutexGuard<Option<PooledConn>>,
        conn: PooledConn,
        state: TxState,
    ) -> TabTx {
        let tabs = self.tabs();
        if !tabs.pins.get(key).is_some_and(|p| Arc::ptr_eq(p, pin)) {
            drop(tabs);
            conn.release();
            return TabTx::default();
        }
        let status = {
            let mut st = pin.status.lock().unwrap_or_else(|e| e.into_inner());
            st.state = state;
            st.since_ms.get_or_insert_with(now_ms);
            st.busy = false;
            *st
        };
        *slot = Some(conn);
        pin.provisional.store(false, Ordering::SeqCst);
        status
    }

    /// [`run`](Self::run) for a SQL tab: uses the tab's kept session when it has one, and keeps
    /// the session afterwards while a transaction is open on it. Sends a `Transaction` event
    /// before returning whenever the tab's transaction state is known.
    pub(super) async fn run_tab(
        &self,
        statements: &[String],
        opts: &ExecOptions,
        cancel: &CancellationToken,
        tx: &mpsc::Sender<QueryEvent>,
        tab: &PgTab,
    ) -> End {
        if tab.alongside {
            let _slot = match self.tab_slot() {
                Ok(s) => s,
                Err(e) => return failed(None, e),
            };
            return self.run(statements, opts, cancel, tx).await;
        }
        let (was_lost, existing, ended) = {
            let mut tabs = self.tabs();
            let existing = tabs.pins.get(&tab.key).cloned();
            // One main run per tab at a time, decided here and not only in the UI: two first
            // runs would each end with a session to keep under the one key.
            if existing
                .as_ref()
                .is_some_and(|p| p.provisional.load(Ordering::SeqCst))
            {
                return failed(None, CoreError::Invalid(RUNNING.into()));
            }
            let ended = tabs.ended.remove(&tab.key);
            (tabs.lost.remove(&tab.key), existing, ended)
        };
        // Lost while the tab was idle, or the session is simply not here any more (the whole
        // connection was closed or dialed again since): say so instead of starting afresh.
        if let (None, None, true, Some(ended)) = (was_lost, &existing, tab.expect_open, ended) {
            // Not lost: it ended while a cancel was settling, and the tab has not heard yet
            // (it still expects it open). It is told how, and nothing runs on a new session
            // as if it were the old transaction.
            tell(
                tx,
                TabTx {
                    ended: Some(ended),
                    ..TabTx::default()
                },
            )
            .await;
            return failed(None, CoreError::Invalid(ended_words(ended).into()));
        }
        if was_lost.is_some() || (existing.is_none() && tab.expect_open) {
            let (status, words) = lost_tx(was_lost.unwrap_or(false));
            tell(tx, status).await;
            return failed(None, CoreError::NotConnected(words.into()));
        }
        if statements.is_empty() {
            return End::Finished;
        }
        let no_transactions = self.shared.no_transactions();
        if opts.read_only || no_transactions {
            // Read-only runs keep their own enforced transaction, and a shunt-mode proxy has
            // none at all: neither ever pins, so both run exactly as they do without a tab.
            if existing.is_some() {
                return failed(None, CoreError::Invalid(NO_READ_ONLY_INSIDE.into()));
            }
            if tab.manual && !opts.read_only {
                return failed(None, CoreError::Invalid(MANUAL_UNAVAILABLE.into()));
            }
            let _slot = match self.tab_slot() {
                Ok(s) => s,
                Err(e) => return failed(None, e),
            };
            let end = self.run(statements, opts, cancel, tx).await;
            tell(tx, TabTx::default()).await;
            return end;
        }
        let _guard = self.activity();
        match existing {
            // Its session is already counted as kept.
            Some(pin) => {
                self.run_pinned(pin, statements, opts, cancel, tx, tab)
                    .await
            }
            None => {
                let _slot = match self.tab_slot() {
                    Ok(s) => s,
                    Err(e) => return failed(None, e),
                };
                // Registered before anything runs (see `Pin::provisional`).
                let pin = Arc::new(Pin {
                    conn: Arc::new(tokio::sync::Mutex::new(None)),
                    status: Mutex::new(TabTx::default()),
                    provisional: AtomicBool::new(true),
                });
                let slot = Arc::clone(&pin.conn)
                    .try_lock_owned()
                    .expect("a new lock is free");
                {
                    let mut tabs = self.tabs();
                    if tabs.pins.contains_key(&tab.key) {
                        return failed(None, CoreError::Invalid(RUNNING.into()));
                    }
                    tabs.pins.insert(tab.key.clone(), Arc::clone(&pin));
                }
                // Whatever the run did not keep is forgotten before its last event goes out,
                // so that the tab can run again at once.
                let _first = FirstRun {
                    handle: self,
                    key: &tab.key,
                    pin: Arc::clone(&pin),
                };
                self.run_fresh(pin, slot, statements, opts, cancel, tx, tab)
                    .await
            }
        }
    }

    /// A run on the session the tab already keeps. Never retried on another session: whatever
    /// happens to this one happens to the transaction.
    async fn run_pinned(
        &self,
        pin: Arc<Pin>,
        statements: &[String],
        opts: &ExecOptions,
        cancel: &CancellationToken,
        tx: &mpsc::Sender<QueryEvent>,
        tab: &PgTab,
    ) -> End {
        let Ok(mut slot) = Arc::clone(&pin.conn).try_lock_owned() else {
            return failed(None, CoreError::Invalid(BUSY.into()));
        };
        let conn = match slot.take() {
            Some(c) if c.client().is_some_and(|c| !c.is_closed()) => c,
            other => {
                if let Some(c) = other {
                    c.discard();
                }
                self.shared.mark_lost();
                self.unpin(&tab.key, &pin);
                tell(tx, LOST_TX).await;
                return failed(None, CoreError::NotConnected(LOST.into()));
            }
        };
        let aborted = pin.status().state == TxState::Aborted;
        if aborted && !statements.first().is_some_and(|s| is_tx_control(s)) {
            *slot = Some(conn);
            tell(tx, pin.status()).await;
            return failed(None, CoreError::Invalid(ABORTED.into()));
        }
        let progress = AtomicUsize::new(NO_STATEMENT);
        let txstate = AtomicU8::new(TX_OPEN);
        let outcome = self
            .script(
                &conn, statements, opts, cancel, tx, false, aborted, tab.manual, &progress,
                &txstate,
            )
            .await;
        let current = Some(progress.load(Ordering::SeqCst)).filter(|&i| i != NO_STATEMENT);
        match outcome {
            // Cancelled after the script itself had ended the transaction (`COMMIT; <long
            // query>`): there is nothing left to protect, so the session is closed like any
            // cancelled one. What the tab is told is how the transaction ended, which was not
            // by the cancel.
            None if txstate.load(Ordering::SeqCst) == TX_CLEAN => {
                let ended = ended_by(&statements[..current.unwrap_or(0)]).unwrap_or(TxEnd::Unknown);
                drop(conn);
                {
                    let mut tabs = self.tabs();
                    if tabs
                        .pins
                        .get(&tab.key)
                        .is_some_and(|p| Arc::ptr_eq(p, &pin))
                    {
                        tabs.pins.remove(&tab.key);
                        tabs.ended.insert(tab.key.clone(), ended);
                    }
                }
                tell(
                    tx,
                    TabTx {
                        ended: Some(ended),
                        ..TabTx::default()
                    },
                )
                .await;
                failed(current, CoreError::Cancelled)
            }
            None => {
                self.cancel_kept(&tab.key, pin, slot, conn, statements, current, tx)
                    .await
            }
            // The session did not answer the setup round trip (a socket the network dropped
            // without closing). For a pooled session that means "take another"; this one held
            // the transaction, so there is no other: it is gone, and the tab is told.
            Some(Outcome::Stale(_)) => {
                conn.discard();
                self.shared.mark_lost();
                self.unpin(&tab.key, &pin);
                tell(tx, LOST_TX).await;
                failed(None, CoreError::NotConnected(LOST.into()))
            }
            Some(Outcome::Gone) => {
                // The tab went away mid-statement: closing the session ends its transaction.
                drop(conn);
                self.unpin(&tab.key, &pin);
                End::Gone
            }
            Some(o) => {
                self.settle(&tab.key, pin, slot, conn, o, true, &txstate, statements, tx)
                    .await
            }
        }
    }

    /// A run for a tab that keeps no session yet: a pooled session, kept afterwards only if a
    /// transaction is open on it. A session found dead before anything of the user's was sent
    /// is replaced once, as in [`run`](Self::run).
    #[allow(clippy::too_many_arguments)]
    async fn run_fresh(
        &self,
        pin: Arc<Pin>,
        slot: OwnedMutexGuard<Option<PooledConn>>,
        statements: &[String],
        opts: &ExecOptions,
        cancel: &CancellationToken,
        tx: &mpsc::Sender<QueryEvent>,
        tab: &PgTab,
    ) -> End {
        let mut retried = false;
        loop {
            let obj = tokio::select! {
                biased;
                _ = cancel.cancelled() => return failed(None, CoreError::Cancelled),
                r = self.checkout() => match r {
                    Ok(o) => o,
                    Err(e) => return End::Unsent(e),
                },
            };
            if self.shared.reopened.swap(false, Ordering::SeqCst) {
                let _ = tx
                    .send(QueryEvent::Notice {
                        message: REOPENED_NOTICE.into(),
                    })
                    .await;
            }
            let conn = PooledConn::new(obj, Arc::clone(&self.shared));
            let progress = AtomicUsize::new(NO_STATEMENT);
            let txstate = AtomicU8::new(TX_CLEAN);
            let outcome = self
                .script(
                    &conn, statements, opts, cancel, tx, tab.manual, false, tab.manual, &progress,
                    &txstate,
                )
                .await;
            let current = Some(progress.load(Ordering::SeqCst)).filter(|&i| i != NO_STATEMENT);
            // Auto-commit and nothing in the script touched a transaction: nothing to keep.
            let plain = !tab.manual && txstate.load(Ordering::SeqCst) == TX_CLEAN;
            return match outcome {
                Some(Outcome::Stale(error)) => {
                    conn.discard();
                    self.shared.mark_lost();
                    if !retried {
                        retried = true;
                        tracing::info!(error = %error, "pooled Postgres connection was dead; retrying on a fresh one");
                        continue;
                    }
                    End::Unsent(error)
                }
                None if plain => {
                    // As in `run`: hand control back, cancel and close in the background.
                    drop(conn);
                    failed(current, CoreError::Cancelled)
                }
                None => {
                    self.cancel_kept(&tab.key, pin, slot, conn, statements, current, tx)
                        .await
                }
                Some(Outcome::Gone) => {
                    drop(conn);
                    End::Gone
                }
                Some(o) => {
                    self.settle(
                        &tab.key, pin, slot, conn, o, !plain, &txstate, statements, tx,
                    )
                    .await
                }
            };
        }
    }

    /// Runs the statements on `conn`; `None` when `cancel` fired first.
    #[allow(clippy::too_many_arguments)]
    async fn script(
        &self,
        conn: &PooledConn,
        statements: &[String],
        opts: &ExecOptions,
        cancel: &CancellationToken,
        tx: &mpsc::Sender<QueryEvent>,
        begin: bool,
        skip_setup: bool,
        manual: bool,
        progress: &AtomicUsize,
        txstate: &AtomicU8,
    ) -> Option<Outcome> {
        let ctx = ScriptCtx {
            opts,
            timeout_ms: opts
                .timeout_ms
                .or(self.shared.params.options.statement_timeout_ms),
            tx,
            progress,
            txstate,
            lexical_tx_control: true,
            no_transactions: false,
            begin,
            keep_tx: true,
            skip_setup,
            manual,
        };
        let client = conn.client()?;
        tokio::select! {
            biased;
            _ = cancel.cancelled() => None,
            _ = tx.closed() => Some(Outcome::Gone),
            o = run_script(client, statements, &ctx) => Some(o),
        }
    }

    /// The run is over: look at what the session holds and keep it or let it go.
    #[allow(clippy::too_many_arguments)]
    async fn settle(
        &self,
        key: &str,
        pin: Arc<Pin>,
        slot: OwnedMutexGuard<Option<PooledConn>>,
        conn: PooledConn,
        outcome: Outcome,
        had_tx: bool,
        txstate: &AtomicU8,
        statements: &[String],
        tx: &mpsc::Sender<QueryEvent>,
    ) -> End {
        let end = match outcome {
            Outcome::Done => End::Finished,
            Outcome::Failed {
                statement_index,
                error,
            } => failed(statement_index, error),
            // Read-only and shunt-mode outcomes; such runs never come this way. Fail closed.
            _ => {
                drop(conn);
                self.unpin(key, &pin);
                tell(tx, TabTx::default()).await;
                return failed(
                    None,
                    CoreError::Other(
                        "the session ended in an unexpected state and was closed".into(),
                    ),
                );
            }
        };
        let alive = conn.client().is_some_and(|c| !c.is_closed());
        if !had_tx && alive {
            // Plain auto-commit: back to the pool through the usual reset.
            conn.release();
            self.unpin(key, &pin);
            tell(tx, TabTx::default()).await;
            return end;
        }
        let state = match conn.client() {
            Some(c) if alive => probe(c).await,
            _ => Probe::Lost,
        };
        match state {
            Probe::Idle => {
                conn.release();
                self.unpin(key, &pin);
                tell(tx, TabTx::default()).await;
                end
            }
            Probe::Open | Probe::Aborted => {
                let state = if matches!(state, Probe::Open) {
                    TxState::Open
                } else {
                    TxState::Aborted
                };
                let status = self.park(key, &pin, slot, conn, state);
                tell(tx, status).await;
                end
            }
            Probe::Lost => {
                conn.discard();
                self.shared.mark_lost();
                self.unpin(key, &pin);
                let lost = LOST_TX;
                match end {
                    End::Failed {
                        statement_index, ..
                    } if txstate.load(Ordering::SeqCst) == TX_OPEN => {
                        // The statement that was running when the session died decides what
                        // can be said: a COMMIT may have gone through, anything else did not.
                        let committing = statement_index
                            .and_then(|i| statements.get(i))
                            .is_some_and(|s| commits(s));
                        let (status, words) = lost_tx(committing);
                        tell(tx, status).await;
                        failed(statement_index, CoreError::NotConnected(words.into()))
                    }
                    End::Finished if txstate.load(Ordering::SeqCst) == TX_OPEN => {
                        // Every statement ran, then the session died with the transaction open.
                        tell(tx, lost).await;
                        failed(None, CoreError::NotConnected(LOST.into()))
                    }
                    // No transaction was open any more (the script ended it): the plain error.
                    other => {
                        tell(tx, TabTx::default()).await;
                        other
                    }
                }
            }
        }
    }

    /// Cancel on a session that holds (or may hold) a transaction. Control goes back to the
    /// user at once; the session is not closed, because that would throw the transaction away.
    /// In the background the server is asked to stop the statement and the session is looked
    /// at again: kept if a transaction is still there (usually aborted by the cancel), released
    /// if not, and reported lost if the server cannot be reached.
    ///
    /// What the tab is told never claims more than is known. A `COMMIT` that completed
    /// earlier in the run is reported as such; one that was in flight when the cancel came
    /// may or may not have gone through, and that is what is said.
    #[allow(clippy::too_many_arguments)]
    async fn cancel_kept(
        &self,
        key: &str,
        pin: Arc<Pin>,
        slot: OwnedMutexGuard<Option<PooledConn>>,
        conn: PooledConn,
        statements: &[String],
        current: Option<usize>,
        tx: &mpsc::Sender<QueryEvent>,
    ) -> End {
        // The transaction the run started in was ended by a statement that completed.
        let before = ended_by(&statements[..current.unwrap_or(0)]);
        let in_flight = current.and_then(|i| statements.get(i));
        let committing = in_flight.is_some_and(|s| commits(s));
        // If the server turns out to hold no transaction once the cancel has settled.
        let if_idle = match in_flight.map(|s| tx_effect(s)) {
            _ if committing => TxEnd::CommitUnknown,
            Some(Some(TX_CLEAN)) => before.unwrap_or(TxEnd::RolledBack),
            _ => before.unwrap_or(TxEnd::Unknown),
        };
        let registered = {
            let tabs = self.tabs();
            tabs.pins.get(key).is_some_and(|p| Arc::ptr_eq(p, &pin))
        };
        if !registered {
            // The tab was released while the run was going: nobody is left to keep the
            // session for. Closing it (after the cancel) ends its transaction.
            drop(conn);
            return failed(current, CoreError::Cancelled);
        }
        let status = {
            let mut st = pin.status.lock().unwrap_or_else(|e| e.into_inner());
            if st.state == TxState::None {
                st.state = TxState::Open;
            }
            st.since_ms.get_or_insert_with(now_ms);
            st.busy = true;
            TabTx {
                ended: before,
                ..*st
            }
        };
        // From here on it is a session kept for a transaction, not a run.
        pin.provisional.store(false, Ordering::SeqCst);
        tell(tx, status).await;
        let Some(this) = self.me.upgrade() else {
            drop(conn);
            return failed(current, CoreError::Cancelled);
        };
        let key = key.to_string();
        tokio::spawn(async move {
            let _guard = this.activity();
            this.shared.cancel_backend(conn.token.clone()).await;
            let state = match conn.client() {
                Some(c) => probe(c).await,
                None => Probe::Lost,
            };
            match state {
                Probe::Idle => {
                    conn.release();
                    let mut tabs = this.tabs();
                    if tabs.pins.get(&key).is_some_and(|p| Arc::ptr_eq(p, &pin)) {
                        tabs.pins.remove(&key);
                        tabs.ended.insert(key, if_idle);
                    }
                }
                // `park` lets the session go if the tab was released meanwhile.
                Probe::Open => {
                    this.park(&key, &pin, slot, conn, TxState::Open);
                }
                Probe::Aborted => {
                    this.park(&key, &pin, slot, conn, TxState::Aborted);
                }
                Probe::Lost => {
                    conn.discard();
                    this.shared.mark_lost();
                    let mut tabs = this.tabs();
                    if tabs.pins.get(&key).is_some_and(|p| Arc::ptr_eq(p, &pin)) {
                        tabs.pins.remove(&key);
                        tabs.lost.insert(key, committing);
                    }
                }
            }
        });
        failed(current, CoreError::Cancelled)
    }

    /// What `key`'s tab holds on this connection right now. Costs no round trip.
    pub fn tab_status(&self, key: &str) -> TabTx {
        let lost = LOST_TX;
        let mut tabs = self.tabs();
        if let Some(&commit_unknown) = tabs.lost.get(key) {
            return lost_tx(commit_unknown).0;
        }
        let Some(pin) = tabs.pins.get(key).cloned() else {
            return TabTx {
                ended: tabs.ended.get(key).copied(),
                ..TabTx::default()
            };
        };
        // The tab's first run is going: nothing is kept yet, and an empty slot is not a loss.
        if pin.provisional.load(Ordering::SeqCst) {
            return TabTx {
                busy: true,
                ..TabTx::default()
            };
        }
        match pin.conn.try_lock() {
            Ok(mut slot) => {
                if slot
                    .as_ref()
                    .is_some_and(|c| c.client().is_some_and(|c| !c.is_closed()))
                {
                    return pin.status();
                }
                // The session died while the tab was idle in its transaction.
                if let Some(c) = slot.take() {
                    c.discard();
                }
                tabs.pins.remove(key);
                tabs.lost.insert(key.to_string(), false);
                drop(tabs);
                self.shared.mark_lost();
                lost
            }
            Err(_) => TabTx {
                busy: true,
                ..pin.status()
            },
        }
    }

    /// Ends the tab's open transaction with `COMMIT` or `ROLLBACK` and releases its session.
    pub async fn tab_end(&self, key: &str, commit: bool) -> Result<TabTx> {
        let pin = {
            let mut tabs = self.tabs();
            if let Some(commit_unknown) = tabs.lost.remove(key) {
                return Err(CoreError::NotConnected(lost_tx(commit_unknown).1.into()));
            }
            let pin = tabs.pins.get(key).cloned();
            // It ended while a cancel was settling; the note stays for the status check.
            if let (None, Some(&ended)) = (&pin, tabs.ended.get(key)) {
                return Err(CoreError::Invalid(ended_words(ended).into()));
            }
            pin
        };
        let Some(pin) = pin else {
            return Err(CoreError::Invalid(
                "This tab has no open transaction.".into(),
            ));
        };
        if pin.provisional.load(Ordering::SeqCst) {
            return Err(CoreError::Invalid(RUNNING.into()));
        }
        let Ok(mut slot) = Arc::clone(&pin.conn).try_lock_owned() else {
            return Err(CoreError::Invalid(BUSY.into()));
        };
        let conn = match slot.take() {
            Some(c) if c.client().is_some_and(|c| !c.is_closed()) => c,
            other => {
                if let Some(c) = other {
                    c.discard();
                }
                self.shared.mark_lost();
                self.unpin(key, &pin);
                return Err(CoreError::NotConnected(LOST.into()));
            }
        };
        if commit && pin.status().state == TxState::Aborted {
            *slot = Some(conn);
            return Err(CoreError::Invalid(
                "A statement in this transaction failed, so it cannot be committed. Roll it back."
                    .into(),
            ));
        }
        let _guard = self.activity();
        let Some(client) = conn.client() else {
            return Err(CoreError::NotConnected(LOST.into()));
        };
        // Before anything is sent: is the session still there? A COMMIT down a socket the
        // network has silently dropped would wait for an answer that never comes, and could
        // only end in "it may or may not have been committed". Asked first, the answer is
        // definite: nothing was sent, so nothing was committed.
        let before = probe(client).await;
        if matches!(before, Probe::Lost) {
            conn.discard();
            self.shared.mark_lost();
            self.unpin(key, &pin);
            return Err(CoreError::NotConnected(LOST.into()));
        }
        let Some(client) = conn.client() else {
            return Err(CoreError::NotConnected(LOST.into()));
        };
        let sent = if commit {
            // Unbounded: a commit may legitimately wait (synchronous replication, deferred
            // constraints); a session that dies meanwhile is found by the keepalives.
            client.batch_execute("COMMIT").await
        } else {
            match tokio::time::timeout(ROLLBACK_TIMEOUT, client.batch_execute("ROLLBACK")).await {
                Ok(r) => r,
                Err(_) => {
                    // No answer: closing the session rolls the transaction back just the same.
                    conn.discard();
                    self.shared.mark_lost();
                    self.unpin(key, &pin);
                    return Ok(TabTx::default());
                }
            }
        };
        let Some(client) = conn.client() else {
            return Err(CoreError::NotConnected(LOST.into()));
        };
        match probe(client).await {
            Probe::Idle => {
                conn.release();
                self.unpin(key, &pin);
                match sent {
                    Ok(()) => Ok(TabTx::default()),
                    // For example a deferred constraint that failed at commit time.
                    Err(e) => Err(CoreError::Database(format!(
                        "{}\nThe transaction was rolled back; nothing in it was committed.",
                        map_pg_error(&e)
                    ))),
                }
            }
            state @ (Probe::Open | Probe::Aborted) => {
                let state = if matches!(state, Probe::Open) {
                    TxState::Open
                } else {
                    TxState::Aborted
                };
                self.park(key, &pin, slot, conn, state);
                Err(sent.err().map_or_else(
                    || CoreError::Other("the transaction is still open".into()),
                    |e| map_pg_error(&e),
                ))
            }
            Probe::Lost => {
                conn.discard();
                self.shared.mark_lost();
                self.unpin(key, &pin);
                match (commit, sent) {
                    // The server confirmed before the session went; or the transaction was to
                    // be rolled back anyway, which losing the session did.
                    (_, Ok(())) | (false, Err(_)) => Ok(TabTx::default()),
                    (true, Err(e)) if is_connection_lost(&e) => {
                        // Remembered for the tab's status check and its next run, so that
                        // neither falls back on "nothing was committed".
                        self.tabs().lost.insert(key.to_string(), true);
                        Err(CoreError::NotConnected(COMMIT_UNKNOWN.into()))
                    }
                    (true, Err(e)) => Err(map_pg_error(&e)),
                }
            }
        }
    }

    /// Releases what is held for tabs that no longer exist: every key not in `live`. The
    /// webview calls this with the tabs it has when it starts, because a tab's own release
    /// can go missing (the webview was reloaded or crashed while the tab was open, and the
    /// tab was not restored). Returns how many keys were let go.
    pub fn tab_sweep(&self, live: &std::collections::HashSet<String>) -> usize {
        let gone: Vec<String> = {
            let tabs = self.tabs();
            tabs.pins
                .keys()
                .chain(tabs.lost.keys())
                .chain(tabs.ended.keys())
                .filter(|k| !live.contains(*k))
                .cloned()
                .collect::<std::collections::HashSet<_>>()
                .into_iter()
                .collect()
        };
        for key in &gone {
            self.tab_release(key);
        }
        gone.len()
    }

    /// The tab is closing, switching connection, or acknowledging a lost transaction: whatever
    /// it kept is let go. An open transaction is rolled back by the session reset.
    pub fn tab_release(&self, key: &str) {
        let pin = {
            let mut tabs = self.tabs();
            tabs.lost.remove(key);
            tabs.ended.remove(key);
            tabs.pins.remove(key)
        };
        let Some(pin) = pin else { return };
        // Busy (a statement is running, the tab's first included, or a cancel is settling):
        // whoever has the session out finds the pin gone when it is done, and lets the
        // session go through the reset or closes it instead of keeping it.
        if let Ok(mut slot) = pin.conn.try_lock()
            && let Some(conn) = slot.take()
        {
            conn.release();
        }
    }
}
