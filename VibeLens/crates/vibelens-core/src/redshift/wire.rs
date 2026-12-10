//! The small part of the Postgres wire protocol (v3) a direct Redshift connection needs:
//! startup, Redshift's identity-provider token authentication, the simple query protocol with
//! text results, and the cancel request. Private to [`super::direct`].
//!
//! Why not `tokio-postgres`: Redshift's native identity provider sign-in sends no `user` in the
//! startup message and answers authentication request 14 with the token in an `i` message
//! (`ConnectionFactoryImpl.java` of the Redshift JDBC driver). `tokio-postgres` can do neither,
//! and its extended protocol relies on catalog queries Redshift does not have.
//!
//! Everything is generic over the stream so it can be tested against an in-memory peer.

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufStream};

use super::engine::{MAX_ERROR_BYTES, bounded};
use crate::error::{CoreError, Result};

const PROTOCOL_V3: i32 = 196_608;
const SSL_REQUEST: i32 = 80_877_103;
const CANCEL_REQUEST: i32 = 80_877_102;
/// Redshift native identity provider authentication (`AUTH_REQ_IDP` in the JDBC driver).
const AUTH_IDP: i32 = 14;
/// `AuthenticationCleartextPassword`: how a capitec/pg-proxy with `OIDC_AUTH` asks for the token.
const AUTH_CLEARTEXT: i32 = 3;

/// How the endpoint is expected to ask for the access token.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Login {
    /// Redshift itself (or a proxy passing it through): request 14, answered with an `i` message.
    IdentityProvider,
    /// A proxy that validates the token: a cleartext password request, answered with `p`.
    TokenAsPassword,
}

impl Login {
    fn request_code(self) -> i32 {
        match self {
            Login::IdentityProvider => AUTH_IDP,
            Login::TokenAsPassword => AUTH_CLEARTEXT,
        }
    }
    fn answer_tag(self) -> u8 {
        match self {
            Login::IdentityProvider => b'i',
            Login::TokenAsPassword => b'p',
        }
    }
}
/// Largest backend message accepted. A row holds at most 1600 columns of at most 16 MB (SUPER),
/// but nothing sane comes near this; a larger length is a broken or hostile peer.
const MAX_MESSAGE_BYTES: usize = 256 * 1024 * 1024;
/// Most columns Redshift allows in a result.
const MAX_COLUMNS: usize = 1600;

/// One result column, as `RowDescription` describes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Field {
    pub name: String,
    pub type_oid: u32,
    pub type_modifier: i32,
}

/// What a running query yields, in order: `Columns`, `Row`*, `Complete`, then `Ready`. A failed
/// statement yields `Error` and then `Ready`; the connection stays usable.
#[derive(Debug, PartialEq)]
pub(super) enum Item {
    Columns(Vec<Field>),
    /// Text-format values; `None` is NULL.
    Row(Vec<Option<String>>),
    /// The command tag, e.g. `SELECT`, `INSERT 0 3`.
    Complete(String),
    /// The server's error text, bounded.
    Error(String),
    Ready,
}

/// What identifies a session to the server's cancel endpoint.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct CancelKey {
    pub process_id: i32,
    pub secret_key: i32,
}

pub(super) struct Conn<S> {
    stream: BufStream<S>,
    cancel_key: Option<CancelKey>,
}

fn io(what: &str, e: std::io::Error) -> CoreError {
    CoreError::Database(format!("the Redshift connection failed while {what}: {e}"))
}

fn protocol(what: &str) -> CoreError {
    CoreError::Database(format!(
        "the Redshift endpoint sent something unexpected ({what})"
    ))
}

/// Asks the server to switch to TLS. `Ok(true)` when it agreed; the caller then runs the TLS
/// handshake on the same stream.
pub(super) async fn request_tls<S>(stream: &mut S) -> Result<bool>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let mut msg = Vec::with_capacity(8);
    msg.extend_from_slice(&8i32.to_be_bytes());
    msg.extend_from_slice(&SSL_REQUEST.to_be_bytes());
    stream
        .write_all(&msg)
        .await
        .map_err(|e| io("asking for TLS", e))?;
    stream.flush().await.map_err(|e| io("asking for TLS", e))?;
    let mut answer = [0u8; 1];
    stream
        .read_exact(&mut answer)
        .await
        .map_err(|e| io("asking for TLS", e))?;
    Ok(answer[0] == b'S')
}

/// Sends a cancel request for `key` on a fresh connection (already TLS when the server needs
/// it). The server answers nothing and closes.
pub(super) async fn send_cancel<S>(stream: &mut S, key: CancelKey) -> Result<()>
where
    S: AsyncWrite + Unpin,
{
    let mut msg = Vec::with_capacity(16);
    msg.extend_from_slice(&16i32.to_be_bytes());
    msg.extend_from_slice(&CANCEL_REQUEST.to_be_bytes());
    msg.extend_from_slice(&key.process_id.to_be_bytes());
    msg.extend_from_slice(&key.secret_key.to_be_bytes());
    stream
        .write_all(&msg)
        .await
        .map_err(|e| io("cancelling", e))?;
    stream.flush().await.map_err(|e| io("cancelling", e))
}

impl<S> Conn<S>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    /// Starts a session: sends `params`, answers the authentication request `login` expects
    /// with `token`, and reads up to the first `ReadyForQuery`. A refused sign-in is
    /// `CoreError::Auth` with the server's reason.
    pub(super) async fn start(
        stream: S,
        params: &[(&str, &str)],
        token: &str,
        login: Login,
    ) -> Result<Self> {
        let mut conn = Conn {
            stream: BufStream::new(stream),
            cancel_key: None,
        };
        let mut body = Vec::new();
        body.extend_from_slice(&PROTOCOL_V3.to_be_bytes());
        for (k, v) in params {
            if k.contains('\0') || v.contains('\0') {
                return Err(CoreError::Invalid(
                    "a connection setting contains a NUL character".into(),
                ));
            }
            body.extend_from_slice(k.as_bytes());
            body.push(0);
            body.extend_from_slice(v.as_bytes());
            body.push(0);
        }
        body.push(0);
        let mut msg = Vec::with_capacity(body.len() + 4);
        msg.extend_from_slice(&frame_len(body.len())?.to_be_bytes());
        msg.extend_from_slice(&body);
        conn.write(&msg, "starting the session").await?;

        let mut token_sent = false;
        loop {
            let (tag, payload) = conn.read_message("signing in").await?;
            match tag {
                b'R' => match be_i32(&payload, 0)? {
                    0 => {}
                    code @ (AUTH_IDP | AUTH_CLEARTEXT)
                        if !token_sent && code == login.request_code() =>
                    {
                        if token.contains('\0') {
                            return Err(CoreError::Auth("the sign-in token is malformed".into()));
                        }
                        let mut m = Vec::with_capacity(token.len() + 6);
                        m.push(login.answer_tag());
                        m.extend_from_slice(&frame_len(token.len() + 1)?.to_be_bytes());
                        m.extend_from_slice(token.as_bytes());
                        m.push(0);
                        conn.write(&m, "signing in").await?;
                        token_sent = true;
                    }
                    code if token_sent && code == login.request_code() => {
                        return Err(protocol("the token was asked for twice"));
                    }
                    AUTH_CLEARTEXT | 5 | 10 | 13 => {
                        return Err(CoreError::Auth(
                            match login {
                                Login::IdentityProvider => {
                                    "the endpoint asked for a password instead of an identity \
                                 provider token. Check that the cluster or workgroup has this \
                                 Microsoft Entra application registered as an identity provider. \
                                 If the endpoint is a PGProxy that checks the token itself, turn \
                                 on \"The proxy checks the token\" in the connection"
                                }
                                Login::TokenAsPassword => {
                                    "the proxy asked for a database password, not a token: token \
                                 sign-in (OIDC_AUTH) does not seem to be enabled on it. Turn off \
                                 \"The proxy checks the token\" if it passes Redshift's own \
                                 sign-in through"
                                }
                            }
                            .into(),
                        ));
                    }
                    AUTH_IDP => {
                        return Err(CoreError::Auth(
                            "the endpoint asked for a Redshift identity provider token, but this \
                             connection is set up for a PGProxy that checks the token itself. \
                             Turn off \"The proxy checks the token\""
                                .into(),
                        ));
                    }
                    other => {
                        return Err(CoreError::Auth(format!(
                            "the Redshift endpoint asked for an authentication method VibeLens \
                             does not support (code {other})"
                        )));
                    }
                },
                b'E' => return Err(CoreError::Auth(error_text(&payload))),
                b'K' => {
                    conn.cancel_key = Some(CancelKey {
                        process_id: be_i32(&payload, 0)?,
                        secret_key: be_i32(&payload, 4)?,
                    });
                }
                b'Z' => return Ok(conn),
                // ParameterStatus, NoticeResponse and anything newer: nothing to act on.
                _ => {}
            }
        }
    }

    pub(super) fn cancel_key(&self) -> Option<CancelKey> {
        self.cancel_key
    }

    /// Sends one statement with the simple query protocol. Read the answer with [`next`](Self::next)
    /// until [`Item::Ready`]; a connection dropped before that must not be reused.
    pub(super) async fn send_query(&mut self, sql: &str) -> Result<()> {
        if sql.contains('\0') {
            return Err(CoreError::Invalid(
                "the statement contains a NUL character".into(),
            ));
        }
        let mut msg = Vec::with_capacity(sql.len() + 6);
        msg.push(b'Q');
        msg.extend_from_slice(&frame_len(sql.len() + 1)?.to_be_bytes());
        msg.extend_from_slice(sql.as_bytes());
        msg.push(0);
        self.write(&msg, "sending the statement").await
    }

    /// The next thing the running query produced. Not cancel-safe: a caller that stops waiting
    /// must drop the connection.
    pub(super) async fn next(&mut self) -> Result<Item> {
        loop {
            let (tag, payload) = self.read_message("reading the result").await?;
            match tag {
                b'T' => return Ok(Item::Columns(row_description(&payload)?)),
                b'D' => return Ok(Item::Row(data_row(&payload)?)),
                b'C' => return Ok(Item::Complete(cstr(&payload, &mut 0)?)),
                b'E' => return Ok(Item::Error(error_text(&payload))),
                b'Z' => return Ok(Item::Ready),
                // EmptyQueryResponse, notices, parameter changes, notifications.
                _ => {}
            }
        }
    }

    /// Tells the server the session is over. Best effort.
    pub(super) async fn terminate(mut self) {
        let _ = self.stream.write_all(&[b'X', 0, 0, 0, 4]).await;
        let _ = self.stream.flush().await;
    }

    async fn write(&mut self, msg: &[u8], what: &str) -> Result<()> {
        self.stream.write_all(msg).await.map_err(|e| io(what, e))?;
        self.stream.flush().await.map_err(|e| io(what, e))
    }

    async fn read_message(&mut self, what: &str) -> Result<(u8, Vec<u8>)> {
        let mut head = [0u8; 5];
        self.stream
            .read_exact(&mut head)
            .await
            .map_err(|e| io(what, e))?;
        let len = i32::from_be_bytes([head[1], head[2], head[3], head[4]]);
        let len = usize::try_from(len)
            .ok()
            .and_then(|l| l.checked_sub(4))
            .filter(|l| *l <= MAX_MESSAGE_BYTES)
            .ok_or_else(|| protocol("a message with an impossible length"))?;
        let mut payload = vec![0u8; len];
        self.stream
            .read_exact(&mut payload)
            .await
            .map_err(|e| io(what, e))?;
        Ok((head[0], payload))
    }
}

fn frame_len(body: usize) -> Result<i32> {
    i32::try_from(body + 4).map_err(|_| CoreError::Invalid("the statement is too large".into()))
}

fn be_i32(b: &[u8], at: usize) -> Result<i32> {
    b.get(at..at + 4)
        .map(|s| i32::from_be_bytes([s[0], s[1], s[2], s[3]]))
        .ok_or_else(|| protocol("a truncated message"))
}

fn be_i16(b: &[u8], at: usize) -> Result<i16> {
    b.get(at..at + 2)
        .map(|s| i16::from_be_bytes([s[0], s[1]]))
        .ok_or_else(|| protocol("a truncated message"))
}

/// The NUL-terminated string at `*at`; moves `*at` past it.
fn cstr(b: &[u8], at: &mut usize) -> Result<String> {
    let rest = b
        .get(*at..)
        .ok_or_else(|| protocol("a truncated message"))?;
    let end = rest
        .iter()
        .position(|c| *c == 0)
        .ok_or_else(|| protocol("an unterminated string"))?;
    let s = String::from_utf8_lossy(&rest[..end]).into_owned();
    *at += end + 1;
    Ok(s)
}

fn row_description(b: &[u8]) -> Result<Vec<Field>> {
    let n = usize::try_from(be_i16(b, 0)?).map_err(|_| protocol("a negative column count"))?;
    if n > MAX_COLUMNS {
        return Err(protocol("too many columns"));
    }
    let mut at = 2;
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        let name = cstr(b, &mut at)?;
        // table oid (4), attribute number (2), type oid (4), type size (2), modifier (4), format (2)
        let type_oid = be_i32(b, at + 6)? as u32;
        let type_modifier = be_i32(b, at + 12)?;
        if be_i16(b, at + 16)? != 0 {
            return Err(protocol("a binary result column"));
        }
        at += 18;
        out.push(Field {
            name,
            type_oid,
            type_modifier,
        });
    }
    Ok(out)
}

fn data_row(b: &[u8]) -> Result<Vec<Option<String>>> {
    let n = usize::try_from(be_i16(b, 0)?).map_err(|_| protocol("a negative column count"))?;
    if n > MAX_COLUMNS {
        return Err(protocol("too many columns"));
    }
    let mut at = 2;
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        let len = be_i32(b, at)?;
        at += 4;
        if len < 0 {
            out.push(None);
            continue;
        }
        let len = len as usize;
        let v = b
            .get(at..at + len)
            .ok_or_else(|| protocol("a truncated row"))?;
        out.push(Some(String::from_utf8_lossy(v).into_owned()));
        at += len;
    }
    Ok(out)
}

/// `ERROR: message` plus detail and hint when the server gave them, bounded.
fn error_text(b: &[u8]) -> String {
    let (mut severity, mut message, mut detail, mut hint) = (None, None, None, None);
    let mut at = 0;
    while let Some(code) = b.get(at).copied().filter(|c| *c != 0) {
        at += 1;
        let Ok(value) = cstr(b, &mut at) else { break };
        match code {
            b'S' => severity = Some(value),
            b'M' => message = Some(value),
            b'D' => detail = Some(value),
            b'H' => hint = Some(value),
            _ => {}
        }
    }
    let mut text = format!(
        "{}: {}",
        severity.as_deref().unwrap_or("ERROR"),
        message.as_deref().unwrap_or("no reason given")
    );
    for (label, v) in [("Detail", detail), ("Hint", hint)] {
        if let Some(v) = v.filter(|v| !v.trim().is_empty()) {
            text.push_str(&format!("\n{label}: {}", v.trim()));
        }
    }
    bounded(&text, MAX_ERROR_BYTES)
}

#[cfg(test)]
pub(super) mod testing {
    //! Builders for backend messages, for the scripted servers in this module's tests and in
    //! `direct`'s.

    pub fn msg(tag: u8, payload: &[u8]) -> Vec<u8> {
        let mut m = vec![tag];
        m.extend_from_slice(&((payload.len() + 4) as i32).to_be_bytes());
        m.extend_from_slice(payload);
        m
    }
    pub fn auth(code: i32) -> Vec<u8> {
        msg(b'R', &code.to_be_bytes())
    }
    pub fn ready() -> Vec<u8> {
        msg(b'Z', b"I")
    }
    pub fn key(pid: i32, secret: i32) -> Vec<u8> {
        let mut p = pid.to_be_bytes().to_vec();
        p.extend_from_slice(&secret.to_be_bytes());
        msg(b'K', &p)
    }
    pub fn error(message: &str) -> Vec<u8> {
        let mut p = b"SERROR\0C42601\0M".to_vec();
        p.extend_from_slice(message.as_bytes());
        p.extend_from_slice(b"\0\0");
        msg(b'E', &p)
    }
    pub fn columns(cols: &[(&str, u32, i32)]) -> Vec<u8> {
        let mut p = (cols.len() as i16).to_be_bytes().to_vec();
        for (name, oid, typmod) in cols {
            p.extend_from_slice(name.as_bytes());
            p.push(0);
            p.extend_from_slice(&0i32.to_be_bytes());
            p.extend_from_slice(&0i16.to_be_bytes());
            p.extend_from_slice(&oid.to_be_bytes());
            p.extend_from_slice(&(-1i16).to_be_bytes());
            p.extend_from_slice(&typmod.to_be_bytes());
            p.extend_from_slice(&0i16.to_be_bytes());
        }
        msg(b'T', &p)
    }
    pub fn row(values: &[Option<&str>]) -> Vec<u8> {
        let mut p = (values.len() as i16).to_be_bytes().to_vec();
        for v in values {
            match v {
                None => p.extend_from_slice(&(-1i32).to_be_bytes()),
                Some(s) => {
                    p.extend_from_slice(&(s.len() as i32).to_be_bytes());
                    p.extend_from_slice(s.as_bytes());
                }
            }
        }
        msg(b'D', &p)
    }
    pub fn complete(tag: &str) -> Vec<u8> {
        let mut p = tag.as_bytes().to_vec();
        p.push(0);
        msg(b'C', &p)
    }
}

#[cfg(test)]
mod tests {
    use super::testing::*;
    use super::*;
    use tokio::io::DuplexStream;

    /// Reads the startup message and returns its parameters.
    async fn read_startup(s: &mut DuplexStream) -> Vec<(String, String)> {
        let len = s.read_i32().await.unwrap() as usize;
        let mut body = vec![0u8; len - 4];
        s.read_exact(&mut body).await.unwrap();
        assert_eq!(be_i32(&body, 0).unwrap(), PROTOCOL_V3);
        let mut at = 4;
        let mut out = Vec::new();
        while body[at] != 0 {
            let k = cstr(&body, &mut at).unwrap();
            let v = cstr(&body, &mut at).unwrap();
            out.push((k, v));
        }
        out
    }

    /// Reads one frontend message: tag and payload.
    async fn read_front(s: &mut DuplexStream) -> (u8, Vec<u8>) {
        let tag = s.read_u8().await.unwrap();
        let len = s.read_i32().await.unwrap() as usize;
        let mut body = vec![0u8; len - 4];
        s.read_exact(&mut body).await.unwrap();
        (tag, body)
    }

    /// The handshake the JDBC driver performs: no `user`, `idp_type` in the startup message, and
    /// the token in an `i` message when the server sends authentication request 14.
    #[tokio::test]
    async fn signs_in_with_the_token_and_runs_a_query() {
        let (client, mut server) = tokio::io::duplex(64 * 1024);
        let srv = tokio::spawn(async move {
            let params = read_startup(&mut server).await;
            server.write_all(&auth(14)).await.unwrap();
            let (tag, body) = read_front(&mut server).await;
            assert_eq!(tag, b'i');
            assert_eq!(body, b"the-token\0");
            server.write_all(&auth(0)).await.unwrap();
            server
                .write_all(&msg(b'S', b"server_version\x008.0.2\0"))
                .await
                .unwrap();
            server.write_all(&key(7, 99)).await.unwrap();
            server.write_all(&ready()).await.unwrap();

            let (tag, body) = read_front(&mut server).await;
            assert_eq!((tag, body.as_slice()), (b'Q', b"SELECT 1\0".as_slice()));
            server
                .write_all(&columns(&[("n", 23, -1), ("s", 1043, 260)]))
                .await
                .unwrap();
            server.write_all(&row(&[Some("1"), None])).await.unwrap();
            server.write_all(&complete("SELECT")).await.unwrap();
            server.write_all(&ready()).await.unwrap();

            let (tag, _) = read_front(&mut server).await;
            assert_eq!(tag, b'Q');
            server
                .write_all(&error("syntax error at or near \"x\""))
                .await
                .unwrap();
            server.write_all(&ready()).await.unwrap();
            params
        });

        let mut conn = Conn::start(
            client,
            &[("database", "dev"), ("idp_type", "AzureAD")],
            "the-token",
            Login::IdentityProvider,
        )
        .await
        .unwrap();
        assert_eq!(
            conn.cancel_key(),
            Some(CancelKey {
                process_id: 7,
                secret_key: 99
            })
        );
        conn.send_query("SELECT 1").await.unwrap();
        assert_eq!(
            conn.next().await.unwrap(),
            Item::Columns(vec![
                Field {
                    name: "n".into(),
                    type_oid: 23,
                    type_modifier: -1
                },
                Field {
                    name: "s".into(),
                    type_oid: 1043,
                    type_modifier: 260
                },
            ])
        );
        assert_eq!(
            conn.next().await.unwrap(),
            Item::Row(vec![Some("1".into()), None])
        );
        assert_eq!(conn.next().await.unwrap(), Item::Complete("SELECT".into()));
        assert_eq!(conn.next().await.unwrap(), Item::Ready);

        // A failed statement reports the error and leaves the connection ready.
        conn.send_query("x").await.unwrap();
        let Item::Error(e) = conn.next().await.unwrap() else {
            panic!("expected an error")
        };
        assert_eq!(e, "ERROR: syntax error at or near \"x\"");
        assert_eq!(conn.next().await.unwrap(), Item::Ready);

        let params = srv.await.unwrap();
        assert!(params.contains(&("idp_type".into(), "AzureAD".into())));
        assert!(params.iter().all(|(k, _)| k != "user"));
    }

    #[tokio::test]
    async fn a_refused_sign_in_is_an_auth_error_with_the_reason() {
        let (client, mut server) = tokio::io::duplex(4096);
        tokio::spawn(async move {
            read_startup(&mut server).await;
            server.write_all(&auth(14)).await.unwrap();
            read_front(&mut server).await;
            server
                .write_all(&error("Azure JWT token is not valid"))
                .await
                .unwrap();
        });
        let err = Conn::start(
            client,
            &[("database", "dev")],
            "secret-token",
            Login::IdentityProvider,
        )
        .await
        .err()
        .unwrap();
        let CoreError::Auth(m) = &err else {
            panic!("{err:?}")
        };
        assert!(m.contains("Azure JWT token is not valid"));
        assert!(!m.contains("secret-token"));
    }

    /// A PGProxy that checks the token itself asks for it as a cleartext password.
    #[tokio::test]
    async fn sends_the_token_as_a_password_only_when_set_up_for_it() {
        let (client, mut server) = tokio::io::duplex(4096);
        let srv = tokio::spawn(async move {
            read_startup(&mut server).await;
            server.write_all(&auth(3)).await.unwrap();
            let (tag, body) = read_front(&mut server).await;
            for m in [auth(0), ready()] {
                server.write_all(&m).await.unwrap();
            }
            (tag, body)
        });
        Conn::start(
            client,
            &[("user", "vibelens")],
            "jwt",
            Login::TokenAsPassword,
        )
        .await
        .unwrap();
        let (tag, body) = srv.await.unwrap();
        assert_eq!((tag, body.as_slice()), (b'p', b"jwt\0".as_slice()));

        // Not set up for it: the token is not sent, and the message names the setting.
        let (client, mut server) = tokio::io::duplex(4096);
        let srv = tokio::spawn(async move {
            read_startup(&mut server).await;
            server.write_all(&auth(3)).await.unwrap();
            let mut rest = Vec::new();
            let _ = server.read_to_end(&mut rest).await;
            rest
        });
        let err = Conn::start(client, &[], "jwt", Login::IdentityProvider)
            .await
            .err()
            .unwrap();
        assert!(
            matches!(&err, CoreError::Auth(m) if m.contains("The proxy checks the token")),
            "{err:?}"
        );
        assert!(srv.await.unwrap().is_empty());

        // Set up for it, but the endpoint is Redshift itself.
        let (client, mut server) = tokio::io::duplex(4096);
        tokio::spawn(async move {
            read_startup(&mut server).await;
            server.write_all(&auth(14)).await.unwrap();
            let mut b = [0u8; 1];
            let _ = server.read(&mut b).await;
        });
        let err = Conn::start(client, &[], "jwt", Login::TokenAsPassword)
            .await
            .err()
            .unwrap();
        assert!(
            matches!(&err, CoreError::Auth(m) if m.contains("Turn off")),
            "{err:?}"
        );
    }

    #[tokio::test]
    async fn a_password_request_explains_the_identity_provider_is_missing() {
        let (client, mut server) = tokio::io::duplex(4096);
        tokio::spawn(async move {
            read_startup(&mut server).await;
            server.write_all(&auth(5)).await.unwrap();
            // Keep the stream open until the client has answered.
            let mut b = [0u8; 1];
            let _ = server.read(&mut b).await;
        });
        let err = Conn::start(client, &[], "t", Login::IdentityProvider)
            .await
            .err()
            .unwrap();
        assert!(
            matches!(&err, CoreError::Auth(m) if m.contains("identity provider")),
            "{err:?}"
        );
    }

    #[tokio::test]
    async fn impossible_lengths_and_binary_columns_are_refused() {
        let (client, mut server) = tokio::io::duplex(4096);
        tokio::spawn(async move {
            read_startup(&mut server).await;
            server
                .write_all(&[b'R', 0x7f, 0xff, 0xff, 0xff])
                .await
                .unwrap();
        });
        assert!(
            Conn::start(client, &[], "t", Login::IdentityProvider)
                .await
                .is_err()
        );

        let mut binary = columns(&[("n", 23, -1)]);
        let last = binary.len() - 1;
        binary[last] = 1;
        assert!(row_description(&binary[5..]).is_err());
        assert!(data_row(&[0, 1, 0, 0, 0, 9, b'x']).is_err());
    }

    #[tokio::test]
    async fn tls_and_cancel_requests() {
        let (mut client, mut server) = tokio::io::duplex(64);
        tokio::spawn(async move {
            let mut b = [0u8; 8];
            server.read_exact(&mut b).await.unwrap();
            assert_eq!(b, [0, 0, 0, 8, 4, 210, 22, 47]);
            server.write_all(b"S").await.unwrap();
            let mut c = [0u8; 16];
            server.read_exact(&mut c).await.unwrap();
            assert_eq!(&c[..8], [0, 0, 0, 16, 4, 210, 22, 46]);
            assert_eq!(&c[8..], [0, 0, 0, 7, 0, 0, 0, 99]);
        });
        assert!(request_tls(&mut client).await.unwrap());
        send_cancel(
            &mut client,
            CancelKey {
                process_id: 7,
                secret_key: 99,
            },
        )
        .await
        .unwrap();
    }
}
