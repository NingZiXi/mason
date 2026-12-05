use super::*;
use std::net::SocketAddr;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const JPEG: &[u8] = b"\xff\xd8\xff\xe0test-photo\xff\xd9";
const PNG: &[u8] = b"\x89PNG\r\n\x1a\nfixture";
const WEBP: &[u8] = b"RIFF\x0b\0\0\0WEBPVP8 test";

async fn connect(info: &TransferInfo) -> (TcpStream, &str, &str) {
    let address_and_path = info.url.strip_prefix("http://").unwrap();
    let (address, _) = address_and_path.split_once('/').unwrap();
    let path = &address_and_path[address.len()..];
    let address_parsed: SocketAddr = address.parse().unwrap();
    let socket = tokio::time::timeout(Duration::from_secs(2), TcpStream::connect(address_parsed))
        .await
        .unwrap()
        .unwrap();
    (socket, address, path)
}

async fn request(
    info: &TransferInfo,
    headers: impl FnOnce(&str, &str) -> String,
    body: &[u8],
) -> Vec<u8> {
    let (mut socket, address, path) = connect(info).await;
    socket
        .write_all(headers(address, path).as_bytes())
        .await
        .unwrap();
    if !body.is_empty() {
        socket.write_all(body).await.unwrap();
    }
    let mut response = Vec::new();
    tokio::time::timeout(Duration::from_secs(3), socket.read_to_end(&mut response))
        .await
        .unwrap()
        .unwrap();
    response
}

fn post(address: &str, path: &str, mime: &str, bytes: &[u8]) -> String {
    format!("POST {path} HTTP/1.1\r\nHost: {address}\r\nOrigin: http://{address}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", bytes.len())
}

fn status(response: &[u8]) -> u16 {
    let end = response.windows(2).position(|w| w == b"\r\n").unwrap();
    std::str::from_utf8(&response[..end])
        .unwrap()
        .split_ascii_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap()
}

async fn loopback_transfer(
    transfers: &PhotoTransfers,
    locale: &str,
    ttl: Duration,
) -> TransferInfo {
    transfers
        .begin_on(&[Ipv4Addr::LOCALHOST], locale, ttl)
        .await
        .unwrap()
}

async fn wait_until(predicate: impl Fn() -> bool) {
    tokio::time::timeout(Duration::from_secs(2), async {
        while !predicate() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
}

async fn expect_closed(info: &TransferInfo) {
    let address: SocketAddr = info.url.split('/').nth(2).unwrap().parse().unwrap();
    // Windows can take just over two seconds to report a refused connection.
    tokio::time::timeout(Duration::from_secs(6), async {
        loop {
            match TcpStream::connect(address).await {
                Err(error) if error.kind() == std::io::ErrorKind::ConnectionRefused => break,
                // Linux can reset a handshake already queued when the listener
                // closes. Wait for a fresh connection to be refused.
                Err(error) if error.kind() == std::io::ErrorKind::ConnectionReset => {}
                Err(error) => panic!("unexpected closed-port result from {address}: {error}"),
                Ok(_) => {}
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("receiver listener should stop accepting connections");
}

#[tokio::test]
async fn page_is_localized_and_self_contained_then_upload_is_taken_once() {
    let transfers = PhotoTransfers::default();
    let transfer = loopback_transfer(&transfers, "ja-JP", SESSION_TTL).await;
    assert_eq!(transfer.expires_in_seconds, 300);
    assert!(transfer.qr_svg.contains("<svg"));
    let page = request(
        &transfer,
        |address, path| format!("GET {path} HTTP/1.1\r\nHost: {address}\r\n\r\n"),
        b"",
    )
    .await;
    assert_eq!(status(&page), 200);
    let page = String::from_utf8(page).unwrap();
    assert!(page.contains("<html lang=\"ja\">"));
    assert!(page.contains("cache-control: no-store"));
    assert!(page.contains("frame-ancestors 'none'"));
    assert!(!page.contains("__MASON_"));
    let nonce = page
        .split("'nonce-")
        .nth(1)
        .unwrap()
        .split('\'')
        .next()
        .unwrap();
    assert_eq!(page.matches(&format!("nonce=\"{nonce}\"")).count(), 2);
    assert_eq!(transfers.status(&transfer.id), TransferStatus::Waiting);
    let receive = request(
        &transfer,
        |address, path| post(address, path, "image/jpeg", JPEG),
        JPEG,
    );
    let take = async {
        wait_until(|| transfers.status(&transfer.id) == TransferStatus::Ready).await;
        assert_eq!(transfers.take(&transfer.id).unwrap(), JPEG);
    };
    let (response, _) = tokio::join!(receive, take);
    assert_eq!(status(&response), 204);
    assert_eq!(transfers.take(&transfer.id).err(), Some("expired"));
    expect_closed(&transfer).await;
}

#[tokio::test]
async fn rejects_wrong_route_host_cross_origin_and_missing_origin() {
    let transfers = PhotoTransfers::default();
    let transfer = loopback_transfer(&transfers, "en", SESSION_TTL).await;
    for (case, expected) in [(0, 404), (1, 404), (2, 403), (3, 403), (4, 403), (5, 405)] {
        let response = request(
            &transfer,
            |address, path| match case {
                0 => post(address, "/photo/not-the-token", "image/png", PNG),
                1 => post(address, &format!("{path}?preview=true"), "image/png", PNG),
                2 => post(address, path, "image/png", PNG)
                    .replace(&format!("Host: {address}"), "Host: example.com"),
                3 => post(address, path, "image/png", PNG).replace(
                    &format!("Origin: http://{address}"),
                    "Origin: http://example.com",
                ),
                4 => post(address, path, "image/png", PNG)
                    .replace(&format!("Origin: http://{address}\r\n"), ""),
                _ => post(address, path, "image/png", PNG).replacen("POST", "OPTIONS", 1),
            },
            PNG,
        )
        .await;
        assert_eq!(status(&response), expected, "case {case}");
        assert_eq!(transfers.status(&transfer.id), TransferStatus::Waiting);
    }
}

#[tokio::test]
async fn rejects_invalid_and_over_limit_uploads_then_accepts_webp() {
    let transfers = PhotoTransfers::default();
    let transfer = loopback_transfer(&transfers, "en", SESSION_TTL).await;
    let mismatched = request(
        &transfer,
        |address, path| post(address, path, "image/png", JPEG),
        JPEG,
    )
    .await;
    assert_eq!(status(&mismatched), 415);
    let invalid = request(
        &transfer,
        |address, path| post(address, path, "image/svg+xml", b"<svg/>"),
        b"<svg/>",
    )
    .await;
    assert_eq!(status(&invalid), 415);
    let too_large = request(&transfer, |address, path| format!("POST {path} HTTP/1.1\r\nHost: {address}\r\nOrigin: http://{address}\r\nContent-Type: image/png\r\nContent-Length: {}\r\n\r\n", MAX_UPLOAD_BYTES + 1), b"").await;
    assert_eq!(status(&too_large), 413);
    assert_eq!(transfers.status(&transfer.id), TransferStatus::Waiting);
    let accepted = request(
        &transfer,
        |address, path| post(address, path, "image/webp", WEBP),
        WEBP,
    )
    .await;
    assert_eq!(status(&accepted), 204);
    wait_until(|| transfers.status(&transfer.id) == TransferStatus::Ready).await;
    assert_eq!(transfers.take(&transfer.id).unwrap(), WEBP);
}

#[tokio::test]
async fn enforces_limit_on_chunked_body_without_content_length() {
    let transfers = PhotoTransfers::default();
    let transfer = loopback_transfer(&transfers, "en", SESSION_TTL).await;
    let (mut socket, address, path) = connect(&transfer).await;
    socket.write_all(format!("POST {path} HTTP/1.1\r\nHost: {address}\r\nOrigin: http://{address}\r\nContent-Type: image/png\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n", MAX_UPLOAD_BYTES + 1).as_bytes()).await.unwrap();
    // Feed the limit gradually. The server must reject even without the last
    // chunk delimiter, which proves it does not accumulate an unbounded body.
    tokio::time::timeout(Duration::from_secs(5), async {
        socket.write_all(PNG).await.unwrap();
        let buffer = [0; 65_536];
        let mut remaining = MAX_UPLOAD_BYTES + 1 - PNG.len();
        while remaining > 0 {
            let count = remaining.min(buffer.len());
            socket.write_all(&buffer[..count]).await.unwrap();
            remaining -= count;
        }
        let mut response = Vec::new();
        // Windows may reset the TCP stream after sending the rejection if an
        // unread inbound chunk remains. The status bytes still have to arrive.
        let _ = socket.read_to_end(&mut response).await;
        assert_eq!(status(&response), 413);
    })
    .await
    .unwrap();
    assert_eq!(transfers.status(&transfer.id), TransferStatus::Waiting);
}

#[tokio::test]
async fn replacing_and_stopping_only_the_requested_session_closes_listeners() {
    let transfers = PhotoTransfers::default();
    let first = loopback_transfer(&transfers, "en", SESSION_TTL).await;
    let next = loopback_transfer(&transfers, "en", SESSION_TTL).await;
    transfers.stop(&first.id);
    assert_ne!(first.id, next.id);
    assert_eq!(transfers.status(&first.id), TransferStatus::Expired);
    expect_closed(&first).await;
    assert_eq!(transfers.status(&next.id), TransferStatus::Waiting);
    let (mut open, _, _) = connect(&next).await;
    transfers.stop(&next.id);
    assert_eq!(transfers.status(&next.id), TransferStatus::Expired);
    expect_closed(&next).await;
    let mut extra = [0u8; 1];
    let closed = tokio::time::timeout(Duration::from_secs(2), open.read(&mut extra))
        .await
        .unwrap();
    assert!(matches!(closed, Ok(0) | Err(_)));
}

#[tokio::test]
async fn expiry_closes_the_listener_and_drops_unclaimed_image() {
    let transfers = PhotoTransfers::default();
    let waiting = loopback_transfer(&transfers, "en", Duration::from_millis(75)).await;
    expect_closed(&waiting).await;
    assert_eq!(transfers.status(&waiting.id), TransferStatus::Expired);

    let ready = loopback_transfer(&transfers, "en", Duration::from_millis(600)).await;
    assert_eq!(
        status(
            &request(
                &ready,
                |address, path| post(address, path, "image/png", PNG),
                PNG
            )
            .await
        ),
        204
    );
    let session = transfers.session(&ready.id).unwrap();
    // Inspect the stored phase without invoking a status/take command: the
    // receiver itself must discard an unclaimed image when the timer expires.
    wait_until(|| matches!(*session.phase.lock().unwrap(), Phase::Closed)).await;
    assert_eq!(transfers.take(&ready.id).err(), Some("expired"));
}

#[tokio::test]
async fn shutdown_cancels_the_receiver_before_application_exit() {
    let transfers = PhotoTransfers::default();
    let transfer = loopback_transfer(&transfers, "en", SESSION_TTL).await;
    transfers.shutdown();
    expect_closed(&transfer).await;
    assert_eq!(transfers.status(&transfer.id), TransferStatus::Expired);
    assert_eq!(
        transfers
            .begin_on(&[Ipv4Addr::LOCALHOST], "en", SESSION_TTL)
            .await
            .err(),
        Some("expired")
    );
}
