//! A TCP relay in front of a database, standing in for the network between the app and the
//! server: it can stop passing bytes **without closing anything** (what a laptop sleep, a VPN
//! change or a dropped NAT mapping looks like from the client), or go away altogether.
#![allow(dead_code)]

use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_util::sync::CancellationToken;

pub struct Relay {
    pub addr: SocketAddr,
    /// Connections accepted so far.
    pub accepted: Arc<AtomicUsize>,
    generation: Arc<AtomicU64>,
    blackhole: Arc<AtomicBool>,
    closed: CancellationToken,
}

impl Relay {
    pub async fn start(target: String) -> Relay {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind relay");
        let addr = listener.local_addr().expect("relay address");
        let relay = Relay {
            addr,
            accepted: Arc::new(AtomicUsize::new(0)),
            generation: Arc::new(AtomicU64::new(0)),
            blackhole: Arc::new(AtomicBool::new(false)),
            closed: CancellationToken::new(),
        };
        let (accepted, generation, blackhole, closed) = (
            relay.accepted.clone(),
            relay.generation.clone(),
            relay.blackhole.clone(),
            relay.closed.clone(),
        );
        tokio::spawn(async move {
            loop {
                let client = tokio::select! {
                    _ = closed.cancelled() => break,
                    c = listener.accept() => match c { Ok((c, _)) => c, Err(_) => break },
                };
                accepted.fetch_add(1, Ordering::SeqCst);
                let born = generation.load(Ordering::SeqCst);
                let (generation, blackhole, closed, target) = (
                    generation.clone(),
                    blackhole.clone(),
                    closed.clone(),
                    target.clone(),
                );
                tokio::spawn(async move {
                    let Ok(server) = TcpStream::connect(&target).await else {
                        return;
                    };
                    let (cr, cw) = client.into_split();
                    let (sr, sw) = server.into_split();
                    let stuck = move || {
                        blackhole.load(Ordering::SeqCst)
                            || generation.load(Ordering::SeqCst) != born
                    };
                    let up = pump(cr, sw, stuck.clone());
                    let down = pump(sr, cw, stuck);
                    tokio::select! {
                        _ = closed.cancelled() => {}
                        _ = async { tokio::join!(up, down) } => {}
                    }
                });
            }
        });
        relay
    }

    pub fn port(&self) -> u16 {
        self.addr.port()
    }

    /// Connections open now stop passing bytes in both directions and stay open; connections
    /// made from now on work.
    pub fn freeze_existing(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
    }

    /// Nothing passes any more, on old and new connections alike; nothing is closed and new
    /// connections are still accepted. The server cannot be reached, and nobody says so.
    pub fn blackhole(&self) {
        self.blackhole.store(true, Ordering::SeqCst);
    }

    /// Closes every connection and stops listening: the port refuses connections.
    pub fn close(&self) {
        self.closed.cancel();
    }
}

impl Drop for Relay {
    fn drop(&mut self) {
        self.closed.cancel();
    }
}

async fn pump(
    mut from: tokio::net::tcp::OwnedReadHalf,
    mut to: tokio::net::tcp::OwnedWriteHalf,
    stuck: impl Fn() -> bool,
) {
    let mut buf = vec![0u8; 16 * 1024];
    loop {
        let n = match from.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        // Held, not dropped: the peer sees neither data nor an end of stream.
        while stuck() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        if to.write_all(&buf[..n]).await.is_err() {
            break;
        }
    }
    // Keep our half open while stuck so the other side sees no FIN either.
    while stuck() {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}
