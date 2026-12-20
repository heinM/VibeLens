//! Connection establishment: `tokio_postgres::Config` construction, TLS, and the `deadpool`
//! manager whose `create()` asks the [`CredentialFn`] for fresh credentials every time.

use std::future::Future;
use std::net::IpAddr;
use std::ops::Deref;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use deadpool::managed::{self, Metrics, RecycleError, RecycleResult};
use secrecy::ExposeSecret;
use tokio_postgres::config::SslMode;
use tokio_postgres::{Client, Config, NoTls, SimpleQueryMessage};
use tokio_postgres_rustls::MakeRustlsConnect;

use super::PgConnectParams;
use super::error::{error_chain, is_pgproxy_block, map_pg_error};
use crate::error::{CoreError, Result};
use crate::model::ResolvedCredentials;
use crate::ports::CredentialFn;

/// Connections that were reset when they were returned but then sat idle this long are pinged
/// (`SELECT 1`) when checked out again. Short, because a laptop sleep or a VPN change kills
/// sessions without closing them, and a query sent down such a socket gets no answer.
const RECYCLE_PING_AFTER: Duration = Duration::from_secs(10);
/// How long a session gets to answer a liveness check (the ping here, the per-run setup round
/// trip in `exec`). A session that stays silent this long is treated as dead.
pub(super) const LIVENESS_TIMEOUT: Duration = Duration::from_secs(5);
/// Upper bound for one session reset round trip.
const RESET_TIMEOUT: Duration = Duration::from_secs(5);
/// How often to retry while the server answers "starting up" (Aurora/Neon resuming).
const STARTUP_RETRIES: u32 = 8;

/// State shared between the handle and the pool manager.
pub(super) struct Shared {
    pub params: PgConnectParams,
    pub creds: CredentialFn,
    /// `None` when `TlsMode::Disable`.
    pub tls: Option<rustls::ClientConfig>,
    /// Database actually used (profile value, or the credentials' fallback); set on first connect.
    pub database: OnceLock<String>,
    pub server_version: OnceLock<String>,
    /// Cleared once the server rejected the session reset as unsupported (some
    /// Postgres-compatible services); resets then only roll back.
    pub full_reset: AtomicBool,
    /// Cleared once a capitec/pg-proxy refused `SET SESSION AUTHORIZATION DEFAULT` (1.6.0 and
    /// later in JWT mode with per-user roles, where the session runs as the role the proxy
    /// assigned); resets then leave the session role alone and instead check that
    /// `current_user` is still the one the connection opened with (see [`PgConn::role`]).
    pub reset_authorization: AtomicBool,
    /// When a session of this pool was last found dead. Sessions that have not answered since
    /// then died with it more often than not (sleep, network change), so [`PgManager::recycle`]
    /// drops them without spending a liveness timeout on each.
    pub suspect_before: Mutex<Option<Instant>>,
    /// A dead session was replaced since the last run looked; the run tells the user.
    pub reopened: AtomicBool,
    /// The first session was opened, so later failures to open one mean the route is gone.
    pub connected_once: AtomicBool,
    /// A new session could not be opened after the pool had been working: the tunnel or the
    /// route is gone. The connection manager then dials the whole connection again.
    pub broken: AtomicBool,
}

impl Shared {
    /// A session was found dead: everything that has not answered since is suspect.
    pub(super) fn mark_lost(&self) {
        *self
            .suspect_before
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
        self.reopened.store(true, Ordering::SeqCst);
    }

    fn is_suspect(&self, verified: Instant) -> bool {
        self.suspect_before
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some_and(|t| verified < t)
    }

    /// The endpoint is a capitec/pg-proxy in shunt mode: `BEGIN`, `COMMIT` and `ROLLBACK` are
    /// refused, so read-only runs and session resets must work without them.
    pub(super) fn no_transactions(&self) -> bool {
        self.params
            .options
            .pgproxy
            .as_ref()
            .is_some_and(|p| p.forbids_transactions())
    }

    /// The endpoint is a capitec/pg-proxy, in any mode.
    fn behind_pgproxy(&self) -> bool {
        self.params.options.pgproxy.is_some()
    }
}

pub(super) type Pool = managed::Pool<PgManager>;
pub(super) type Object = managed::Object<PgManager>;

/// A pooled connection plus what the pool needs to know about its session.
pub(super) struct PgConn {
    pub client: Client,
    /// The session was reset when the connection was last returned (see
    /// [`Shared::reset_session`]), so checking it out needs no further round trip. Cleared on
    /// every checkout; a connection that comes back without the flag (dropped future, error
    /// path, introspection query) is reset by [`PgManager::recycle`] instead.
    pub reset_done: bool,
    /// `current_user` right after the connection was opened, recorded behind a pg-proxy only.
    /// A reset that cannot send `SET SESSION AUTHORIZATION DEFAULT` cannot undo a `SET ROLE`
    /// either, so it compares against this and the connection is discarded on any difference.
    /// `None` (the proxy would not say) makes such a reset discard the connection.
    pub role: Option<String>,
    /// When the server last answered on this session (see [`Shared::suspect_before`]).
    pub verified: Instant,
}

impl Deref for PgConn {
    type Target = Client;
    fn deref(&self) -> &Client {
        &self.client
    }
}

pub(super) struct PgManager {
    pub shared: Arc<Shared>,
}

impl PgManager {
    pub(super) fn new(shared: Arc<Shared>) -> Self {
        Self { shared }
    }
}

/// The part of [`RESET_SESSION`] a capitec/pg-proxy may refuse (see
/// [`Shared::reset_authorization`]).
macro_rules! reset_auth {
    () => {
        "SET SESSION AUTHORIZATION DEFAULT; "
    };
}

/// Everything [`RESET_SESSION`] does after `ROLLBACK` and `SET SESSION AUTHORIZATION DEFAULT`.
macro_rules! reset_body {
    () => {
        "RESET ALL; CLOSE ALL; UNLISTEN *; \
         SELECT pg_catalog.pg_advisory_unlock_all(); \
         DISCARD PLANS; DISCARD TEMP; DISCARD SEQUENCES"
    };
}

/// `DISCARD ALL` minus `DEALLOCATE ALL`, behind a `ROLLBACK` (so it also ends an open or aborted
/// transaction). `DEALLOCATE ALL` would also drop the statements `tokio-postgres` keeps per client
/// for custom-type look-ups, and the driver offers no way to forget them; the next query touching
/// an enum or composite would fail with "prepared statement does not exist". Statements the
/// *user* prepared are removed separately by [`DROP_USER_PREPARED`].
///
/// Through capitec/pg-proxy 1.6+ in JWT mode the string passes its session policy, which refuses
/// `SET SESSION AUTHORIZATION` when sessions run as per-user roles (see
/// [`Shared::reset_authorization`]).
const RESET_SESSION: &str = concat!("ROLLBACK; ", reset_auth!(), reset_body!());

/// [`RESET_SESSION`] for a pg-proxy in shunt mode, which refuses every transaction-control
/// statement (`ROLLBACK` included). No transaction can be open there, so nothing is lost.
const RESET_SESSION_NO_TX: &str = concat!(reset_auth!(), reset_body!());

/// Ends every reset that leaves out `SET SESSION AUTHORIZATION DEFAULT`: nothing else in the
/// reset undoes `SET ROLE` or `set_config('role', …)`, so the caller compares the answer with
/// [`PgConn::role`]. `RESET ROLE` is not sent instead, because a proxy that assigns per-user
/// roles with `SET ROLE` would then drop the session to its own service account.
macro_rules! check_role {
    () => {
        "; SELECT current_user"
    };
}

/// [`RESET_SESSION`] without `SET SESSION AUTHORIZATION DEFAULT`, for a pg-proxy that refuses it.
const RESET_SESSION_KEEP_ROLE: &str = concat!("ROLLBACK; ", reset_body!(), check_role!());

/// [`RESET_SESSION_NO_TX`] without `SET SESSION AUTHORIZATION DEFAULT`.
const RESET_SESSION_NO_TX_KEEP_ROLE: &str = concat!(reset_body!(), check_role!());

/// Deallocates every prepared statement whose name is not one of the driver's own (`s<digits>`).
///
/// Not sent to a capitec/pg-proxy: 1.6.0 and later refuse every `DO` block in JWT mode, and
/// without JWT the block would cost an LLM analysis on every reset. A statement the user
/// `PREPARE`d there stays until the pooled session closes.
const DROP_USER_PREPARED: &str = "DO $vg$ DECLARE r record; BEGIN \
    FOR r IN SELECT name FROM pg_catalog.pg_prepared_statements WHERE name !~ '^s[0-9]+$' LOOP \
    EXECUTE format('DEALLOCATE %I', r.name); END LOOP; END $vg$";

/// Why [`Shared::try_reset_session`] failed.
enum ResetError {
    /// A capitec/pg-proxy refused the string; it was not forwarded, so nothing in it ran.
    Refused(tokio_postgres::Error),
    Other(String),
}

impl ResetError {
    fn into_message(self) -> String {
        match self {
            ResetError::Refused(e) => format!("connection reset refused: {}", error_chain(&e)),
            ResetError::Other(m) => m,
        }
    }
}

/// The proxy's refusal names the session-authorization statement. Only that refusal switches
/// resets to keep-role mode; any other refusal fails the reset, so the connection is discarded.
fn refuses_session_authorization(message: &str) -> bool {
    let words: Vec<String> = message
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(str::to_ascii_uppercase)
        .collect();
    words
        .windows(2)
        .any(|w| w[0] == "SESSION" && w[1] == "AUTHORIZATION")
}

/// Whether a reset that kept the role may return the connection to the pool: the role it
/// reports must be the one recorded when the connection opened. Fails closed when either is
/// unknown (for example the proxy refused `SELECT current_user`).
fn role_unchanged(opened: Option<&str>, now: Option<&str>) -> std::result::Result<(), String> {
    match (opened, now) {
        (Some(a), Some(b)) if a == b => Ok(()),
        (Some(_), Some(_)) => Err("the session role changed and could not be reset".into()),
        _ => Err("the session role could not be checked after the reset".into()),
    }
}

/// The first column of the last row in a simple-query reply.
fn last_text(msgs: &[SimpleQueryMessage]) -> Option<String> {
    msgs.iter().rev().find_map(|m| match m {
        SimpleQueryMessage::Row(r) => r.get(0).map(str::to_string),
        _ => None,
    })
}

/// `current_user` of a new connection; `None` if the query failed (a proxy may refuse it).
async fn current_user(client: &Client) -> Option<String> {
    match tokio::time::timeout(RESET_TIMEOUT, client.simple_query("SELECT current_user")).await {
        Ok(Ok(msgs)) => last_text(&msgs),
        Ok(Err(e)) => {
            tracing::debug!(error = %error_chain(&e), "could not read current_user");
            None
        }
        Err(_) => None,
    }
}

/// The reset was rejected because the server does not implement part of it (SQLSTATE class 0A or
/// 42, e.g. a Postgres-compatible service without `UNLISTEN` or `pg_advisory_unlock_all`).
fn reset_unsupported(e: &tokio_postgres::Error) -> bool {
    e.code()
        .is_some_and(|c| c.code().starts_with("0A") || c.code().starts_with("42"))
}

impl managed::Manager for PgManager {
    type Type = PgConn;
    type Error = CoreError;

    fn create(&self) -> impl Future<Output = Result<PgConn>> + Send {
        let shared = Arc::clone(&self.shared);
        async move {
            let client = shared.connect_new().await?;
            shared.connected_once.store(true, Ordering::SeqCst);
            let role = if shared.behind_pgproxy() {
                current_user(&client).await
            } else {
                None
            };
            Ok(PgConn {
                client,
                reset_done: false,
                role,
                verified: Instant::now(),
            })
        }
    }

    /// Runs every time a pooled connection is handed out again, and so is the last line of
    /// defence against state a previous user left behind: an open or aborted transaction (a
    /// dropped agent query, a script that never ended its `BEGIN`), `SET` values, advisory locks,
    /// temp tables, cursors, `LISTEN`s and prepared statements.
    ///
    /// Normally the query engine has already reset the session in the background right after the
    /// run ended, and this is free (a liveness ping for connections idle a while). Anything that
    /// bypassed that gets the reset here, in one pipelined round trip.
    fn recycle(
        &self,
        conn: &mut PgConn,
        metrics: &Metrics,
    ) -> impl Future<Output = RecycleResult<CoreError>> + Send {
        let shared = &self.shared;
        let needs_reset = !conn.reset_done;
        conn.reset_done = false;
        let stale = metrics.last_used() > RECYCLE_PING_AFTER;
        async move {
            if conn.client.is_closed() {
                shared.reopened.store(true, Ordering::SeqCst);
                return Err(RecycleError::Message("connection closed".into()));
            }
            if shared.is_suspect(conn.verified) {
                return Err(RecycleError::Message(
                    "connection not heard from since another one was lost".into(),
                ));
            }
            if needs_reset {
                shared
                    .reset_session(conn)
                    .await
                    .map_err(|e| RecycleError::Message(e.into()))?;
                conn.verified = Instant::now();
                Ok(())
            } else if stale {
                let ping =
                    tokio::time::timeout(LIVENESS_TIMEOUT, conn.client.simple_query("SELECT 1"))
                        .await;
                match ping {
                    Ok(Ok(_)) => {
                        conn.verified = Instant::now();
                        Ok(())
                    }
                    Ok(Err(e)) => {
                        shared.mark_lost();
                        Err(RecycleError::Message(
                            format!("ping failed: {}", error_chain(&e)).into(),
                        ))
                    }
                    Err(_) => {
                        shared.mark_lost();
                        Err(RecycleError::Message("ping timed out".into()))
                    }
                }
            } else {
                Ok(())
            }
        }
    }
}

/// A resolved dial target: `host` is what TLS verifies, `addr` (if any) is what is dialed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Target {
    pub host: String,
    pub addr: Option<IpAddr>,
}

/// Effective endpoint after applying the credentials' fallbacks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Endpoint {
    pub host: String,
    pub port: u16,
    pub database: String,
    pub tls_server_name: String,
}

pub(super) fn endpoint(params: &PgConnectParams, creds: &ResolvedCredentials) -> Result<Endpoint> {
    let host = if params.host.trim().is_empty() {
        creds.host_override.clone().unwrap_or_default()
    } else {
        params.host.clone()
    };
    if host.trim().is_empty() {
        return Err(CoreError::Invalid("no database host configured".into()));
    }
    let port = if params.port == 0 {
        creds.port_override.unwrap_or(5432)
    } else {
        params.port
    };
    let database = if params.database.trim().is_empty() {
        creds
            .database_override
            .clone()
            .filter(|d| !d.trim().is_empty())
            .unwrap_or_else(|| "postgres".to_string())
    } else {
        params.database.clone()
    };
    let tls_server_name = if params.tls_server_name.trim().is_empty() {
        host.clone()
    } else {
        params.tls_server_name.clone()
    };
    Ok(Endpoint {
        host,
        port,
        database,
        tls_server_name,
    })
}

/// Decides what to dial. With TLS on and `host != tls_server_name` (tunnels, CNAMEs) we dial the
/// IP(s) but hand `tls_server_name` to the driver so SNI and certificate verification use it.
pub(super) async fn resolve_targets(ep: &Endpoint, tls_enabled: bool) -> Result<Vec<Target>> {
    let same = ep.host.eq_ignore_ascii_case(&ep.tls_server_name);
    if !tls_enabled || same || ep.host.starts_with('/') {
        return Ok(vec![Target {
            host: ep.host.clone(),
            addr: None,
        }]);
    }
    if let Ok(ip) = ep.host.parse::<IpAddr>() {
        return Ok(vec![Target {
            host: ep.tls_server_name.clone(),
            addr: Some(ip),
        }]);
    }
    let mut ips: Vec<IpAddr> = Vec::new();
    let addrs = tokio::net::lookup_host((ep.host.as_str(), ep.port))
        .await
        .map_err(|e| CoreError::Database(format!("cannot resolve {}: {e}", ep.host)))?;
    for a in addrs {
        if !ips.contains(&a.ip()) {
            ips.push(a.ip());
        }
    }
    if ips.is_empty() {
        return Err(CoreError::Database(format!(
            "cannot resolve {}: no addresses",
            ep.host
        )));
    }
    Ok(ips
        .into_iter()
        .map(|ip| Target {
            host: ep.tls_server_name.clone(),
            addr: Some(ip),
        })
        .collect())
}

/// Builds the driver config. The password is exposed here and nowhere else.
pub(super) fn build_config(
    params: &PgConnectParams,
    creds: &ResolvedCredentials,
    ep: &Endpoint,
    targets: &[Target],
    tls_enabled: bool,
) -> Result<Config> {
    let user = creds
        .username
        .as_deref()
        .filter(|u| !u.is_empty())
        .ok_or_else(|| {
            CoreError::Invalid("no database user resolved for this connection".into())
        })?;
    let mut cfg = Config::new();
    cfg.user(user);
    if let Some(pw) = &creds.password {
        cfg.password(pw.expose_secret());
    }
    cfg.dbname(&ep.database);
    cfg.application_name(&params.options.application_name);
    cfg.connect_timeout(Duration::from_secs(
        params.options.connect_timeout_secs.max(1),
    ));
    // TCP keepalives stop NAT gateways, load balancers (AWS NLB: 350 s) and corporate firewalls
    // from silently dropping idle sessions, and detect a dead peer within a minute (30 s idle,
    // then three probes 10 s apart) instead of the OS default of two hours. This is what ends a
    // statement that is waiting for an answer from a server the network no longer reaches.
    cfg.keepalives(true);
    cfg.keepalives_idle(Duration::from_secs(30));
    cfg.keepalives_interval(Duration::from_secs(10));
    cfg.keepalives_retries(3);
    cfg.ssl_mode(if tls_enabled {
        SslMode::Require
    } else {
        SslMode::Disable
    });
    cfg.port(ep.port);
    for t in targets {
        cfg.host(t.host.clone());
        if let Some(ip) = t.addr {
            cfg.hostaddr(ip);
        }
    }
    Ok(cfg)
}

fn spawn_driver<F>(conn: F)
where
    F: Future<Output = std::result::Result<(), tokio_postgres::Error>> + Send + 'static,
{
    tokio::spawn(async move {
        if let Err(e) = conn.await {
            tracing::debug!(error = %error_chain(&e), "postgres connection ended with error");
        }
    });
}

impl Shared {
    /// Opens one new physical connection with freshly resolved credentials.
    pub(super) async fn connect_new(&self) -> Result<Client> {
        let creds = (self.creds)().await?;
        let ep = endpoint(&self.params, &creds)?;
        let _ = self.database.set(ep.database.clone());
        let tls_enabled = self.tls.is_some();
        let targets = resolve_targets(&ep, tls_enabled).await?;
        let cfg = build_config(&self.params, &creds, &ep, &targets, tls_enabled)?;
        let mut attempt = 0;
        loop {
            let res =
                match &self.tls {
                    Some(c) => cfg.connect(MakeRustlsConnect::new(c.clone())).await.map(
                        |(client, conn)| {
                            spawn_driver(conn);
                            client
                        },
                    ),
                    None => cfg.connect(NoTls).await.map(|(client, conn)| {
                        spawn_driver(conn);
                        client
                    }),
                };
            match res {
                Ok(client) => return Ok(client),
                Err(e) => {
                    let starting =
                        e.code() == Some(&tokio_postgres::error::SqlState::CANNOT_CONNECT_NOW);
                    attempt += 1;
                    if starting && attempt < STARTUP_RETRIES {
                        tokio::time::sleep(Duration::from_secs(2)).await;
                        continue;
                    }
                    // No answer from the server at all (as opposed to a refusal such as "too
                    // many clients") after the pool had been working: the route is gone.
                    if e.as_db_error().is_none() && self.connected_once.load(Ordering::SeqCst) {
                        self.broken.store(true, Ordering::SeqCst);
                    }
                    return Err(map_pg_error(&e));
                }
            }
        }
    }

    /// Returns the session to a pristine state: ends any open or aborted transaction and
    /// discards session state (see [`RESET_SESSION`]). The statements are pipelined, so this is
    /// one round trip. Errors mean the connection must not be reused.
    pub(super) async fn reset_session(&self, conn: &PgConn) -> std::result::Result<(), String> {
        let client = &conn.client;
        let auth = self.reset_authorization.load(Ordering::Relaxed);
        let user = match self.try_reset_session(client, auth).await {
            Ok(_) if auth => return Ok(()),
            Ok(user) => user,
            // The proxy refused the string before it reached the server, so nothing in it ran.
            // pg-proxy refuses the role reset when it runs sessions as per-user roles (JWT
            // mode): stop sending it and reset again, checking the role instead.
            Err(ResetError::Refused(e))
                if auth
                    && e.as_db_error().is_some_and(|db| {
                        refuses_session_authorization(db.message())
                            || db.detail().is_some_and(refuses_session_authorization)
                    }) =>
            {
                self.reset_authorization.store(false, Ordering::Relaxed);
                tracing::info!(
                    error = %error_chain(&e),
                    "pg-proxy refused SET SESSION AUTHORIZATION; session resets keep the role"
                );
                self.try_reset_session(client, false)
                    .await
                    .map_err(ResetError::into_message)?
            }
            Err(e) => return Err(e.into_message()),
        };
        role_unchanged(conn.role.as_deref(), user.as_deref())
    }

    /// Runs one reset. With `auth` off, returns the `current_user` the reset reported (`None`
    /// if this reset variant could not ask).
    async fn try_reset_session(
        &self,
        client: &Client,
        auth: bool,
    ) -> std::result::Result<Option<String>, ResetError> {
        let full = self.full_reset.load(Ordering::Relaxed);
        let no_tx = self.no_transactions();
        let proxied = self.behind_pgproxy();
        let reset = async {
            if full {
                let sql = match (no_tx, auth) {
                    (false, true) => RESET_SESSION,
                    (true, true) => RESET_SESSION_NO_TX,
                    (false, false) => RESET_SESSION_KEEP_ROLE,
                    (true, false) => RESET_SESSION_NO_TX_KEEP_ROLE,
                };
                if proxied {
                    return client.simple_query(sql).await;
                }
                let (reset, prepared) = tokio::join!(
                    client.simple_query(sql),
                    client.simple_query(DROP_USER_PREPARED)
                );
                // Removing the user's prepared statements is best effort; the reset itself is not.
                if let Err(e) = prepared
                    && e.as_db_error().is_none()
                {
                    return Err(e);
                }
                reset
            } else if no_tx {
                let sql = if auth {
                    concat!(reset_auth!(), "RESET ALL")
                } else {
                    concat!("RESET ALL", check_role!())
                };
                client.simple_query(sql).await
            } else if auth {
                client.simple_query("ROLLBACK").await
            } else {
                client
                    .simple_query(concat!("ROLLBACK", check_role!()))
                    .await
            }
        };
        match tokio::time::timeout(RESET_TIMEOUT, reset).await {
            Err(_) => Err(ResetError::Other("connection reset timed out".into())),
            Ok(Ok(msgs)) => Ok(if auth { None } else { last_text(&msgs) }),
            Ok(Err(e)) if proxied && e.as_db_error().is_some_and(is_pgproxy_block) => {
                Err(ResetError::Refused(e))
            }
            Ok(Err(e)) if full && reset_unsupported(&e) => {
                self.full_reset.store(false, Ordering::Relaxed);
                tracing::warn!(
                    error = %error_chain(&e),
                    "server rejected the session reset; pooled connections are only rolled back"
                );
                if no_tx {
                    // The proxy refuses ROLLBACK; the failed string's implicit transaction was
                    // already ended by the error. A keep-role reset gets no role back here, so
                    // the caller discards this one connection.
                    return Ok(None);
                }
                // The failed multi-statement string ran in an implicit transaction.
                client
                    .simple_query("ROLLBACK")
                    .await
                    .map(|_| None)
                    .map_err(|e| ResetError::Other(format!("rollback failed: {}", error_chain(&e))))
            }
            Ok(Err(e)) => Err(ResetError::Other(format!(
                "connection reset failed: {}",
                error_chain(&e)
            ))),
        }
    }

    /// Asks the server to cancel the query running on `token`'s connection (new TCP connection,
    /// same TLS settings). Best effort, bounded to five seconds.
    pub(super) async fn cancel_backend(&self, token: tokio_postgres::CancelToken) {
        let fut = async {
            match &self.tls {
                Some(c) => token.cancel_query(MakeRustlsConnect::new(c.clone())).await,
                None => token.cancel_query(NoTls).await,
            }
        };
        match tokio::time::timeout(Duration::from_secs(5), fut).await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                tracing::warn!(error = %error_chain(&e), "postgres cancel request failed")
            }
            Err(_) => tracing::warn!("postgres cancel request timed out"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{PgOptions, TlsConfig, TlsMode};
    use secrecy::SecretString;
    use tokio_postgres::config::Host;

    fn params(host: &str, tls_name: &str) -> PgConnectParams {
        PgConnectParams {
            host: host.into(),
            port: 54123,
            tls_server_name: tls_name.into(),
            database: "app".into(),
            tls: TlsConfig {
                mode: TlsMode::VerifyFull,
                ..Default::default()
            },
            options: PgOptions::default(),
        }
    }

    fn creds() -> ResolvedCredentials {
        ResolvedCredentials {
            username: Some("u".into()),
            password: Some(SecretString::from("pw")),
            ..ResolvedCredentials::anonymous()
        }
    }

    #[tokio::test]
    async fn tunnel_uses_real_hostname_for_tls_and_ip_for_dialing() {
        let p = params("127.0.0.1", "mydb.cluster-x.eu-west-1.rds.amazonaws.com");
        let c = creds();
        let ep = endpoint(&p, &c).expect("endpoint");
        let targets = resolve_targets(&ep, true).await.expect("targets");
        let cfg = build_config(&p, &c, &ep, &targets, true).expect("config");
        assert_eq!(
            cfg.get_hosts(),
            &[Host::Tcp(
                "mydb.cluster-x.eu-west-1.rds.amazonaws.com".into()
            )]
        );
        assert_eq!(
            cfg.get_hostaddrs(),
            &["127.0.0.1".parse::<IpAddr>().expect("ip")]
        );
        assert_eq!(cfg.get_ports(), &[54123]);
        assert_eq!(cfg.get_ssl_mode(), SslMode::Require);
        assert_eq!(cfg.get_user(), Some("u"));
        assert_eq!(cfg.get_dbname(), Some("app"));
    }

    /// A peer that vanished mid-statement is noticed within a minute: 30 s idle, then three
    /// unanswered probes 10 s apart.
    #[tokio::test]
    async fn keepalives_find_a_dead_peer_within_a_minute() {
        let p = params("db.example.com", "db.example.com");
        let c = creds();
        let ep = endpoint(&p, &c).expect("endpoint");
        let cfg = build_config(&p, &c, &ep, &[], true).expect("config");
        assert!(cfg.get_keepalives());
        let idle = cfg.get_keepalives_idle();
        let interval = cfg.get_keepalives_interval().expect("interval");
        let retries = cfg.get_keepalives_retries().expect("retries");
        assert!(idle + interval * retries <= Duration::from_secs(60));
        assert!(cfg.get_connect_timeout().is_some());
    }

    #[tokio::test]
    async fn direct_connection_dials_the_host_itself() {
        let p = params("db.example.com", "db.example.com");
        let c = creds();
        let ep = endpoint(&p, &c).expect("endpoint");
        let targets = resolve_targets(&ep, true).await.expect("targets");
        let cfg = build_config(&p, &c, &ep, &targets, true).expect("config");
        assert_eq!(cfg.get_hosts(), &[Host::Tcp("db.example.com".into())]);
        assert!(cfg.get_hostaddrs().is_empty());
    }

    #[tokio::test]
    async fn disabled_tls_ignores_tls_name() {
        let p = params("127.0.0.1", "mydb.example.com");
        let c = creds();
        let ep = endpoint(&p, &c).expect("endpoint");
        let targets = resolve_targets(&ep, false).await.expect("targets");
        let cfg = build_config(&p, &c, &ep, &targets, false).expect("config");
        assert_eq!(cfg.get_hosts(), &[Host::Tcp("127.0.0.1".into())]);
        assert_eq!(cfg.get_ssl_mode(), SslMode::Disable);
    }

    #[tokio::test]
    async fn localhost_cname_is_resolved_and_verified_under_tls_name() {
        let p = params("localhost", "db.internal.example");
        let c = creds();
        let ep = endpoint(&p, &c).expect("endpoint");
        let targets = resolve_targets(&ep, true).await.expect("targets");
        assert!(!targets.is_empty());
        assert!(
            targets
                .iter()
                .all(|t| t.host == "db.internal.example" && t.addr.is_some())
        );
    }

    #[test]
    fn credential_overrides_are_fallbacks_only() {
        let mut p = params("", "");
        p.port = 0;
        p.database = String::new();
        let mut c = creds();
        c.host_override = Some("secret-host".into());
        c.port_override = Some(6543);
        c.database_override = Some("from_secret".into());
        let ep = endpoint(&p, &c).expect("endpoint");
        assert_eq!(
            (
                ep.host.as_str(),
                ep.port,
                ep.database.as_str(),
                ep.tls_server_name.as_str()
            ),
            ("secret-host", 6543, "from_secret", "secret-host")
        );

        let p = params("profile-host", "profile-host");
        let ep = endpoint(&p, &c).expect("endpoint");
        assert_eq!(
            (ep.host.as_str(), ep.port, ep.database.as_str()),
            ("profile-host", 54123, "app")
        );
    }

    #[test]
    fn only_a_refusal_naming_session_authorization_switches_to_keep_role() {
        for m in [
            "Query blocked by SQL Engineer: SET SESSION AUTHORIZATION is not allowed",
            "Query blocked in JWT mode: set session  authorization",
            "Query blocked: SESSION_AUTHORIZATION changes are refused",
        ] {
            assert!(refuses_session_authorization(m), "{m}");
        }
        for m in [
            "Query blocked by SQL Engineer: DO blocks are not allowed",
            "Query blocked in shunt mode: ROLLBACK",
            "Query blocked: SESSION",
            "Query blocked: AUTHORIZATIONS SESSION",
        ] {
            assert!(!refuses_session_authorization(m), "{m}");
        }
    }

    #[test]
    fn a_keep_role_reset_returns_the_connection_only_with_the_role_it_opened_with() {
        assert!(role_unchanged(Some("app_user"), Some("app_user")).is_ok());
        assert!(role_unchanged(Some("app_user"), Some("admin")).is_err());
        // Fails closed when the proxy would not say who the session is.
        assert!(role_unchanged(None, Some("app_user")).is_err());
        assert!(role_unchanged(Some("app_user"), None).is_err());
        assert!(role_unchanged(None, None).is_err());
    }

    #[test]
    fn keep_role_resets_end_by_asking_for_the_role() {
        for sql in [RESET_SESSION_KEEP_ROLE, RESET_SESSION_NO_TX_KEEP_ROLE] {
            assert!(sql.ends_with("; SELECT current_user"), "{sql}");
            assert!(!sql.contains("AUTHORIZATION"), "{sql}");
            assert!(!sql.contains("RESET ROLE"), "{sql}");
        }
    }

    /// A Postgres from `VG_TEST_PG` treated as if behind a pg-proxy that already refused the
    /// role reset: keep-role resets must hand back an untouched session and refuse one whose
    /// role was changed with `SET ROLE` or `set_config('role', …)`.
    #[tokio::test]
    async fn keep_role_reset_discards_a_session_whose_role_changed() {
        let Some(raw) = std::env::var("VG_TEST_PG").ok() else {
            crate::test_services::skip("pg", "VG_TEST_PG is not set");
            return;
        };
        let mut p = params("127.0.0.1", "");
        p.port = 5432;
        p.database = "postgres".into();
        p.tls.mode = TlsMode::Require;
        let (mut user, mut pw) = ("postgres".to_string(), String::new());
        for kv in raw.split_whitespace() {
            let Some((k, v)) = kv.split_once('=') else {
                continue;
            };
            match k {
                "host" => p.host = v.into(),
                "port" => p.port = v.parse().expect("port"),
                "user" => user = v.into(),
                "password" => pw = v.into(),
                "dbname" => p.database = v.into(),
                _ => {}
            }
        }
        p.tls_server_name = p.host.clone();
        p.options.pgproxy = Some(crate::model::PgProxyOptions {
            mode: crate::model::PgProxyMode::Blocking,
            health_url: None,
        });
        let creds: CredentialFn = Arc::new(move || {
            let c = ResolvedCredentials {
                username: Some(user.clone()),
                password: Some(SecretString::from(pw.clone())),
                ..ResolvedCredentials::anonymous()
            };
            Box::pin(async move { Ok(c) })
        });
        let tls = crate::tls::client_config(&p.tls)
            .expect("tls")
            .map(|c| (*c).clone());
        let manager = PgManager::new(Arc::new(Shared {
            params: p,
            creds,
            tls,
            database: OnceLock::new(),
            server_version: OnceLock::new(),
            full_reset: AtomicBool::new(true),
            reset_authorization: AtomicBool::new(false),
            suspect_before: Mutex::new(None),
            reopened: AtomicBool::new(false),
            connected_once: AtomicBool::new(false),
            broken: AtomicBool::new(false),
        }));
        let shared = Arc::clone(&manager.shared);
        let conn = managed::Manager::create(&manager).await.expect("connect");
        assert!(conn.role.is_some());
        shared
            .reset_session(&conn)
            .await
            .expect("untouched session");

        // Any role the test user can assume; a superuser can assume this built-in one.
        for change in [
            "SET ROLE pg_monitor",
            "SELECT set_config('role', 'pg_monitor', false)",
        ] {
            let conn = managed::Manager::create(&manager).await.expect("connect");
            conn.client.simple_query(change).await.expect(change);
            assert!(shared.reset_session(&conn).await.is_err(), "{change}");
        }
    }

    #[test]
    fn missing_user_or_host_is_an_error() {
        let p = params("h", "h");
        let ep = endpoint(&p, &creds()).expect("endpoint");
        let mut c = creds();
        c.username = None;
        assert!(matches!(
            build_config(&p, &c, &ep, &[], true),
            Err(CoreError::Invalid(_))
        ));
        assert!(matches!(
            endpoint(&params("", ""), &creds()),
            Err(CoreError::Invalid(_))
        ));
    }
}
