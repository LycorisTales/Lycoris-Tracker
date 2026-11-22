//! Lycoris Tracker: the tracker page in an app window. The page comes from
//! `web/`; the game's Data Feed reaches it through Rust, not the web view:
//! the feed's Server-Sent Events arrive as `feed` app events, and the disc's
//! art as the `art` link scheme. Requests from Rust are not bound by the web
//! view's rules for plain `http://` addresses, so a game on another device of
//! the local network works the same as one on this computer.
//!
//! The game is found at the first Data Feed port on this computer, or at the
//! address given with `--address HOST:PORT` (or `LYCORIS_FEED`).

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::error::Error;
use std::io::{BufRead, BufReader, Read};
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
    wanted: Option<String>,
    /// The address of the game now connected.
    current: Mutex<Option<String>>,
    /// Bumped to drop the connection and start again (a page reload needs
    /// the whole state, which the game sends on a new connection).
    generation: AtomicU64,
    started: AtomicBool,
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

/// The first port on this computer answering as a Data Feed.
fn find_local() -> Option<String> {
    let agent = agent(Duration::from_millis(800));
    PORTS
        .map(|port| format!("127.0.0.1:{port}"))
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
        let address = feed.wanted.clone().or_else(find_local);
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
    // The game sends a keep-alive line now and then; a minute of silence
    // means the connection is gone.
    let response = agent(Duration::from_secs(60))
        .get(&format!("http://{address}/feed"))
        .call()?;
    let reader = BufReader::new(response.into_reader());
    let (mut kind, mut data) = (String::new(), String::new());
    for line in reader.lines() {
        if feed.generation.load(Ordering::SeqCst) != generation {
            break;
        }
        let line = line?;
        if line.is_empty() {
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
        } else if let Some(rest) = line.strip_prefix("event:") {
            kind = rest.trim().to_owned();
        } else if let Some(rest) = line.strip_prefix("data:") {
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(rest.strip_prefix(' ').unwrap_or(rest));
        }
    }
    Ok(())
}

/// Starts the feed the first time the page asks; later asks (a reload) make
/// it reconnect so the page gets the whole state again.
#[tauri::command]
fn feed_start(app: tauri::AppHandle, feed: tauri::State<'_, Arc<Feed>>) {
    if feed.started.swap(true, Ordering::SeqCst) {
        feed.generation.fetch_add(1, Ordering::SeqCst);
        return;
    }
    let feed = Arc::clone(&feed);
    std::thread::spawn(move || run(&app, &feed));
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
    let Some(address) = known.or_else(|| feed.wanted.clone()).or_else(find_local) else {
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

fn main() {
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
        wanted,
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
        .invoke_handler(tauri::generate_handler![feed_start])
        .register_asynchronous_uri_scheme_protocol("art", move |_context, request, responder| {
            let path = unescape(request.uri().path().trim_start_matches('/'));
            if let Ok(jobs) = jobs.lock() {
                let _ = jobs.send((path, responder));
            }
        })
        .run(tauri::generate_context!());
    if let Err(error) = result {
        eprintln!("Lycoris Tracker: {error}");
    }
}
