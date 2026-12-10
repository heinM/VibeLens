//! Redshift over a direct connection to the cluster or workgroup endpoint, signed in with a
//! Microsoft Entra access token ([`RedshiftAuth::EntraBrowser`]). The counterpart of the Data
//! API loop in [`super::engine`], with the same event contract and the same refusals.
//!
//! * **TLS is always on and always verified** against the endpoint's host name (OS trust
//!   store): the token is the user's identity and goes nowhere else.
//! * **Simple query protocol, text results.** One statement per `Query` message, so each
//!   commits on its own, exactly as through the Data API; transaction control is refused.
//! * **Sessions.** A script that is provably read-only may reuse an idle session; anything else
//!   gets a session of its own that is closed afterwards, so a `SET` never leaks into a later
//!   run.
//! * **Stopping.** Cancel, timeout and a vanished receiver send a cancel request and drop the
//!   session; so does reaching `max_rows`, instead of reading rows nobody will see.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use secrecy::ExposeSecret;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::cells::{Raw, convert_cell, display_type};
use super::check;
use super::engine::{End, ResultSummary, Run, Stop, elapsed_ms, emit, is_row_write};
use super::entra::{self, EntraApp, UrlOpener};
use super::wire::{self, CancelKey, Conn, Field, Item, Login};
use super::{MAX_LIST_ITEMS, RedshiftTiming};
use crate::error::{CoreError, Result};
use crate::model::*;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);
/// An idle session older than this is closed rather than reused.
const MAX_IDLE: Duration = Duration::from_secs(240);
/// Idle sessions kept per database.
const MAX_IDLE_PER_DATABASE: usize = 4;

pub(super) trait Io: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}
type Session = Conn<Box<dyn Io>>;

struct Idle {
    conn: Session,
    since: Instant,
}

pub(super) struct Direct {
    host: String,
    port: u16,
    app: EntraApp,
    /// Entra's sign-in endpoint. A constant in the app; tests point it at a stand-in.
    authority: String,
    /// Set when the endpoint is a capitec/pg-proxy in front of Redshift.
    proxy: Option<RedshiftProxyOptions>,
    /// `None` only through the test hook: the app always verifies TLS.
    tls: Option<Arc<rustls::ClientConfig>>,
    open: UrlOpener,
    http: reqwest::Client,
    idle: Mutex<HashMap<String, Vec<Idle>>>,
}

impl Direct {
    /// Builds the connector. Makes no connection and opens no browser. `opts` is already
    /// validated.
    pub(super) fn new(opts: &RedshiftOptions, open: UrlOpener) -> Result<Self> {
        let RedshiftAuth::EntraBrowser {
            host,
            port,
            tenant_id,
            client_id,
            scope,
            listen_port,
            pgproxy,
        } = &opts.auth
        else {
            return Err(CoreError::Invalid(
                "this Redshift connection does not sign in with Microsoft Entra".into(),
            ));
        };
        let tls = crate::tls::client_config(&TlsConfig {
            mode: TlsMode::VerifyFull,
            ca_cert_path: pgproxy
                .as_ref()
                .and_then(|p| p.ca_cert_path.as_deref())
                .map(str::trim)
                .filter(|c| !c.is_empty())
                .map(String::from),
            use_rds_bundle: false,
        })?;
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .user_agent(concat!("VibeLens/", env!("CARGO_PKG_VERSION")))
            // Never follow a redirect: the authorization code would go along.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| CoreError::Other(format!("cannot build the HTTPS client: {e}")))?;
        Ok(Self {
            host: host.trim().to_ascii_lowercase(),
            port: *port,
            app: EntraApp {
                tenant_id: tenant_id.trim().to_string(),
                client_id: client_id.trim().to_string(),
                scope: scope.trim().to_string(),
                listen_port: *listen_port,
                host: host.trim().to_ascii_lowercase(),
                port: *port,
            },
            authority: entra::AUTHORITY.to_string(),
            proxy: pgproxy.clone(),
            tls,
            open,
            http,
            idle: Mutex::new(HashMap::new()),
        })
    }

    /// Test wiring: sign in against `authority` and connect to `addr` without TLS.
    #[cfg(test)]
    pub(super) fn with_test_wiring(
        mut self,
        authority: String,
        addr: std::net::SocketAddr,
    ) -> Self {
        self.authority = authority;
        self.host = addr.ip().to_string();
        self.port = addr.port();
        self.app.host = self.host.clone();
        self.app.port = self.port;
        self.tls = None;
        self
    }

    fn token_login(&self) -> bool {
        self.proxy.as_ref().is_some_and(|p| p.token_login)
    }

    // ---- sessions -----------------------------------------------------------------------------

    async fn dial(&self) -> Result<Box<dyn Io>> {
        let tcp = tokio::time::timeout(
            CONNECT_TIMEOUT,
            TcpStream::connect((self.host.as_str(), self.port)),
        )
        .await
        .map_err(|_| {
            CoreError::Timeout(format!(
                "no answer from {}:{} within {} s. A direct Redshift connection needs a network \
                 path to the endpoint (VPN or a publicly accessible cluster)",
                self.host,
                self.port,
                CONNECT_TIMEOUT.as_secs()
            ))
        })?
        .map_err(|e| {
            CoreError::Database(format!(
                "cannot connect to {}:{}: {e}",
                self.host, self.port
            ))
        })?;
        let _ = tcp.set_nodelay(true);
        let Some(config) = &self.tls else {
            return Ok(Box::new(tcp));
        };
        let mut tcp = tcp;
        if !wire::request_tls(&mut tcp).await? {
            return Err(CoreError::Database(
                if self.proxy.is_some() {
                    "the proxy refused TLS (TLS_ENABLED is off on it); VibeLens does not send a \
                     sign-in token without it"
                } else {
                    "the Redshift endpoint refused TLS; VibeLens does not send a sign-in token \
                     without it"
                }
                .into(),
            ));
        }
        let name = rustls::pki_types::ServerName::try_from(self.host.clone())
            .map_err(|_| CoreError::Invalid("the endpoint host is not a valid DNS name".into()))?;
        let stream = tokio_rustls::TlsConnector::from(config.clone())
            .connect(name, tcp)
            .await
            .map_err(|e| {
                CoreError::Database(format!("the TLS handshake with {} failed: {e}", self.host))
            })?;
        Ok(Box::new(stream))
    }

    /// A new session in `database`, signing in first when no usable token is remembered.
    async fn connect(&self, database: &str) -> Result<Session> {
        let token = entra::access_token(&self.app, &self.authority, &self.http, &self.open).await?;
        let started = async {
            let stream = self.dial().await?;
            // A proxy that checks the token forwards these settings to Redshift along with its
            // own service account, so Redshift's identity provider sign-in must not be named.
            let (login, extra): (Login, &[(&str, &str)]) = if self.token_login() {
                (Login::TokenAsPassword, &[("user", "vibelens")])
            } else {
                (
                    Login::IdentityProvider,
                    &[
                        (
                            "plugin_name",
                            "com.amazon.redshift.plugin.BrowserAzureOAuth2CredentialsProvider",
                        ),
                        ("idp_type", "AzureAD"),
                    ],
                )
            };
            let mut params = vec![
                ("database", database),
                ("application_name", "VibeLens"),
                ("client_encoding", "UTF8"),
                ("DateStyle", "ISO"),
            ];
            params.extend_from_slice(extra);
            Conn::start(stream, &params, token.expose_secret(), login).await
        };
        let conn = match tokio::time::timeout(HANDSHAKE_TIMEOUT + CONNECT_TIMEOUT, started).await {
            Ok(r) => r,
            Err(_) => Err(CoreError::Timeout(format!(
                "signing in to {} took too long",
                self.host
            ))),
        };
        if matches!(conn, Err(CoreError::Auth(_))) {
            // Redshift refused the token: do not offer it again.
            entra::forget(&self.app, &self.authority).await;
        }
        conn
    }

    fn take_idle(&self, database: &str) -> Option<Session> {
        let mut idle = self.idle.lock().unwrap_or_else(|e| e.into_inner());
        let list = idle.get_mut(database)?;
        while let Some(i) = list.pop() {
            if i.since.elapsed() < MAX_IDLE {
                return Some(i.conn);
            }
        }
        None
    }

    fn put_idle(&self, database: &str, conn: Session) {
        let mut idle = self.idle.lock().unwrap_or_else(|e| e.into_inner());
        let list = idle.entry(database.to_string()).or_default();
        list.retain(|i| i.since.elapsed() < MAX_IDLE);
        if list.len() < MAX_IDLE_PER_DATABASE {
            list.push(Idle {
                conn,
                since: Instant::now(),
            });
        }
    }

    /// Asks the server to stop whatever the session with `key` is running. Best effort, in the
    /// background: the reason the statement ended must not wait for it.
    fn cancel_in_background(self: &Arc<Self>, key: Option<CancelKey>) {
        let Some(key) = key else { return };
        let me = self.clone();
        tokio::spawn(async move {
            let sent = async {
                let mut stream = me.dial().await?;
                wire::send_cancel(&mut stream, key).await
            };
            match tokio::time::timeout(Duration::from_secs(10), sent).await {
                Ok(Ok(())) => {}
                Ok(Err(e)) => tracing::warn!("Redshift cancel request failed: {e}"),
                Err(_) => tracing::warn!("Redshift cancel request timed out"),
            }
        });
    }

    // ---- running scripts ----------------------------------------------------------------------

    /// The direct counterpart of `engine::Session::run`: same checks before anything is sent,
    /// same events.
    pub(super) async fn run(
        self: &Arc<Self>,
        statements: &[String],
        database: &str,
        opts: &ExecOptions,
        timing: &RedshiftTiming,
        cancel: &CancellationToken,
        tx: &mpsc::Sender<QueryEvent>,
    ) -> End {
        let checked = check::check_script(statements).and_then(|()| {
            if opts.read_only {
                check::check_read_only(statements)
            } else {
                Ok(())
            }
        });
        if let Err(error) = checked {
            return End::Failed {
                statement_index: None,
                error,
            };
        }
        // Only a script that cannot change session state may share a session with later runs.
        let shareable = check::check_read_only(statements).is_ok();
        let mut session: Option<Session> = None;
        for (idx, stmt) in statements.iter().enumerate() {
            if cancel.is_cancelled() {
                return End::Failed {
                    statement_index: Some(idx),
                    error: CoreError::Cancelled,
                };
            }
            let res = self
                .run_statement(
                    &mut session,
                    shareable,
                    idx,
                    stmt,
                    database,
                    opts,
                    timing,
                    cancel,
                    tx,
                )
                .await;
            match res {
                Ok(()) => {}
                Err(stop) => {
                    // A session that is still here answered `ReadyForQuery` (the statement
                    // failed cleanly); one that was taken away has been dropped already.
                    self.release(database, session.take(), shareable).await;
                    return match stop {
                        Stop::Gone => End::Gone,
                        Stop::Err(error) => End::Failed {
                            statement_index: Some(idx),
                            error,
                        },
                    };
                }
            }
        }
        self.release(database, session.take(), shareable).await;
        End::Finished
    }

    async fn release(&self, database: &str, session: Option<Session>, shareable: bool) {
        match session {
            Some(conn) if shareable => self.put_idle(database, conn),
            Some(conn) => conn.terminate().await,
            None => {}
        }
    }

    /// Runs one statement on `session` (opened when empty). On return `session` holds a
    /// connection only if it is ready for the next statement.
    #[allow(clippy::too_many_arguments)]
    async fn run_statement(
        self: &Arc<Self>,
        session: &mut Option<Session>,
        shareable: bool,
        idx: usize,
        stmt: &str,
        database: &str,
        opts: &ExecOptions,
        timing: &RedshiftTiming,
        cancel: &CancellationToken,
        tx: &mpsc::Sender<QueryEvent>,
    ) -> Run<()> {
        let t0 = Instant::now();
        let limit = opts
            .timeout_ms
            .map(Duration::from_millis)
            .unwrap_or(timing.default_timeout);
        let deadline = tokio::time::Instant::now() + limit;

        let mut conn = match session.take() {
            // The session an earlier statement of this script left ready.
            Some(mut c) => {
                c.send_query(stmt).await?;
                c
            }
            None => {
                let opening = self.open_and_send(database, stmt, shareable);
                tokio::select! {
                    biased;
                    _ = cancel.cancelled() => return Err(Stop::Err(CoreError::Cancelled)),
                    _ = tx.closed() => return Err(Stop::Gone),
                    c = opening => c?,
                }
            }
        };
        let key = conn.cancel_key();
        let page_size = opts.page_size.max(1);
        let mut sum = ResultSummary::default();
        let mut types: Vec<String> = Vec::new();
        let mut buf: Vec<Vec<Cell>> = Vec::new();
        let mut buf_bytes = 0usize;
        let mut failure: Option<String> = None;
        let mut tag: Option<String> = None;

        loop {
            let item = tokio::select! {
                biased;
                _ = cancel.cancelled() => Err(Stop::Err(CoreError::Cancelled)),
                _ = tx.closed() => Err(Stop::Gone),
                _ = tokio::time::sleep_until(deadline) => Err(Stop::Err(CoreError::Timeout(format!(
                    "Redshift statement still running after {} ms; cancelled it",
                    limit.as_millis()
                )))),
                i = conn.next() => i.map_err(Stop::Err),
            };
            let item = match item {
                Ok(i) => i,
                Err(stop) => {
                    // Stopped mid-answer: the session cannot be reused, and the statement
                    // must not keep running on the server.
                    self.cancel_in_background(key);
                    return Err(stop);
                }
            };
            match item {
                Item::Columns(fields) => {
                    types = fields.iter().map(type_name).collect();
                    let columns = fields
                        .iter()
                        .zip(&types)
                        .map(|(f, t)| ColumnMeta {
                            name: f.name.clone(),
                            type_name: t.clone(),
                            type_oid: f.type_oid,
                        })
                        .collect();
                    if let Err(stop) = emit(
                        tx,
                        QueryEvent::Columns {
                            statement_index: idx,
                            columns,
                        },
                    )
                    .await
                    {
                        self.cancel_in_background(key);
                        return Err(stop);
                    }
                }
                Item::Row(values) => {
                    if sum.row_count >= opts.max_rows {
                        // At the cap: stop the statement instead of reading rows nobody sees.
                        sum.truncated = true;
                        self.cancel_in_background(key);
                        break;
                    }
                    let row: Vec<Cell> = types
                        .iter()
                        .enumerate()
                        .map(|(i, t)| match values.get(i) {
                            Some(Some(v)) => convert_cell(t, Raw::Str(v)),
                            _ => Cell::Null,
                        })
                        .collect();
                    buf_bytes += row.iter().map(cell_weight).sum::<usize>();
                    buf.push(row);
                    sum.row_count += 1;
                    if buf.len() >= page_size || buf_bytes >= PAGE_BYTE_BUDGET {
                        buf_bytes = 0;
                        let page = QueryEvent::Rows {
                            statement_index: idx,
                            rows: std::mem::take(&mut buf),
                        };
                        if let Err(stop) = emit(tx, page).await {
                            self.cancel_in_background(key);
                            return Err(stop);
                        }
                    }
                }
                Item::Complete(t) => tag = Some(t),
                Item::Error(e) => failure = Some(e),
                Item::Ready => {
                    *session = Some(conn);
                    break;
                }
            }
        }
        if let Some(e) = failure {
            return Err(Stop::Err(CoreError::Database(format!(
                "Redshift statement failed: {e}"
            ))));
        }
        if !buf.is_empty() {
            emit(
                tx,
                QueryEvent::Rows {
                    statement_index: idx,
                    rows: buf,
                },
            )
            .await?;
        }
        if types.is_empty() {
            let n = tag.as_deref().and_then(rows_in_tag);
            sum.rows_affected = n.filter(|n| *n > 0 || is_row_write(stmt));
        }
        emit(
            tx,
            QueryEvent::Stats {
                statement_index: idx,
                engine: "redshift".to_string(),
                bytes_scanned: None,
                cost_usd_estimate: None,
                engine_query_id: None,
            },
        )
        .await?;
        emit(
            tx,
            QueryEvent::StatementDone {
                statement_index: idx,
                command_tag: check::command_tag(stmt),
                rows_affected: sum.rows_affected,
                row_count: sum.row_count,
                truncated: sum.truncated,
                elapsed_ms: elapsed_ms(t0),
            },
        )
        .await
    }

    /// A session with `stmt` already sent. An idle session whose connection turns out to be dead
    /// is replaced by a new one (only read-only scripts use idle sessions, and a statement that
    /// could not be written did not run).
    async fn open_and_send(&self, database: &str, stmt: &str, shareable: bool) -> Result<Session> {
        if shareable
            && let Some(mut conn) = self.take_idle(database)
            && conn.send_query(stmt).await.is_ok()
        {
            return Ok(conn);
        }
        let mut conn = self.connect(database).await?;
        conn.send_query(stmt).await?;
        Ok(conn)
    }

    // ---- catalog ------------------------------------------------------------------------------

    /// Runs one read of VibeLens's own and returns its rows (at most `max_rows`), within the
    /// catalog deadline. A stale idle session is replaced once.
    async fn query(
        self: &Arc<Self>,
        database: &str,
        sql: &str,
        max_rows: usize,
        limit: Duration,
    ) -> Result<Vec<Vec<Option<String>>>> {
        let work = async {
            let mut reused = true;
            loop {
                let idle = if reused {
                    self.take_idle(database)
                } else {
                    None
                };
                let mut conn = match idle {
                    Some(c) => c,
                    None => {
                        reused = false;
                        self.connect(database).await?
                    }
                };
                match read_all(&mut conn, sql, max_rows).await {
                    Ok(rows) => {
                        self.put_idle(database, conn);
                        return Ok(rows);
                    }
                    // The statement failed but the session answered: keep it.
                    Err(Failure::Statement(e)) => {
                        self.put_idle(database, conn);
                        return Err(CoreError::Database(format!(
                            "Redshift statement failed: {e}"
                        )));
                    }
                    Err(Failure::Connection(_)) if reused => reused = false,
                    Err(Failure::Connection(e)) => return Err(e),
                }
            }
        };
        match tokio::time::timeout(limit, work).await {
            Ok(r) => r,
            Err(_) => Err(CoreError::Timeout(format!(
                "Redshift did not answer within {} s",
                limit.as_secs()
            ))),
        }
    }

    /// The first of `candidates` the cluster can answer: the `SVV_ALL_*` views cover external
    /// and shared objects, and older views are the fallback where those are not available.
    async fn query_first(
        self: &Arc<Self>,
        database: &str,
        candidates: &[String],
        max_rows: usize,
        limit: Duration,
    ) -> Result<Vec<Vec<Option<String>>>> {
        let mut last = None;
        for sql in candidates {
            match self.query(database, sql, max_rows, limit).await {
                Ok(rows) => return Ok(rows),
                Err(e @ CoreError::Database(_)) => last = Some(e),
                Err(e) => return Err(e),
            }
        }
        Err(last.unwrap_or_else(|| CoreError::Other("no catalog query to run".into())))
    }

    /// Opens a session and runs `SELECT 1`: the browser sign-in, the network path, TLS and
    /// Redshift accepting the token are all on that path.
    pub(super) async fn ping(self: &Arc<Self>, database: &str) -> Result<()> {
        // A proxy whose backend is down otherwise looks like a refused sign-in or a hang.
        if let Some(url) = self.proxy.as_ref().and_then(|p| p.health_url.as_deref()) {
            crate::pg::pgproxy_ready(url).await?;
        }
        // The limit covers a browser sign-in too.
        let limit = entra::SIGN_IN_WAIT + HANDSHAKE_TIMEOUT;
        self.query(database, "SELECT 1", 1, limit).await.map(|_| ())
    }

    pub(super) async fn list_databases(
        self: &Arc<Self>,
        database: &str,
        limit: Duration,
    ) -> Result<Vec<String>> {
        let candidates = [
            "SELECT database_name FROM svv_redshift_databases ORDER BY 1".to_string(),
            "SELECT datname FROM pg_database WHERE datallowconn AND datname NOT IN \
             ('template0', 'template1', 'padb_harvest') ORDER BY 1"
                .to_string(),
        ];
        let rows = self
            .query_first(database, &candidates, MAX_LIST_ITEMS, limit)
            .await?;
        Ok(first_column(rows))
    }

    pub(super) async fn list_schemas(
        self: &Arc<Self>,
        database: &str,
        limit: Duration,
    ) -> Result<Vec<String>> {
        let candidates = [
            "SELECT schema_name FROM svv_all_schemas WHERE database_name = current_database() \
             ORDER BY 1"
                .to_string(),
            "SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg!_temp!_%' ESCAPE '!' \
             AND nspname NOT LIKE 'pg!_toast%' ESCAPE '!' ORDER BY 1"
                .to_string(),
        ];
        let rows = self
            .query_first(database, &candidates, MAX_LIST_ITEMS, limit)
            .await?;
        Ok(first_column(rows))
    }

    /// Up to `max` tables and views of `schema`, and whether there were more.
    pub(super) async fn list_tables(
        self: &Arc<Self>,
        database: &str,
        schema: &str,
        max: usize,
        limit: Duration,
    ) -> Result<(Vec<RedshiftTableRef>, bool)> {
        let s = literal(schema);
        let n = max.min(MAX_LIST_ITEMS) + 1;
        let candidates = [
            format!(
                "SELECT table_name, table_type FROM svv_all_tables WHERE database_name = \
                 current_database() AND schema_name = {s} ORDER BY 1 LIMIT {n}"
            ),
            format!(
                "SELECT table_name, table_type FROM svv_tables WHERE table_schema = {s} \
                 ORDER BY 1 LIMIT {n}"
            ),
        ];
        let rows = self.query_first(database, &candidates, n, limit).await?;
        let more = rows.len() > max;
        let out = rows
            .into_iter()
            .take(max)
            .filter_map(|mut r| {
                let kind = r.get_mut(1).and_then(Option::take);
                let name = r.get_mut(0).and_then(Option::take)?;
                Some(RedshiftTableRef {
                    schema: schema.to_string(),
                    name,
                    kind: match kind.as_deref().map(str::trim) {
                        None | Some("" | "BASE TABLE") => "TABLE".to_string(),
                        Some(k) => k.to_string(),
                    },
                })
            })
            .collect();
        Ok((out, more))
    }

    /// Columns of `table` in `schema`, or of every table in it, grouped by table and in column
    /// order. The flag is true when the item cap cut the listing.
    pub(super) async fn columns(
        self: &Arc<Self>,
        database: &str,
        schema: &str,
        table: Option<&str>,
        limit: Duration,
    ) -> Result<(HashMap<String, Vec<RedshiftColumn>>, bool)> {
        let s = literal(schema);
        let n = MAX_LIST_ITEMS + 1;
        let cols = "table_name, column_name, data_type, is_nullable, character_maximum_length, \
                    numeric_precision, numeric_scale, column_default";
        let one = |column: &str| match table {
            Some(t) => format!(" AND {column} = {}", literal(t)),
            None => String::new(),
        };
        let candidates = [
            format!(
                "SELECT {cols} FROM svv_all_columns WHERE database_name = current_database() \
                 AND schema_name = {s}{} ORDER BY table_name, ordinal_position LIMIT {n}",
                one("table_name")
            ),
            format!(
                "SELECT {cols} FROM svv_columns WHERE table_schema = {s}{} \
                 ORDER BY table_name, ordinal_position LIMIT {n}",
                one("table_name")
            ),
        ];
        let rows = self.query_first(database, &candidates, n, limit).await?;
        let cut = rows.len() > MAX_LIST_ITEMS;
        let mut out: HashMap<String, Vec<RedshiftColumn>> = HashMap::new();
        for mut r in rows.into_iter().take(MAX_LIST_ITEMS) {
            let mut take = |i: usize| r.get_mut(i).and_then(Option::take);
            let (Some(owner), Some(name)) = (take(0), take(1)) else {
                continue;
            };
            let ty = take(2).unwrap_or_default();
            let nullable = take(3);
            let num = |v: Option<String>| {
                v.and_then(|v| v.trim().parse::<i32>().ok())
                    .filter(|n| *n > 0)
            };
            let length = num(take(4));
            let precision = num(take(5));
            let scale = take(6).and_then(|v| v.trim().parse::<i32>().ok());
            let default_value =
                take(7).map(|d| super::engine::bounded(&d, super::engine::MAX_ERROR_BYTES));
            out.entry(owner).or_default().push(RedshiftColumn {
                name,
                type_name: column_type(&ty, length, precision, scale),
                // `NO` is NOT NULL; `YES` and anything unknown are treated as nullable.
                nullable: !nullable.is_some_and(|v| v.trim().eq_ignore_ascii_case("NO")),
                length,
                precision,
                scale: precision.map(|_| scale.unwrap_or(0).max(0)),
                default_value,
            });
        }
        Ok((out, cut))
    }
}

enum Failure {
    /// The server refused the statement; the session is still usable.
    Statement(String),
    Connection(CoreError),
}

async fn read_all(
    conn: &mut Session,
    sql: &str,
    max_rows: usize,
) -> std::result::Result<Vec<Vec<Option<String>>>, Failure> {
    conn.send_query(sql).await.map_err(Failure::Connection)?;
    let mut rows = Vec::new();
    let mut failure = None;
    loop {
        match conn.next().await.map_err(Failure::Connection)? {
            Item::Row(r) if rows.len() < max_rows => rows.push(r),
            Item::Error(e) => failure = Some(e),
            Item::Ready => break,
            _ => {}
        }
    }
    match failure {
        Some(e) => Err(Failure::Statement(e)),
        None => Ok(rows),
    }
}

fn first_column(rows: Vec<Vec<Option<String>>>) -> Vec<String> {
    rows.into_iter()
        .filter_map(|mut r| r.get_mut(0).and_then(Option::take))
        .take(MAX_LIST_ITEMS)
        .collect()
}

/// `s` as a Redshift string literal. Redshift reads a backslash in a literal as an escape, so
/// it is doubled along with the quote; names with control characters never get here
/// (`validate::object_name_ok`).
fn literal(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for c in s.chars() {
        match c {
            '\'' => out.push_str("''"),
            '\\' => out.push_str("\\\\"),
            c => out.push(c),
        }
    }
    out.push('\'');
    out
}

/// The row count at the end of a command tag: `INSERT 0 3` → 3, `UPDATE 5` → 5, `SELECT` → none.
fn rows_in_tag(tag: &str) -> Option<u64> {
    let mut words = tag.split_whitespace();
    words.next()?;
    words.last()?.parse().ok()
}

/// `character varying` + 256 → `character varying(256)`; `numeric` + (12, 2) → `numeric(12,2)`.
fn column_type(
    ty: &str,
    length: Option<i32>,
    precision: Option<i32>,
    scale: Option<i32>,
) -> String {
    let t = ty.trim();
    let lower = t.to_ascii_lowercase();
    let character = lower.starts_with("char")
        || lower.starts_with("varchar")
        || lower == "bpchar"
        || lower == "nchar";
    if let (true, Some(n), false) = (character, length, t.contains('(')) {
        return format!("{t}({n})");
    }
    display_type(t, precision.unwrap_or(0), scale.unwrap_or(0))
}

/// The Redshift type name of a result column, from its type OID (and precision and scale for
/// `numeric`, length for character types). The names are the ones the Data API reports, so
/// [`convert_cell`] treats both paths alike. An OID this table does not know is shown as text.
fn type_name(f: &Field) -> String {
    let m = f.type_modifier;
    let sized = |name: &str| {
        if m > 4 {
            format!("{name}({})", m - 4)
        } else {
            name.to_string()
        }
    };
    match f.type_oid {
        16 => "bool".into(),
        17 => "bytea".into(),
        18 => "char".into(),
        19 => "name".into(),
        20 => "int8".into(),
        21 => "int2".into(),
        23 => "int4".into(),
        25 => "text".into(),
        26 => "oid".into(),
        700 => "float4".into(),
        701 => "float8".into(),
        1042 => sized("bpchar"),
        1043 => sized("varchar"),
        1082 => "date".into(),
        1083 => "time".into(),
        1114 => "timestamp".into(),
        1184 => "timestamptz".into(),
        1266 => "timetz".into(),
        1700 if m > 4 => format!("numeric({},{})", ((m - 4) >> 16) & 0xffff, (m - 4) & 0xffff),
        1700 => "numeric".into(),
        3000 => "geometry".into(),
        3001 => "geography".into(),
        4000 => "super".into(),
        6551 => "varbyte".into(),
        _ => "unknown".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::super::wire::testing::*;
    use super::*;
    use std::net::SocketAddr;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn literals_tags_and_types() {
        assert_eq!(literal("public"), "'public'");
        assert_eq!(literal(r"a'b\c"), r"'a''b\\c'");
        assert_eq!(rows_in_tag("INSERT 0 3"), Some(3));
        assert_eq!(rows_in_tag("UPDATE 5"), Some(5));
        assert_eq!(rows_in_tag("SELECT"), None);
        assert_eq!(rows_in_tag("CREATE TABLE"), None);
        let f = |type_oid, type_modifier| Field {
            name: "c".into(),
            type_oid,
            type_modifier,
        };
        assert_eq!(type_name(&f(1700, ((12 << 16) | 2) + 4)), "numeric(12,2)");
        assert_eq!(type_name(&f(1700, -1)), "numeric");
        assert_eq!(type_name(&f(1043, 260)), "varchar(256)");
        assert_eq!(type_name(&f(4000, -1)), "super");
        assert_eq!(type_name(&f(999_999, -1)), "unknown");
        assert_eq!(
            column_type("character varying", Some(256), None, None),
            "character varying(256)"
        );
        assert_eq!(
            column_type("numeric", None, Some(12), Some(2)),
            "numeric(12,2)"
        );
        assert_eq!(column_type("integer", None, Some(32), Some(0)), "integer");
    }

    /// What the scripted server saw.
    #[derive(Default)]
    struct Seen {
        tokens: Vec<String>,
        queries: Vec<String>,
        cancels: usize,
        sessions: usize,
    }

    async fn front(s: &mut TcpStream) -> Option<(u8, Vec<u8>)> {
        let tag = s.read_u8().await.ok()?;
        let len = s.read_i32().await.ok()? as usize;
        let mut body = vec![0u8; len - 4];
        s.read_exact(&mut body).await.ok()?;
        Some((tag, body))
    }

    /// A stand-in for a Redshift endpoint (no TLS): identity provider sign-in, then `answer`
    /// decides what each statement returns. `None` means "never answer" (a long-running one).
    async fn redshift(
        answer: impl Fn(&str) -> Option<Vec<Vec<u8>>> + Send + Sync + 'static,
    ) -> (SocketAddr, Arc<Mutex<Seen>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen = Arc::new(Mutex::new(Seen::default()));
        let seen2 = seen.clone();
        let answer = Arc::new(answer);
        tokio::spawn(async move {
            while let Ok((mut s, _)) = listener.accept().await {
                let seen = seen2.clone();
                let answer = answer.clone();
                tokio::spawn(async move {
                    let len = s.read_i32().await.unwrap() as usize;
                    let mut body = vec![0u8; len - 4];
                    s.read_exact(&mut body).await.unwrap();
                    if body[..4] == 80_877_102i32.to_be_bytes() {
                        seen.lock().unwrap().cancels += 1;
                        return;
                    }
                    s.write_all(&auth(14)).await.unwrap();
                    let (tag, token) = front(&mut s).await.unwrap();
                    assert_eq!(tag, b'i');
                    {
                        let mut seen = seen.lock().unwrap();
                        seen.tokens
                            .push(String::from_utf8_lossy(&token[..token.len() - 1]).into_owned());
                        seen.sessions += 1;
                    }
                    for m in [auth(0), key(1, 2), ready()] {
                        s.write_all(&m).await.unwrap();
                    }
                    while let Some((tag, body)) = front(&mut s).await {
                        if tag != b'Q' {
                            return;
                        }
                        let sql = String::from_utf8_lossy(&body[..body.len() - 1]).into_owned();
                        seen.lock().unwrap().queries.push(sql.clone());
                        match answer(&sql) {
                            Some(msgs) => {
                                for m in msgs {
                                    s.write_all(&m).await.unwrap();
                                }
                                s.write_all(&ready()).await.unwrap();
                            }
                            None => {
                                // Hold the session open until the client goes away.
                                let _ = s.read_u8().await;
                                return;
                            }
                        }
                    }
                });
            }
        });
        (addr, seen)
    }

    /// A token endpoint that always answers `jwt-direct`, and a "browser" that posts the code.
    async fn sign_in_stub() -> (String, UrlOpener, u16) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let authority = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((mut s, _)) = listener.accept().await {
                let mut buf = vec![0u8; 8192];
                let _ = s.read(&mut buf).await;
                let body = r#"{"access_token":"jwt-direct","expires_in":3600}"#;
                let head = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                    body.len()
                );
                let _ = s.write_all(head.as_bytes()).await;
                let _ = s.write_all(body.as_bytes()).await;
            }
        });
        let open: UrlOpener = Arc::new(|u: &str| {
            let u = url::Url::parse(u).unwrap();
            let q: HashMap<String, String> = u.query_pairs().into_owned().collect();
            let (redirect, state) = (q["redirect_uri"].clone(), q["state"].clone());
            tokio::spawn(async move {
                reqwest::Client::new()
                    .post(&redirect)
                    .header("content-type", "application/x-www-form-urlencoded")
                    .body(format!("code=c&state={state}"))
                    .send()
                    .await
                    .unwrap();
            });
            Ok(())
        });
        let port = {
            let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
            l.local_addr().unwrap().port()
        };
        (authority, open, port)
    }

    async fn direct(addr: SocketAddr) -> Arc<Direct> {
        direct_with(addr, None).await
    }

    async fn direct_with(addr: SocketAddr, pgproxy: Option<RedshiftProxyOptions>) -> Arc<Direct> {
        let (authority, open, listen_port) = sign_in_stub().await;
        let opts = RedshiftOptions {
            target: RedshiftTarget::Provisioned {
                cluster_identifier: String::new(),
            },
            database: "dev".into(),
            aws: AwsTarget {
                identity: AwsIdentity::DefaultChain,
                region: String::new(),
            },
            auth: RedshiftAuth::EntraBrowser {
                host: "wh.example.com".into(),
                port: 5439,
                tenant_id: "t".into(),
                client_id: "c".into(),
                scope: "api://c/jdbc_login".into(),
                listen_port,
                pgproxy,
            },
        };
        Arc::new(
            Direct::new(&opts, open)
                .unwrap()
                .with_test_wiring(authority, addr),
        )
    }

    fn exec(max_rows: usize) -> ExecOptions {
        ExecOptions {
            max_rows,
            page_size: 2,
            ..ExecOptions::default()
        }
    }

    async fn run(
        d: &Arc<Direct>,
        sql: &[&str],
        opts: ExecOptions,
        cancel: CancellationToken,
    ) -> (Vec<QueryEvent>, End) {
        let statements: Vec<String> = sql.iter().map(|s| s.to_string()).collect();
        let (tx, mut rx) = mpsc::channel(64);
        let timing = RedshiftTiming::default();
        let runner = async {
            let end = d
                .run(&statements, "dev", &opts, &timing, &cancel, &tx)
                .await;
            drop(tx);
            end
        };
        let collect = async {
            let mut events = Vec::new();
            while let Some(e) = rx.recv().await {
                events.push(e);
            }
            events
        };
        let (end, events) = tokio::join!(runner, collect);
        (events, end)
    }

    #[tokio::test]
    async fn runs_a_script_with_typed_cells_and_reuses_a_read_only_session() {
        let (addr, seen) = redshift(|sql| {
            Some(match sql {
                "SELECT n, v, ok FROM t" => vec![
                    columns(&[
                        ("n", 20, -1),
                        ("v", 1700, ((12 << 16) | 2) + 4),
                        ("ok", 16, -1),
                    ]),
                    row(&[Some("9007199254740993"), Some("1.50"), Some("t")]),
                    row(&[Some("2"), None, Some("f")]),
                    row(&[Some("3"), Some("0.00"), None]),
                    complete("SELECT"),
                ],
                "INSERT INTO t VALUES (1)" => vec![complete("INSERT 0 1")],
                _ => vec![
                    columns(&[("?column?", 23, -1)]),
                    row(&[Some("1")]),
                    complete("SELECT"),
                ],
            })
        })
        .await;
        let d = direct(addr).await;

        let (events, end) = run(
            &d,
            &["SELECT n, v, ok FROM t"],
            exec(100),
            CancellationToken::new(),
        )
        .await;
        assert!(matches!(end, End::Finished));
        let QueryEvent::Columns { columns, .. } = &events[0] else {
            panic!("{events:?}")
        };
        assert_eq!(
            columns
                .iter()
                .map(|c| c.type_name.as_str())
                .collect::<Vec<_>>(),
            ["int8", "numeric(12,2)", "bool"]
        );
        let rows: Vec<&Vec<Cell>> = events
            .iter()
            .filter_map(|e| match e {
                QueryEvent::Rows { rows, .. } => Some(rows),
                _ => None,
            })
            .flatten()
            .collect();
        assert_eq!(rows.len(), 3);
        assert_eq!(
            serde_json::to_value(rows[0]).unwrap(),
            serde_json::json!(["9007199254740993", "1.50", true])
        );
        assert_eq!(
            serde_json::to_value(rows[1]).unwrap(),
            serde_json::json!(["2", null, false])
        );
        assert!(events.iter().any(|e| matches!(
            e,
            QueryEvent::StatementDone {
                row_count: 3,
                truncated: false,
                ..
            }
        )));

        // A second read reuses the session; the token went to Redshift once.
        run(&d, &["SELECT 1"], exec(100), CancellationToken::new()).await;
        assert_eq!(seen.lock().unwrap().sessions, 1);
        assert_eq!(seen.lock().unwrap().tokens, ["jwt-direct"]);

        // A write gets a session of its own and reports the affected rows.
        let (events, end) = run(
            &d,
            &["INSERT INTO t VALUES (1)"],
            exec(100),
            CancellationToken::new(),
        )
        .await;
        assert!(matches!(end, End::Finished));
        assert!(events.iter().any(|e| matches!(
            e,
            QueryEvent::StatementDone {
                rows_affected: Some(1),
                ..
            }
        )));
        assert_eq!(seen.lock().unwrap().sessions, 2);
    }

    #[tokio::test]
    async fn refusals_failures_caps_and_cancel() {
        let (addr, seen) = redshift(|sql| match sql {
            "SELECT pg_sleep(100)" => None,
            "SELECT * FROM missing" => Some(vec![error("relation \"missing\" does not exist")]),
            _ => Some(vec![
                columns(&[("n", 23, -1)]),
                row(&[Some("1")]),
                row(&[Some("2")]),
                row(&[Some("3")]),
                complete("SELECT"),
            ]),
        })
        .await;
        let d = direct(addr).await;

        // Refused before anything is sent: transaction control always, a write when read-only.
        let (_, end) = run(&d, &["BEGIN"], exec(10), CancellationToken::new()).await;
        assert!(matches!(
            end,
            End::Failed {
                statement_index: None,
                ..
            }
        ));
        let ro = ExecOptions {
            read_only: true,
            ..exec(10)
        };
        let (_, end) = run(&d, &["DELETE FROM t"], ro, CancellationToken::new()).await;
        assert!(matches!(
            end,
            End::Failed {
                statement_index: None,
                ..
            }
        ));
        assert!(seen.lock().unwrap().queries.is_empty());

        // A failed statement names its index and carries Redshift's reason.
        let (_, end) = run(
            &d,
            &["SELECT 1", "SELECT * FROM missing"],
            exec(10),
            CancellationToken::new(),
        )
        .await;
        let End::Failed {
            statement_index: Some(1),
            error,
        } = end
        else {
            panic!("expected the second statement to fail")
        };
        assert!(error.to_string().contains("does not exist"), "{error}");

        // The row cap truncates and cancels the statement on the server.
        let (events, end) = run(
            &d,
            &["SELECT n FROM big"],
            exec(2),
            CancellationToken::new(),
        )
        .await;
        assert!(matches!(end, End::Finished));
        assert!(events.iter().any(|e| matches!(
            e,
            QueryEvent::StatementDone {
                row_count: 2,
                truncated: true,
                ..
            }
        )));

        // Cancelling a running statement ends the run and tells the server.
        let cancel = CancellationToken::new();
        let c2 = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(100)).await;
            c2.cancel();
        });
        let (_, end) = run(&d, &["SELECT pg_sleep(100)"], exec(10), cancel).await;
        assert!(matches!(
            end,
            End::Failed {
                error: CoreError::Cancelled,
                ..
            }
        ));
        for _ in 0..50 {
            if seen.lock().unwrap().cancels >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(seen.lock().unwrap().cancels, 2);
    }

    #[tokio::test]
    async fn browses_the_catalog_and_falls_back_to_older_views() {
        let (addr, seen) = redshift(|sql| {
            Some(if sql.contains("svv_redshift_databases") {
                vec![error("relation \"svv_redshift_databases\" does not exist")]
            } else if sql.contains("pg_database") {
                vec![
                    columns(&[("datname", 19, -1)]),
                    row(&[Some("dev")]),
                    row(&[Some("sales")]),
                    complete("SELECT"),
                ]
            } else if sql.contains("svv_all_tables") {
                vec![
                    columns(&[("table_name", 1043, -1), ("table_type", 1043, -1)]),
                    row(&[Some("orders"), Some("TABLE")]),
                    row(&[Some("orders_v"), Some("VIEW")]),
                    complete("SELECT"),
                ]
            } else if sql.contains("svv_all_columns") {
                vec![
                    columns(&[("table_name", 1043, -1)]),
                    row(&[
                        Some("orders"),
                        Some("id"),
                        Some("bigint"),
                        Some("NO"),
                        None,
                        Some("64"),
                        Some("0"),
                        None,
                    ]),
                    row(&[
                        Some("orders"),
                        Some("amount"),
                        Some("numeric"),
                        Some("YES"),
                        None,
                        Some("12"),
                        Some("2"),
                        Some("0"),
                    ]),
                    row(&[
                        Some("orders"),
                        Some("note"),
                        Some("character varying"),
                        Some("YES"),
                        Some("256"),
                        None,
                        None,
                        None,
                    ]),
                    complete("SELECT"),
                ]
            } else {
                vec![
                    columns(&[("?column?", 23, -1)]),
                    row(&[Some("1")]),
                    complete("SELECT"),
                ]
            })
        })
        .await;
        let d = direct(addr).await;
        let limit = Duration::from_secs(10);

        d.ping("dev").await.unwrap();
        assert_eq!(
            d.list_databases("dev", limit).await.unwrap(),
            ["dev", "sales"]
        );

        let (tables, more) = d.list_tables("dev", "it's", 1, limit).await.unwrap();
        assert!(more);
        assert_eq!(tables.len(), 1);
        assert_eq!(
            (tables[0].name.as_str(), tables[0].kind.as_str()),
            ("orders", "TABLE")
        );
        // The schema name is a quoted literal, never spliced in as it came.
        assert!(
            seen.lock()
                .unwrap()
                .queries
                .iter()
                .any(|q| q.contains("schema_name = 'it''s'"))
        );

        let (cols, cut) = d
            .columns("dev", "public", Some("orders"), limit)
            .await
            .unwrap();
        assert!(!cut);
        let c = &cols["orders"];
        assert_eq!(
            c.iter()
                .map(|c| (c.name.as_str(), c.type_name.as_str(), c.nullable))
                .collect::<Vec<_>>(),
            [
                ("id", "bigint", false),
                ("amount", "numeric(12,2)", true),
                ("note", "character varying(256)", true)
            ]
        );
        assert_eq!(c[1].default_value.as_deref(), Some("0"));
        // Everything above went over one session.
        assert_eq!(seen.lock().unwrap().sessions, 1);
    }
    /// Through a PGProxy that checks the token itself: the token answers a password request,
    /// and Redshift's identity provider settings stay out of the startup message (the proxy
    /// would forward them to Redshift with its service account).
    #[tokio::test]
    async fn signs_in_to_a_token_checking_proxy_without_the_redshift_plugin_settings() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            let len = s.read_i32().await.unwrap() as usize;
            let mut startup = vec![0u8; len - 4];
            s.read_exact(&mut startup).await.unwrap();
            s.write_all(&auth(3)).await.unwrap();
            let (tag, token) = front(&mut s).await.unwrap();
            for m in [auth(0), ready()] {
                s.write_all(&m).await.unwrap();
            }
            let (_, _query) = front(&mut s).await.unwrap();
            for m in [
                columns(&[("?column?", 23, -1)]),
                row(&[Some("1")]),
                complete("SELECT"),
                ready(),
            ] {
                s.write_all(&m).await.unwrap();
            }
            (
                String::from_utf8_lossy(&startup[4..]).into_owned(),
                tag,
                token,
            )
        });
        let d = direct_with(
            addr,
            Some(RedshiftProxyOptions {
                token_login: true,
                ..Default::default()
            }),
        )
        .await;
        d.ping("dev").await.unwrap();
        let (startup, tag, token) = srv.await.unwrap();
        assert_eq!((tag, token.as_slice()), (b'p', b"jwt-direct\0".as_slice()));
        assert!(startup.contains("user\0vibelens\0"), "{startup:?}");
        assert!(startup.contains("database\0dev\0"));
        assert!(!startup.contains("plugin_name") && !startup.contains("idp_type"));
    }
}
