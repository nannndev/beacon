//! Embedded RFC 1928 SOCKS5 TCP proxy (ported from Go `traffic/socks5.go`).

use parking_lot::Mutex;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

pub struct Socks5Controller {
    running: Mutex<Option<RunningSocks5>>,
    connections: Arc<AtomicU64>,
}

struct RunningSocks5 {
    addr: SocketAddr,
    shutdown_tx: oneshot::Sender<()>,
}

impl Socks5Controller {
    pub fn new() -> Self {
        Self {
            running: Mutex::new(None),
            connections: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn status(&self) -> (bool, Option<String>, u64) {
        let guard = self.running.lock();
        let count = self.connections.load(Ordering::Relaxed);
        match &*guard {
            Some(r) => (true, Some(r.addr.to_string()), count),
            None => (false, None, count),
        }
    }

    pub async fn start(&self, port: u16) -> Result<String, String> {
        if let Some(existing) = &*self.running.lock() {
            return Ok(existing.addr.to_string());
        }
        let bind_addr: SocketAddr = format!("127.0.0.1:{port}")
            .parse()
            .map_err(|e| format!("Invalid SOCKS5 port: {e}"))?;
        let listener = TcpListener::bind(bind_addr)
            .await
            .map_err(|e| format!("Failed to bind SOCKS5 on {bind_addr}: {e}"))?;
        let actual_addr = listener
            .local_addr()
            .map_err(|e| format!("Failed to get SOCKS5 addr: {e}"))?;

        let (tx, mut rx) = oneshot::channel::<()>();
        let counter = Arc::clone(&self.connections);

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut rx => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { continue };
                        let cnt = Arc::clone(&counter);
                        tokio::spawn(async move {
                            if handle_socks5_client(stream).await.is_ok() {
                                cnt.fetch_add(1, Ordering::Relaxed);
                            }
                        });
                    }
                }
            }
        });

        *self.running.lock() = Some(RunningSocks5 {
            addr: actual_addr,
            shutdown_tx: tx,
        });
        Ok(actual_addr.to_string())
    }

    pub fn stop(&self) -> bool {
        if let Some(r) = self.running.lock().take() {
            let _ = r.shutdown_tx.send(());
            true
        } else {
            false
        }
    }
}

async fn handle_socks5_client(mut client: TcpStream) -> Result<(), String> {
    // 1. Greeting: VER, NMETHODS, METHODS...
    let mut head = [0u8; 2];
    client
        .read_exact(&mut head)
        .await
        .map_err(|e| e.to_string())?;
    if head[0] != 0x05 {
        return Err("Unsupported SOCKS version".into());
    }
    let mut methods = vec![0u8; head[1] as usize];
    client
        .read_exact(&mut methods)
        .await
        .map_err(|e| e.to_string())?;

    // Reply: VER=5, METHOD=0 (No authentication required)
    client
        .write_all(&[0x05, 0x00])
        .await
        .map_err(|e| e.to_string())?;

    // 2. Request: VER, CMD, RSV, ATYP, DST.ADDR, DST.PORT
    let mut req = [0u8; 4];
    client
        .read_exact(&mut req)
        .await
        .map_err(|e| e.to_string())?;
    if req[0] != 0x05 || req[1] != 0x01 {
        let _ = client
            .write_all(&[0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
            .await;
        return Err("Only SOCKS5 CONNECT is supported".into());
    }

    let target_host = match req[3] {
        0x01 => {
            let mut ip = [0u8; 4];
            client.read_exact(&mut ip).await.map_err(|e| e.to_string())?;
            Ipv4Addr::from(ip).to_string()
        }
        0x03 => {
            let mut len = [0u8; 1];
            client
                .read_exact(&mut len)
                .await
                .map_err(|e| e.to_string())?;
            let mut domain = vec![0u8; len[0] as usize];
            client
                .read_exact(&mut domain)
                .await
                .map_err(|e| e.to_string())?;
            String::from_utf8_lossy(&domain).to_string()
        }
        0x04 => {
            let mut ip = [0u8; 16];
            client.read_exact(&mut ip).await.map_err(|e| e.to_string())?;
            format!("[{}]", Ipv6Addr::from(ip))
        }
        _ => return Err("Unsupported ATYP".into()),
    };

    let mut port_buf = [0u8; 2];
    client
        .read_exact(&mut port_buf)
        .await
        .map_err(|e| e.to_string())?;
    let port = u16::from_be_bytes(port_buf);

    let target = format!("{target_host}:{port}");
    match TcpStream::connect(&target).await {
        Ok(mut upstream) => {
            client
                .write_all(&[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await
                .map_err(|e| e.to_string())?;
            let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
            Ok(())
        }
        Err(e) => {
            let _ = client
                .write_all(&[0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await;
            Err(format!("SOCKS5 connect to {target} failed: {e}"))
        }
    }
}
