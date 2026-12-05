//! Short-lived, one-photo delivery from a phone on the local network.
use http_body_util::{BodyExt, Full};
use hyper::body::{Body, Bytes, Incoming};
use hyper::header::{self, HeaderMap, HeaderName, HeaderValue};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde::Serialize;
use std::convert::Infallible;
use std::net::{IpAddr, Ipv4Addr, UdpSocket};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Notify, Semaphore};
use tokio::task::JoinSet;
use tokio::time::{sleep_until, timeout, Instant};

const SESSION_TTL: Duration = Duration::from_secs(300);
const MAX_UPLOAD_BYTES: usize = 20 * 1024 * 1024;
const MAX_CONNECTIONS: usize = 6;
const HEADER_TIMEOUT: Duration = Duration::from_secs(5);
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(60);
const CONNECTION_TIMEOUT: Duration = Duration::from_secs(70);
const RESPONSE_FLUSH_TIMEOUT: Duration = Duration::from_secs(3);
const PHONE_PAGE: &str = include_str!("photo_upload.html");

type TransferResult<T> = Result<T, &'static str>;
type HttpResponse = Response<Full<Bytes>>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferInfo {
    id: String,
    url: String,
    qr_svg: String,
    expires_in_seconds: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TransferStatus {
    Waiting,
    Ready,
    Expired,
}

#[derive(Default)]
struct ReceiverState {
    active: Option<Arc<Session>>,
    shutting_down: bool,
}

#[derive(Default)]
pub struct PhotoTransfers(Mutex<ReceiverState>);

impl PhotoTransfers {
    fn lock(&self) -> MutexGuard<'_, ReceiverState> {
        self.0.lock().unwrap_or_else(|err| err.into_inner())
    }

    async fn begin_on(
        &self,
        ips: &[Ipv4Addr],
        locale: &str,
        ttl: Duration,
    ) -> TransferResult<TransferInfo> {
        if ips.is_empty() {
            return Err("no_lan");
        }
        if self.lock().shutting_down {
            return Err("expired");
        }
        let mut listener = None;
        for &ip in ips {
            if let Ok(bound) = TcpListener::bind((ip, 0)).await {
                listener = Some(bound);
                break;
            }
        }
        let listener = listener.ok_or("failed")?;
        let authority = listener.local_addr().map_err(|_| "failed")?.to_string();
        let id = random_hex()?;
        let path = format!("/photo/{}", random_hex()?);
        let nonce = random_hex()?;
        let origin = format!("http://{authority}");
        let url = format!("{origin}{path}");
        let qr_svg = render_qr(&url)?;
        let session = Arc::new(Session {
            id: id.clone(),
            authority,
            path,
            origin,
            nonce,
            locale: page_language(locale),
            expires_at: Instant::now() + ttl,
            phase: Mutex::new(Phase::Waiting),
            changed: Notify::new(),
            upload_slot: Semaphore::new(1),
        });
        {
            let mut state = self.lock();
            if state.shutting_down {
                return Err("expired");
            }
            if let Some(old) = state.active.replace(Arc::clone(&session)) {
                old.close();
            }
        }
        // begin_on always runs in the application's Tokio runtime; tests use
        // their own runtime so each gets an isolated listener and clock.
        tokio::spawn(serve(listener, session));
        Ok(TransferInfo {
            id,
            url,
            qr_svg,
            expires_in_seconds: ttl.as_secs(),
        })
    }

    fn session(&self, id: &str) -> Option<Arc<Session>> {
        self.lock().active.as_ref().filter(|s| s.id == id).cloned()
    }

    fn status(&self, id: &str) -> TransferStatus {
        self.session(id)
            .map_or(TransferStatus::Expired, |session| session.status())
    }

    fn take(&self, id: &str) -> TransferResult<Vec<u8>> {
        self.session(id).ok_or("expired")?.take()
    }

    fn stop(&self, id: &str) {
        let mut state = self.lock();
        if state
            .active
            .as_ref()
            .is_some_and(|session| session.id == id)
        {
            if let Some(session) = state.active.take() {
                session.close();
            }
        }
    }

    pub fn shutdown(&self) {
        let mut state = self.lock();
        state.shutting_down = true;
        if let Some(session) = state.active.take() {
            session.close();
        }
    }
}

impl Drop for PhotoTransfers {
    fn drop(&mut self) {
        self.shutdown();
    }
}

enum Phase {
    Waiting,
    // Bytes have arrived, but desktop must still wait for the listening socket
    // to close before taking them. The successful HTTP connection can drain.
    Queued(Vec<u8>),
    Ready(Vec<u8>),
    Consumed,
    Closed,
}

struct Session {
    id: String,
    authority: String,
    path: String,
    origin: String,
    nonce: String,
    locale: &'static str,
    expires_at: Instant,
    phase: Mutex<Phase>,
    changed: Notify,
    upload_slot: Semaphore,
}

impl Session {
    fn lock(&self) -> MutexGuard<'_, Phase> {
        let mut phase = self.phase.lock().unwrap_or_else(|err| err.into_inner());
        if Instant::now() >= self.expires_at && !matches!(*phase, Phase::Closed) {
            *phase = Phase::Closed;
            self.changed.notify_one();
        }
        phase
    }

    fn status(&self) -> TransferStatus {
        match *self.lock() {
            Phase::Waiting | Phase::Queued(_) => TransferStatus::Waiting,
            Phase::Ready(_) => TransferStatus::Ready,
            Phase::Consumed | Phase::Closed => TransferStatus::Expired,
        }
    }

    fn take(&self) -> TransferResult<Vec<u8>> {
        let mut phase = self.lock();
        if !matches!(*phase, Phase::Ready(_)) {
            return Err("expired");
        }
        let Phase::Ready(bytes) = std::mem::replace(&mut *phase, Phase::Consumed) else {
            unreachable!()
        };
        self.changed.notify_one();
        Ok(bytes)
    }

    fn queue(&self, bytes: Vec<u8>) -> bool {
        let mut phase = self.lock();
        if !matches!(*phase, Phase::Waiting) {
            return false;
        }
        *phase = Phase::Queued(bytes);
        self.changed.notify_one();
        true
    }

    fn publish(&self) -> bool {
        let mut phase = self.lock();
        if !matches!(*phase, Phase::Queued(_)) {
            return false;
        }
        let Phase::Queued(bytes) = std::mem::replace(&mut *phase, Phase::Closed) else {
            unreachable!()
        };
        *phase = Phase::Ready(bytes);
        true
    }

    fn close(&self) {
        *self.lock() = Phase::Closed;
        self.changed.notify_one();
    }
}

#[tauri::command]
pub async fn start_stencil_photo_transfer(
    locale: String,
    state: tauri::State<'_, PhotoTransfers>,
) -> TransferResult<TransferInfo> {
    // Interface enumeration is a synchronous OS call; leave the async runtime
    // free to serve an existing session while the new address is selected.
    let ips = tokio::task::spawn_blocking(lan_candidates)
        .await
        .map_err(|_| "failed")??;
    state.begin_on(&ips, &locale, SESSION_TTL).await
}

#[tauri::command]
pub fn stencil_photo_transfer_status(
    id: String,
    state: tauri::State<'_, PhotoTransfers>,
) -> TransferStatus {
    state.status(&id)
}

#[tauri::command]
pub fn take_stencil_photo_transfer(
    id: String,
    state: tauri::State<'_, PhotoTransfers>,
) -> TransferResult<tauri::ipc::Response> {
    state.take(&id).map(tauri::ipc::Response::new)
}

#[tauri::command]
pub fn stop_stencil_photo_transfer(id: String, state: tauri::State<'_, PhotoTransfers>) {
    state.stop(&id);
}

fn lan_candidates() -> TransferResult<Vec<Ipv4Addr>> {
    let interfaces = if_addrs::get_if_addrs().map_err(|_| "failed")?;
    // The UDP connect performs local route selection; it sends no packet. A
    // private address on the preferred route wins over active virtual adapters.
    let preferred = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))
        .ok()
        .and_then(|socket| {
            socket.connect((Ipv4Addr::new(192, 0, 2, 1), 9)).ok()?;
            match socket.local_addr().ok()?.ip() {
                IpAddr::V4(ip) => Some(ip),
                _ => None,
            }
        });
    let mut candidates: Vec<_> = interfaces
        .into_iter()
        .filter_map(|interface| match interface.ip() {
            IpAddr::V4(ip) if ip.is_private() && interface.is_oper_up() && !interface.is_p2p() => {
                let name = interface.name.to_ascii_lowercase();
                let likely_virtual = [
                    "vethernet",
                    "virtual",
                    "docker",
                    "vbox",
                    "vmnet",
                    "tailscale",
                    "wireguard",
                    "tun",
                    "tap",
                    "wsl",
                    "br-",
                    "hyper-v",
                    "loopback",
                ]
                .iter()
                .any(|tag| name.contains(tag));
                Some((
                    (
                        likely_virtual,
                        preferred != Some(ip),
                        interface.index.unwrap_or(u32::MAX),
                        ip,
                    ),
                    ip,
                ))
            }
            _ => None,
        })
        .collect();
    candidates.sort_unstable_by_key(|&(key, _)| key);
    let mut ips = Vec::new();
    for (_, ip) in candidates {
        if !ips.contains(&ip) {
            ips.push(ip);
        }
    }
    Ok(ips)
}

fn random_hex() -> TransferResult<String> {
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|_| "failed")?;
    let alphabet = b"0123456789abcdef";
    let mut result = String::with_capacity(random.len() * 2);
    for byte in random {
        result.push(alphabet[usize::from(byte >> 4)] as char);
        result.push(alphabet[usize::from(byte & 0x0f)] as char);
    }
    Ok(result)
}

fn page_language(locale: &str) -> &'static str {
    let language = locale.split(['-', '_']).next().unwrap_or_default();
    if language.eq_ignore_ascii_case("zh") {
        "zh"
    } else if language.eq_ignore_ascii_case("ja") {
        "ja"
    } else if language.eq_ignore_ascii_case("ko") {
        "ko"
    } else {
        "en"
    }
}

fn render_qr(url: &str) -> TransferResult<String> {
    use qrcode::render::svg::Color;
    let code = qrcode::QrCode::with_error_correction_level(url.as_bytes(), qrcode::EcLevel::M)
        .map_err(|_| "failed")?;
    Ok(code
        .render::<Color>()
        .min_dimensions(256, 256)
        .quiet_zone(true)
        .dark_color(Color("#151719"))
        .light_color(Color("#ffffff"))
        .build())
}

async fn serve(listener: TcpListener, session: Arc<Session>) {
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            biased;
            _ = sleep_until(session.expires_at) => { session.close(); break; }
            _ = session.changed.notified() => break,
            _ = connections.join_next(), if !connections.is_empty() => {},
            client = listener.accept(), if connections.len() < MAX_CONNECTIONS => {
                match client {
                    Ok((stream, _)) => { connections.spawn(serve_client(stream, Arc::clone(&session))); }
                    Err(err) if matches!(err.kind(), std::io::ErrorKind::ConnectionAborted | std::io::ErrorKind::Interrupted) => {},
                    Err(_) => { session.close(); break; }
                }
            }
        }
    }
    drop(listener);
    if !session.publish() {
        return;
    } // Dropping JoinSet aborts pending connections on cancel.

    // Keep the accepted upload alive long enough to return HTTP 204 even when
    // desktop takes the image before the phone has received that response.
    let flush_until = (Instant::now() + RESPONSE_FLUSH_TIMEOUT).min(session.expires_at);
    while !connections.is_empty() {
        tokio::select! {
            biased;
            _ = sleep_until(flush_until) => break,
            _ = session.changed.notified() => { if matches!(*session.lock(), Phase::Closed) { return; } }
            _ = connections.join_next() => {},
        }
    }
    drop(connections);
    // Retain an unclaimed image only until expiry. Consuming it or explicitly
    // canceling the transfer wakes this task immediately.
    if session.status() == TransferStatus::Ready {
        tokio::select! {
            _ = sleep_until(session.expires_at) => session.close(),
            _ = session.changed.notified() => {},
        }
    }
}

async fn serve_client(stream: TcpStream, session: Arc<Session>) {
    let service = service_fn(move |req| {
        let session = Arc::clone(&session);
        async move { Ok::<_, Infallible>(handle_request(req, session).await) }
    });
    let mut builder = http1::Builder::new();
    builder
        .keep_alive(false)
        .max_headers(32)
        .max_buf_size(16 * 1024)
        .timer(TokioTimer::new())
        .header_read_timeout(HEADER_TIMEOUT);
    let _ = timeout(
        CONNECTION_TIMEOUT,
        builder.serve_connection(TokioIo::new(stream), service),
    )
    .await;
}

async fn handle_request(request: Request<Incoming>, session: Arc<Session>) -> HttpResponse {
    let uri = request.uri();
    if uri.scheme().is_some()
        || uri.authority().is_some()
        || uri.path_and_query().map(|value| value.as_str()) != Some(session.path.as_str())
    {
        return response(StatusCode::NOT_FOUND);
    }
    if single_header(request.headers(), header::HOST) != Some(session.authority.as_str()) {
        return response(StatusCode::FORBIDDEN);
    }
    if !matches!(*session.lock(), Phase::Waiting) {
        return response(StatusCode::GONE);
    }
    match *request.method() {
        Method::GET => phone_page(&session),
        Method::POST => {
            if single_header(request.headers(), header::ORIGIN) != Some(session.origin.as_str()) {
                return response(StatusCode::FORBIDDEN);
            }
            let Some(format) = single_header(request.headers(), header::CONTENT_TYPE)
                .and_then(PhotoFormat::from_mime)
            else {
                return response(StatusCode::UNSUPPORTED_MEDIA_TYPE);
            };
            if request
                .body()
                .size_hint()
                .upper()
                .is_some_and(|length| length > MAX_UPLOAD_BYTES as u64)
            {
                return response(StatusCode::PAYLOAD_TOO_LARGE);
            }
            let Ok(_slot) = session.upload_slot.try_acquire() else {
                return response(StatusCode::TOO_MANY_REQUESTS);
            };
            if !matches!(*session.lock(), Phase::Waiting) {
                return response(StatusCode::GONE);
            }
            match timeout(UPLOAD_TIMEOUT, read_image(request.into_body(), format)).await {
                Ok(Ok(bytes)) => response(if session.queue(bytes) {
                    StatusCode::NO_CONTENT
                } else {
                    StatusCode::GONE
                }),
                Ok(Err(status)) => response(status),
                Err(_) => response(StatusCode::REQUEST_TIMEOUT),
            }
        }
        _ => {
            let mut res = response(StatusCode::METHOD_NOT_ALLOWED);
            res.headers_mut()
                .insert(header::ALLOW, HeaderValue::from_static("GET, POST"));
            res
        }
    }
}

fn single_header(headers: &HeaderMap, name: HeaderName) -> Option<&str> {
    let all = headers.get_all(name);
    let mut values = all.iter();
    let first = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(first)
}

fn response(status: StatusCode) -> HttpResponse {
    let mut res = Response::new(Full::new(Bytes::new()));
    *res.status_mut() = status;
    let headers = res.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    res
}

fn phone_page(session: &Session) -> HttpResponse {
    let mut res = response(StatusCode::OK);
    *res.body_mut() = Full::new(Bytes::from(
        PHONE_PAGE
            .replace("__MASON_LANG__", session.locale)
            .replace("__MASON_NONCE__", &session.nonce),
    ));
    let headers = res.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("same-origin"),
    );
    let csp = format!("default-src 'none'; script-src 'nonce-{nonce}'; style-src 'nonce-{nonce}'; img-src blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'", nonce = session.nonce);
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_str(&csp).expect("hex nonce makes this header valid"),
    );
    res
}

#[derive(Clone, Copy)]
enum PhotoFormat {
    Jpeg,
    Png,
    Webp,
}

impl PhotoFormat {
    fn from_mime(value: &str) -> Option<Self> {
        if value.eq_ignore_ascii_case("image/jpeg") {
            Some(Self::Jpeg)
        } else if value.eq_ignore_ascii_case("image/png") {
            Some(Self::Png)
        } else if value.eq_ignore_ascii_case("image/webp") {
            Some(Self::Webp)
        } else {
            None
        }
    }

    fn prefix_len(self) -> usize {
        match self {
            Self::Jpeg => 3,
            Self::Png => 8,
            Self::Webp => 12,
        }
    }

    fn matches_magic(self, bytes: &[u8]) -> bool {
        match self {
            Self::Jpeg => bytes.starts_with(b"\xff\xd8\xff"),
            Self::Png => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
            Self::Webp => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        }
    }
}

async fn read_image(mut incoming: Incoming, format: PhotoFormat) -> Result<Vec<u8>, StatusCode> {
    let mut image: Vec<u8> = Vec::new();
    let mut checked_magic = false;
    while let Some(next) = incoming.frame().await {
        let frame = next.map_err(|_| StatusCode::BAD_REQUEST)?;
        let Ok(data) = frame.into_data() else {
            continue;
        };
        if data.len() > MAX_UPLOAD_BYTES - image.len() {
            return Err(StatusCode::PAYLOAD_TOO_LARGE);
        }
        let needed = image.len() + data.len();
        if needed > image.capacity() {
            let capacity = image
                .capacity()
                .saturating_mul(2)
                .max(4096)
                .max(needed)
                .min(MAX_UPLOAD_BYTES);
            image
                .try_reserve_exact(capacity - image.len())
                .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        }
        image.extend_from_slice(&data);
        if !checked_magic && image.len() >= format.prefix_len() {
            if !format.matches_magic(&image) {
                return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE);
            }
            checked_magic = true;
        }
    }
    if checked_magic {
        Ok(image)
    } else {
        Err(StatusCode::UNSUPPORTED_MEDIA_TYPE)
    }
}

#[cfg(test)]
mod tests;
