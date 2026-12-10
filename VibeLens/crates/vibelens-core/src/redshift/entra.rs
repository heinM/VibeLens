//! Microsoft Entra ID sign-in in the browser, for a direct Redshift connection.
//!
//! The same OAuth 2.0 authorization code flow as the Redshift JDBC driver's
//! `BrowserAzureOAuth2CredentialsProvider`, so an Entra application registered for that driver
//! works unchanged: the browser is sent to the tenant's `authorize` endpoint, Entra posts the
//! code back to `http://localhost:<listen_port>/redshift/`, and the code is exchanged for an
//! access token, which Redshift accepts as the sign-in. PKCE is added on top of what the driver
//! does, so a code another local process got hold of cannot be redeemed.
//!
//! * The token lives in memory only, shared by every connection that uses the same application
//!   and the same Redshift endpoint (a test and the connect after it open the browser once),
//!   until shortly before it expires.
//! * Sign-ins are serialised: the redirect port can be listened on by one at a time.
//! * Neither the code nor the token is ever logged or put in an error.

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use secrecy::{ExposeSecret, SecretString};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use zeroize::Zeroizing;

use super::engine::bounded;
use crate::error::{CoreError, Result};

/// Opens a URL in the user's browser. Supplied by the application shell.
pub type UrlOpener = Arc<dyn Fn(&str) -> Result<()> + Send + Sync>;

/// Microsoft's public-cloud sign-in endpoint.
pub(super) const AUTHORITY: &str = "https://login.microsoftonline.com";
/// How long the user has to finish in the browser. Below the connection test's own limit.
pub(super) const SIGN_IN_WAIT: Duration = Duration::from_secs(100);
/// A token this close to expiry is not used for a new connection.
const EXPIRY_MARGIN: Duration = Duration::from_secs(120);
const REDIRECT_PATH: &str = "/redshift/";
const MAX_REQUEST_HEAD: usize = 16 * 1024;
const MAX_REQUEST_BODY: usize = 64 * 1024;
const MAX_TOKEN_RESPONSE: usize = 256 * 1024;
/// Error text from Entra shown to the user is cut to this.
const MAX_IDP_ERROR: usize = 1024;

/// The Entra application to sign in to, and the endpoint the token is for. The endpoint is
/// part of the token cache's key, so a token is never handed to a host it was not got for.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) struct EntraApp {
    pub tenant_id: String,
    pub client_id: String,
    pub scope: String,
    pub listen_port: u16,
    pub host: String,
    pub port: u16,
}

#[derive(Clone)]
struct Token {
    secret: SecretString,
    expires_at: Instant,
}

/// Tokens by (authority, application and endpoint). Holding the lock is also what serialises sign-ins.
fn tokens() -> &'static tokio::sync::Mutex<HashMap<(String, EntraApp), Token>> {
    static TOKENS: OnceLock<tokio::sync::Mutex<HashMap<(String, EntraApp), Token>>> =
        OnceLock::new();
    TOKENS.get_or_init(Default::default)
}

/// A usable access token for `app`: the remembered one, or a new browser sign-in.
pub(super) async fn access_token(
    app: &EntraApp,
    authority: &str,
    http: &reqwest::Client,
    open: &UrlOpener,
) -> Result<SecretString> {
    let key = (authority.to_string(), app.clone());
    let mut cache = tokens().lock().await;
    if let Some(t) = cache.get(&key) {
        if t.expires_at > Instant::now() + EXPIRY_MARGIN {
            return Ok(t.secret.clone());
        }
        cache.remove(&key);
    }
    let token = sign_in(app, authority, http, open, SIGN_IN_WAIT).await?;
    let secret = token.secret.clone();
    cache.insert(key, token);
    Ok(secret)
}

/// Drops the remembered token for `app`, so the next connection signs in again. Called when
/// Redshift refuses a token.
pub(super) async fn forget(app: &EntraApp, authority: &str) {
    tokens()
        .lock()
        .await
        .remove(&(authority.to_string(), app.clone()));
}

fn auth_err(m: impl Into<String>) -> CoreError {
    CoreError::Auth(m.into())
}

fn random_token() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

/// One browser sign-in: listen, open the browser, wait for the code, exchange it.
async fn sign_in(
    app: &EntraApp,
    authority: &str,
    http: &reqwest::Client,
    open: &UrlOpener,
    wait: Duration,
) -> Result<Token> {
    let listener = TcpListener::bind(("127.0.0.1", app.listen_port))
        .await
        .map_err(|e| {
            auth_err(format!(
                "cannot listen on localhost port {} for the Microsoft sign-in to come back to \
                 ({e}). Another application may be signing in on that port; close it or wait \
                 and try again",
                app.listen_port
            ))
        })?;
    // Browsers may resolve `localhost` to the IPv6 loopback first, so another process
    // listening there would get the code. A machine without IPv6 loopback goes on with IPv4.
    let listener6 = match TcpListener::bind(("::1", app.listen_port)).await {
        Ok(l) => Some(l),
        Err(e) if ipv6_taken(&e) => {
            return Err(auth_err(format!(
                "cannot listen on localhost port {} for the Microsoft sign-in to come back to: \
                 another application is listening on it (IPv6, [::1]). Close it or choose \
                 another port",
                app.listen_port
            )));
        }
        Err(e) => {
            tracing::debug!(error = %e, "no IPv6 loopback for the Microsoft sign-in");
            None
        }
    };

    let redirect_uri = format!("http://localhost:{}{REDIRECT_PATH}", app.listen_port);
    let scope = format!("openid {}", app.scope.trim());
    let state = random_token();
    let verifier = Zeroizing::new(random_token());
    let challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .encode(Sha256::digest(verifier.as_bytes()));

    let tenant = app.tenant_id.trim();
    let mut authorize = url::Url::parse(&format!("{authority}/{tenant}/oauth2/v2.0/authorize"))
        .map_err(|_| CoreError::Invalid("the Entra tenant does not form a valid URL".into()))?;
    authorize
        .query_pairs_mut()
        .append_pair("scope", &scope)
        .append_pair("response_type", "code")
        .append_pair("response_mode", "form_post")
        .append_pair("client_id", app.client_id.trim())
        .append_pair("redirect_uri", &redirect_uri)
        .append_pair("state", &state)
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256");
    open(authorize.as_str())?;

    let code = match tokio::time::timeout(
        wait,
        wait_for_code(&listener, listener6.as_ref(), &state),
    )
    .await
    {
        Ok(r) => r?,
        Err(_) => {
            return Err(CoreError::Timeout(format!(
                "the Microsoft sign-in was not finished in the browser within {} s",
                wait.as_secs()
            )));
        }
    };
    drop((listener, listener6));

    let token_url = format!("{authority}/{tenant}/oauth2/v2.0/token");
    // Holds the code and the verifier: wiped when reqwest drops the body. (Copies made in
    // hyper's or rustls's buffers are out of reach.)
    let form = Zeroizing::new(
        url::form_urlencoded::Serializer::new(String::new())
            .append_pair("grant_type", "authorization_code")
            .append_pair("code", code.expose_secret())
            .append_pair("client_id", app.client_id.trim())
            .append_pair("redirect_uri", &redirect_uri)
            .append_pair("scope", &scope)
            .append_pair("code_verifier", &verifier)
            .finish()
            .into_bytes(),
    );
    drop((code, verifier));
    let resp = http
        .post(&token_url)
        .header("content-type", "application/x-www-form-urlencoded")
        .header("accept", "application/json")
        .body(bytes::Bytes::from_owner(form))
        .send()
        .await
        // The request holds the code: report only what kind of failure it was.
        .map_err(|e| {
            auth_err(format!(
                "could not reach Microsoft Entra to finish the sign-in ({})",
                if e.is_timeout() {
                    "timed out"
                } else if e.is_connect() {
                    "connection failed"
                } else {
                    "request failed"
                }
            ))
        })?;
    let status = resp.status();
    let body = Zeroizing::new(read_bounded(resp).await?);
    let mut json: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
    if !status.is_success() {
        return Err(auth_err(format!(
            "Microsoft Entra refused the sign-in: {}",
            idp_error(
                json.get("error").and_then(|v| v.as_str()),
                json.get("error_description").and_then(|v| v.as_str()),
            )
            .unwrap_or_else(|| format!("HTTP {}", status.as_u16()))
        )));
    }
    // Taken out of the JSON so that the only copy left is the `SecretString`.
    let access = match json.get_mut("access_token") {
        Some(serde_json::Value::String(t)) => std::mem::take(t),
        _ => String::new(),
    };
    if access.is_empty() || access.contains('\0') {
        return Err(auth_err("Microsoft Entra returned no access token"));
    }
    // `expires_in` is a number, but some gateways quote it.
    let lifetime = json
        .get("expires_in")
        .and_then(|v| v.as_u64().or_else(|| v.as_str()?.trim().parse().ok()))
        .unwrap_or(300);
    Ok(Token {
        secret: SecretString::from(access),
        expires_at: Instant::now() + Duration::from_secs(lifetime),
    })
}

async fn read_bounded(mut resp: reqwest::Response) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|_| auth_err("the answer from Microsoft Entra was cut off"))?
    {
        if out.len() + chunk.len() > MAX_TOKEN_RESPONSE {
            return Err(auth_err("the answer from Microsoft Entra was too large"));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

/// Binding `[::1]` failed because something else listens there, as opposed to the machine
/// having no IPv6 loopback (address not available, family not supported).
fn ipv6_taken(e: &std::io::Error) -> bool {
    e.kind() == std::io::ErrorKind::AddrInUse
}

/// `code: description`, bounded and on one line. Entra's descriptions name the problem
/// (`AADSTS50011: The redirect URI ... does not match`), and hold no secret.
fn idp_error(code: Option<&str>, description: Option<&str>) -> Option<String> {
    let clean = |s: &str| {
        let line: String = s
            .chars()
            .map(|c| if c.is_control() { ' ' } else { c })
            .collect();
        bounded(line.trim(), MAX_IDP_ERROR)
    };
    match (code.map(clean), description.map(clean)) {
        (Some(c), Some(d)) if !d.is_empty() => Some(format!("{c}: {d}")),
        (Some(c), _) if !c.is_empty() => Some(c),
        (_, Some(d)) if !d.is_empty() => Some(d),
        _ => None,
    }
}

/// Serves the redirect until a request carries this sign-in's `state`. Anything else (a
/// favicon request, a stray or forged post) is answered and ignored.
async fn wait_for_code(
    listener: &TcpListener,
    listener6: Option<&TcpListener>,
    state: &str,
) -> Result<SecretString> {
    loop {
        let accepted = match listener6 {
            Some(l6) => tokio::select! {
                a = listener.accept() => a,
                a = l6.accept() => a,
            },
            None => listener.accept().await,
        };
        let Ok((mut stream, _)) = accepted else {
            continue;
        };
        let served = tokio::time::timeout(Duration::from_secs(10), serve(&mut stream, state)).await;
        // Anything else was not ours, unreadable or too slow: keep waiting for the real one.
        if let Ok(Some(outcome)) = served {
            return outcome;
        }
    }
}

/// Handles one request. `Some` when it settled the sign-in either way.
async fn serve(stream: &mut TcpStream, state: &str) -> Option<Result<SecretString>> {
    let Some((method, target, body)) = read_request(stream).await else {
        respond(stream, 400, "Bad request", "The request could not be read.").await;
        return None;
    };
    let (path, query) = target.split_once('?').unwrap_or((target.as_str(), ""));
    if path.trim_end_matches('/') != REDIRECT_PATH.trim_end_matches('/') {
        respond(stream, 404, "Not found", "Nothing here.").await;
        return None;
    }
    let raw = if method == "POST" {
        body.as_slice()
    } else {
        query.as_bytes()
    };
    // The values include the code: wiped on drop.
    let params: HashMap<String, Zeroizing<String>> = url::form_urlencoded::parse(raw)
        .map(|(k, v)| (k.into_owned(), Zeroizing::new(v.into_owned())))
        .collect();
    let param = |k: &str| params.get(k).map(|v| v.as_str());
    if param("state") != Some(state) {
        respond(
            stream,
            400,
            "Sign-in not recognised",
            "This response does not belong to the sign-in VibeLens is waiting for.",
        )
        .await;
        return None;
    }
    if let Some(code) = param("code").filter(|c| !c.is_empty()) {
        respond(
            stream,
            200,
            "Signed in",
            "VibeLens has your sign-in. You can close this tab.",
        )
        .await;
        return Some(Ok(SecretString::from(code.to_string())));
    }
    respond(
        stream,
        200,
        "Sign-in failed",
        "Microsoft Entra did not sign you in. VibeLens shows the reason.",
    )
    .await;
    let reason = idp_error(param("error"), param("error_description"))
        .unwrap_or_else(|| "no authorization code was returned".into());
    Some(Err(auth_err(format!(
        "Microsoft Entra did not sign you in: {reason}"
    ))))
}

/// Method, request target and body of one HTTP/1.1 request, within the size limits. The
/// target and body can hold the authorization code, so they and the buffers are wiped on drop.
async fn read_request(
    stream: &mut TcpStream,
) -> Option<(String, Zeroizing<String>, Zeroizing<Vec<u8>>)> {
    let mut buf = Zeroizing::new(Vec::with_capacity(MAX_REQUEST_HEAD + 4096));
    let mut chunk = Zeroizing::new([0u8; 4096]);
    let head_end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
        if buf.len() > MAX_REQUEST_HEAD {
            return None;
        }
        match stream.read(&mut chunk[..]).await {
            Ok(0) | Err(_) => return None,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    };
    let head = Zeroizing::new(String::from_utf8_lossy(&buf[..head_end]).into_owned());
    let mut lines = head.split("\r\n");
    let mut request_line = lines.next()?.split(' ');
    let method = request_line.next()?.to_ascii_uppercase();
    let target = Zeroizing::new(request_line.next()?.to_string());
    let length = lines
        .filter_map(|l| l.split_once(':'))
        .find(|(k, _)| k.trim().eq_ignore_ascii_case("content-length"))
        .and_then(|(_, v)| v.trim().parse::<usize>().ok())
        .unwrap_or(0);
    if length > MAX_REQUEST_BODY {
        return None;
    }
    // Sized up front: a reallocation would leave an unwiped copy behind.
    let mut body = Zeroizing::new(Vec::with_capacity(
        length.max(buf.len() - head_end) + chunk.len(),
    ));
    body.extend_from_slice(&buf[head_end..]);
    while body.len() < length {
        match stream.read(&mut chunk[..]).await {
            Ok(0) | Err(_) => return None,
            Ok(n) => body.extend_from_slice(&chunk[..n]),
        }
    }
    body.truncate(length);
    Some((method, target, body))
}

/// A small fixed page. Nothing from the request is echoed into it.
async fn respond(stream: &mut TcpStream, status: u16, title: &str, text: &str) {
    let reason = match status {
        200 => "OK",
        404 => "Not Found",
        _ => "Bad Request",
    };
    let page = format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>VibeLens</title></head>\
         <body style=\"font-family:system-ui,sans-serif;margin:4rem auto;max-width:32rem\">\
         <h1 style=\"font-size:1.25rem\">{title}</h1><p>{text}</p></body></html>"
    );
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\ncontent-type: text/html; charset=utf-8\r\n\
         content-length: {}\r\ncache-control: no-store\r\nconnection: close\r\n\r\n",
        page.len()
    );
    let _ = stream.write_all(head.as_bytes()).await;
    let _ = stream.write_all(page.as_bytes()).await;
    let _ = stream.shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    fn http() -> reqwest::Client {
        crate::tls::ensure_provider();
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap()
    }

    async fn free_port() -> u16 {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        l.local_addr().unwrap().port()
    }

    fn app(listen_port: u16) -> EntraApp {
        EntraApp {
            tenant_id: "tenant-1".into(),
            client_id: "client-1".into(),
            scope: "api://client-1/jdbc_login".into(),
            listen_port,
            host: "cluster.example.com".into(),
            port: 5439,
        }
    }

    /// A stand-in for Entra's token endpoint: records the form it was sent and answers `reply`.
    async fn token_endpoint(
        status: u16,
        reply: serde_json::Value,
    ) -> (String, Arc<Mutex<Vec<HashMap<String, String>>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let seen2 = seen.clone();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = listener.accept().await {
                let Some((_, target, body)) = read_request(&mut s).await else {
                    continue;
                };
                assert_eq!(target.as_str(), "/tenant-1/oauth2/v2.0/token");
                seen2.lock().unwrap().push(
                    url::form_urlencoded::parse(&body[..])
                        .map(|(k, v)| (k.into_owned(), v.into_owned()))
                        .collect(),
                );
                let body = reply.to_string();
                let head = format!(
                    "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                    body.len()
                );
                let _ = s.write_all(head.as_bytes()).await;
                let _ = s.write_all(body.as_bytes()).await;
            }
        });
        (url, seen)
    }

    /// Plays the browser: takes the authorize URL and posts `form(state)` to the redirect URI,
    /// after `before` (a request that must be ignored).
    fn browser(
        seen_url: Arc<Mutex<Option<url::Url>>>,
        form: impl Fn(&str) -> String + Send + Sync + 'static,
        before: Option<String>,
    ) -> UrlOpener {
        Arc::new(move |u: &str| {
            let u = url::Url::parse(u).unwrap();
            let q: HashMap<String, String> = u.query_pairs().into_owned().collect();
            *seen_url.lock().unwrap() = Some(u);
            let redirect = q["redirect_uri"].clone();
            let body = form(&q["state"]);
            let before = before.clone();
            tokio::spawn(async move {
                let c = reqwest::Client::new();
                let post = |b: String| {
                    c.post(&redirect)
                        .header("content-type", "application/x-www-form-urlencoded")
                        .body(b)
                        .send()
                };
                if let Some(b) = before {
                    assert_eq!(post(b).await.unwrap().status(), 400);
                }
                post(body).await.unwrap();
            });
            Ok(())
        })
    }

    #[tokio::test]
    async fn signs_in_like_the_jdbc_driver_and_remembers_the_token() {
        let (authority, forms) = token_endpoint(
            200,
            serde_json::json!({"access_token": "jwt-1", "expires_in": 3600}),
        )
        .await;
        let port = free_port().await;
        let seen = Arc::new(Mutex::new(None));
        let opens = Arc::new(Mutex::new(0));
        let inner = browser(
            seen.clone(),
            |state| format!("code=the-code&state={state}&session_state=x"),
            // A forged post with the wrong state is answered 400 and does not end the sign-in.
            Some("code=evil&state=wrong".into()),
        );
        let opens2 = opens.clone();
        let open: UrlOpener = Arc::new(move |u| {
            *opens2.lock().unwrap() += 1;
            inner(u)
        });

        let t = access_token(&app(port), &authority, &http(), &open)
            .await
            .unwrap();
        assert_eq!(t.expose_secret(), "jwt-1");

        let u = seen.lock().unwrap().clone().unwrap();
        assert_eq!(u.path(), "/tenant-1/oauth2/v2.0/authorize");
        let q: HashMap<String, String> = u.query_pairs().into_owned().collect();
        assert_eq!(q["scope"], "openid api://client-1/jdbc_login");
        assert_eq!(q["response_type"], "code");
        assert_eq!(q["response_mode"], "form_post");
        assert_eq!(q["client_id"], "client-1");
        assert_eq!(
            q["redirect_uri"],
            format!("http://localhost:{port}/redshift/")
        );
        assert_eq!(q["code_challenge_method"], "S256");

        let form = forms.lock().unwrap()[0].clone();
        assert_eq!(form["grant_type"], "authorization_code");
        assert_eq!(form["code"], "the-code");
        assert_eq!(form["client_id"], "client-1");
        assert_eq!(form["redirect_uri"], q["redirect_uri"]);
        assert_eq!(form["scope"], "openid api://client-1/jdbc_login");
        // The verifier sent to the token endpoint is the one the challenge was made from.
        assert_eq!(
            base64::engine::general_purpose::URL_SAFE_NO_PAD
                .encode(Sha256::digest(form["code_verifier"].as_bytes())),
            q["code_challenge"]
        );

        // A second connection uses the remembered token: no browser, no request.
        let again = access_token(&app(port), &authority, &http(), &open)
            .await
            .unwrap();
        assert_eq!(again.expose_secret(), "jwt-1");
        assert_eq!(*opens.lock().unwrap(), 1);
        // Once forgotten (Redshift refused it), the next one signs in again.
        forget(&app(port), &authority).await;
        access_token(&app(port), &authority, &http(), &open)
            .await
            .unwrap();
        assert_eq!(*opens.lock().unwrap(), 2);

        // The same application for another endpoint does not get this endpoint's token.
        for (host, port_no) in [("other.example.com", 5439), ("cluster.example.com", 5440)] {
            let mut elsewhere = app(port);
            elsewhere.host = host.into();
            elsewhere.port = port_no;
            access_token(&elsewhere, &authority, &http(), &open)
                .await
                .unwrap();
        }
        assert_eq!(*opens.lock().unwrap(), 4);
    }

    #[test]
    fn only_a_taken_ipv6_port_stops_the_sign_in() {
        use std::io::{Error, ErrorKind};
        assert!(ipv6_taken(&Error::from(ErrorKind::AddrInUse)));
        assert!(!ipv6_taken(&Error::from(ErrorKind::AddrNotAvailable)));
        assert!(!ipv6_taken(&Error::from(ErrorKind::Unsupported)));
    }

    /// Another process on `[::1]:<port>` would get the code from a browser that tries IPv6
    /// first. Runs only where the machine has IPv6 loopback.
    #[tokio::test]
    async fn a_busy_ipv6_loopback_port_fails_the_sign_in() {
        let Ok(busy6) = TcpListener::bind("[::1]:0").await else {
            return;
        };
        let port = busy6.local_addr().unwrap().port();
        let Ok(free4) = TcpListener::bind(("127.0.0.1", port)).await else {
            return;
        };
        drop(free4);
        let open: UrlOpener = Arc::new(|_| panic!("the browser must not open"));
        let err = sign_in(
            &app(port),
            "http://127.0.0.1:1",
            &http(),
            &open,
            SIGN_IN_WAIT,
        )
        .await
        .err()
        .unwrap();
        assert!(
            matches!(&err, CoreError::Auth(m) if m.contains("IPv6")),
            "{err:?}"
        );
    }

    #[tokio::test]
    async fn an_error_from_entra_is_reported_without_the_code() {
        let port = free_port().await;
        let open = browser(
            Default::default(),
            |state| {
                format!(
                    "error=access_denied&error_description=AADSTS65004%3A+User+declined&state={state}"
                )
            },
            None,
        );
        let err = sign_in(
            &app(port),
            "http://127.0.0.1:1",
            &http(),
            &open,
            SIGN_IN_WAIT,
        )
        .await
        .err()
        .unwrap();
        assert!(
            matches!(&err, CoreError::Auth(m) if m.contains("access_denied: AADSTS65004: User declined")),
            "{err:?}"
        );

        let (authority, _) = token_endpoint(
            400,
            serde_json::json!({"error": "invalid_grant", "error_description": "AADSTS70008: expired\r\nTrace ID: 1"}),
        )
        .await;
        let port = free_port().await;
        let open = browser(
            Default::default(),
            |s| format!("code=secret-code&state={s}"),
            None,
        );
        let err = sign_in(&app(port), &authority, &http(), &open, SIGN_IN_WAIT)
            .await
            .err()
            .unwrap();
        let CoreError::Auth(m) = &err else {
            panic!("{err:?}")
        };
        assert!(m.contains("invalid_grant: AADSTS70008: expired"), "{m}");
        assert!(!m.contains("secret-code") && !m.contains('\n'));
    }

    #[tokio::test]
    async fn an_unfinished_sign_in_times_out_and_a_busy_port_is_explained() {
        let port = free_port().await;
        let open: UrlOpener = Arc::new(|_| Ok(()));
        let err = sign_in(
            &app(port),
            "http://127.0.0.1:1",
            &http(),
            &open,
            Duration::from_millis(50),
        )
        .await
        .err()
        .unwrap();
        assert!(matches!(err, CoreError::Timeout(_)), "{err:?}");

        let busy = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = busy.local_addr().unwrap().port();
        let err = sign_in(
            &app(port),
            "http://127.0.0.1:1",
            &http(),
            &open,
            SIGN_IN_WAIT,
        )
        .await
        .err()
        .unwrap();
        assert!(
            matches!(&err, CoreError::Auth(m) if m.contains("port")),
            "{err:?}"
        );
    }
}
