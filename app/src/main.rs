//! Lycoris Tracker: the tracker page in an app window. The page comes from
//! `web/`; the game's Data Feed reaches it through Rust, not the web view:
//! the feed's Server-Sent Events arrive as `feed` app events, and the disc's
//! art as the `art` link scheme. Requests from Rust are not bound by the web
//! view's rules for plain `http://` addresses, so a game on another device of
//! the local network works the same as one on this computer.
//!
//! The game is found at the address typed on the page (remembered there), the
//! one given with `--address HOST[:PORT]` (or `LYCORIS_FEED`), or else at the
//! first Data Feed port on this computer. An address without a port tries the
//! game's ports in turn.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::error::Error;
use std::io::{BufRead, BufReader, Read};
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::Emitter;

/// The game's Data Feed ports, tried in order on this computer.
const PORTS: std::ops::RangeInclusive<u16> = 47100..=47109;
/// The most an art file may be.
const ART_LIMIT: u64 = 16 * 1024 * 1024;
/// Art requests in flight at once: the game takes a few connections at a
/// time (as a browser would open), and refuses some past its limit.
const ART_WORKERS: usize = 4;

type ArtJob = (String, tauri::UriSchemeResponder);

#[derive(Default)]
struct Feed {
    /// The address asked for, if any; otherwise this computer's ports.
    wanted: Mutex<Option<String>>,
    /// The address of the game now connected.
    current: Mutex<Option<String>>,
    /// Bumped to drop the connection and start again (a page reload needs
    /// the whole state, which the game sends on a new connection).
    generation: AtomicU64,
    started: AtomicBool,
    /// An address given at launch, which the page's box does not override.
    from_launch: bool,
}

#[derive(Clone, serde::Serialize)]
struct FeedMessage {
    kind: String,
    data: String,
}

fn agent(read: Duration) -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_millis(800))
        .timeout_read(read)
        .build()
}

/// The address of a Data Feed: `host:port` as given, or the first of the
/// game's ports answering on `host` (this computer when none is given).
fn find(wanted: Option<&str>, moved_on: impl Fn() -> bool) -> Option<String> {
    let host = wanted.unwrap_or("127.0.0.1");
    if host.contains(':') {
        return Some(host.to_owned());
    }
    let agent = agent(Duration::from_millis(800));
    PORTS
        .map(|port| format!("{host}:{port}"))
        .take_while(|_| !moved_on())
        .find(|address| {
            agent
                .get(&format!("http://{address}/feed"))
                .call()
                .is_ok_and(|response| {
                    response
                        .header("content-type")
                        .is_some_and(|kind| kind.starts_with("text/event-stream"))
                })
        })
}

/// Connects, forwards events until the connection ends or a restart is
/// asked for, then tries again; the page hears `error` between connections.
fn run(app: &tauri::AppHandle, feed: &Feed) {
    loop {
        let generation = feed.generation.load(Ordering::SeqCst);
        let wanted = feed.wanted.lock().ok().and_then(|wanted| wanted.clone());
        let address = find(wanted.as_deref(), || {
            feed.generation.load(Ordering::SeqCst) != generation
        });
        if let Ok(mut current) = feed.current.lock() {
            current.clone_from(&address);
        }
        if let Some(address) = address {
            let _ = stream(app, feed, &address, generation);
        }
        let _ = app.emit(
            "feed",
            FeedMessage {
                kind: "error".into(),
                data: String::new(),
            },
        );
        if feed.generation.load(Ordering::SeqCst) == generation {
            std::thread::sleep(Duration::from_secs(2));
        }
    }
}

fn stream(
    app: &tauri::AppHandle,
    feed: &Feed,
    address: &str,
    generation: u64,
) -> Result<(), Box<dyn Error>> {
    // Reads wake every second to see whether the page asked for another
    // address; the game sends a keep-alive line now and then, so a minute of
    // silence means the connection is gone.
    let response = agent(Duration::from_secs(1))
        .get(&format!("http://{address}/feed"))
        .call()?;
    let mut reader = BufReader::new(response.into_reader());
    let (mut kind, mut data, mut line) = (String::new(), String::new(), String::new());
    let mut heard = std::time::Instant::now();
    loop {
        if feed.generation.load(Ordering::SeqCst) != generation {
            break;
        }
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => heard = std::time::Instant::now(),
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
                ) =>
            {
                // A partial line stays in `line` for the next read.
                if heard.elapsed() > Duration::from_secs(60) {
                    break;
                }
                continue;
            }
            Err(error) => return Err(error.into()),
        }
        if !line.ends_with('\n') {
            continue;
        }
        let text = line.trim_end_matches(['\r', '\n']).to_owned();
        line.clear();
        if text.is_empty() {
            if !data.is_empty() || !kind.is_empty() {
                let kind = if kind.is_empty() {
                    "message".into()
                } else {
                    std::mem::take(&mut kind)
                };
                app.emit(
                    "feed",
                    FeedMessage {
                        kind,
                        data: std::mem::take(&mut data),
                    },
                )?;
            }
        } else if let Some(rest) = text.strip_prefix("event:") {
            kind = rest.trim().to_owned();
        } else if let Some(rest) = text.strip_prefix("data:") {
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(rest.strip_prefix(' ').unwrap_or(rest));
        }
    }
    Ok(())
}

/// Sets the address the page remembers (empty: this computer), unless one
/// was given at launch.
fn want(feed: &Feed, address: &str) {
    let address = address.trim();
    if let Ok(mut wanted) = feed.wanted.lock() {
        *wanted = (!address.is_empty()).then(|| address.to_owned());
    }
}

/// Starts the feed the first time the page asks; later asks (a reload) make
/// it reconnect so the page gets the whole state again.
#[tauri::command]
fn feed_start(app: tauri::AppHandle, feed: tauri::State<'_, Arc<Feed>>, address: Option<String>) {
    if !feed.from_launch {
        want(&feed, address.as_deref().unwrap_or(""));
    }
    if feed.started.swap(true, Ordering::SeqCst) {
        feed.generation.fetch_add(1, Ordering::SeqCst);
        return;
    }
    let feed = Arc::clone(&feed);
    std::thread::spawn(move || run(&app, &feed));
}

/// The page's address box: connect there now (empty: this computer).
#[tauri::command]
fn feed_address(feed: tauri::State<'_, Arc<Feed>>, address: String) {
    want(&feed, &address);
    if let Ok(mut current) = feed.current.lock() {
        *current = None;
    }
    feed.generation.fetch_add(1, Ordering::SeqCst);
}

/// `%XX` escapes in a link path, as the web view writes them.
fn unescape(path: &str) -> String {
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && let Some(hex) = path.get(index + 1..index + 3)
            && let Ok(byte) = u8::from_str_radix(hex, 16)
        {
            out.push(byte);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// An art file from the connected game, or 404.
fn art(feed: &Feed, path: &str) -> tauri::http::Response<Vec<u8>> {
    let missing = || {
        tauri::http::Response::builder()
            .status(404)
            .header("Access-Control-Allow-Origin", "*")
            .body(Vec::new())
            .unwrap_or_default()
    };
    // Art asked for before the feed has found the game looks for it too.
    let known = feed.current.lock().ok().and_then(|current| current.clone());
    let wanted = feed.wanted.lock().ok().and_then(|wanted| wanted.clone());
    let Some(address) = known.or_else(|| find(wanted.as_deref(), || false)) else {
        return missing();
    };
    let Ok(response) = agent(Duration::from_secs(30))
        .get(&format!("http://{address}/art/{path}"))
        .call()
    else {
        return missing();
    };
    let kind = response
        .header("content-type")
        .unwrap_or("application/octet-stream")
        .to_owned();
    let mut body = Vec::new();
    if response
        .into_reader()
        .take(ART_LIMIT)
        .read_to_end(&mut body)
        .is_err()
    {
        return missing();
    }
    tauri::http::Response::builder()
        .status(200)
        .header("Content-Type", kind)
        .header("Access-Control-Allow-Origin", "*")
        .body(body)
        .unwrap_or_else(|_| missing())
}

// A release build launched from Explorer has no console or working webview
// to show a startup error.
#[cfg(all(windows, not(debug_assertions)))]
fn show_startup_error(message: &str) {
    use windows::Win32::UI::WindowsAndMessaging::{MB_ICONERROR, MB_OK, MessageBoxW};
    use windows::core::{HSTRING, w};

    let text = HSTRING::from(message);
    // SAFETY: Both strings outlive the modal call. No owner window is needed.
    unsafe {
        MessageBoxW(None, &text, w!("LycorisTracker"), MB_OK | MB_ICONERROR);
    }
}

fn main() -> ExitCode {
    let mut args = std::env::args().skip(1);
    let mut wanted = std::env::var("LYCORIS_FEED")
        .ok()
        .filter(|value| !value.is_empty());
    while let Some(arg) = args.next() {
        if arg == "--address" {
            wanted = args.next();
        } else if let Some(value) = arg.strip_prefix("--address=") {
            wanted = Some(value.to_owned());
        }
    }
    let feed = Arc::new(Feed {
        from_launch: wanted.is_some(),
        wanted: Mutex::new(wanted),
        ..Feed::default()
    });
    let (jobs, queue) = std::sync::mpsc::channel::<ArtJob>();
    let queue = Arc::new(Mutex::new(queue));
    for _ in 0..ART_WORKERS {
        let (feed, queue) = (Arc::clone(&feed), Arc::clone(&queue));
        std::thread::spawn(move || {
            loop {
                let job = queue.lock().ok().and_then(|queue| queue.recv().ok());
                let Some((path, responder)) = job else { break };
                responder.respond(art(&feed, &path));
            }
        });
    }
    let jobs = Mutex::new(jobs);
    let result = tauri::Builder::default()
        .manage(feed)
        .invoke_handler(tauri::generate_handler![feed_start, feed_address])
        .register_asynchronous_uri_scheme_protocol("art", move |_context, request, responder| {
            let path = unescape(request.uri().path().trim_start_matches('/'));
            if let Ok(jobs) = jobs.lock() {
                let _ = jobs.send((path, responder));
            }
        })
        .run(tauri::generate_context!());
    if let Err(error) = result {
        let message = format!("LycorisTracker could not start.\n\n{error}");
        eprintln!("{message}");
        #[cfg(all(windows, not(debug_assertions)))]
        show_startup_error(&message);
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}
