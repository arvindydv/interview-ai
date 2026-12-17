//! Client side of WS /v1/live/:sessionId (spec §3.5): heartbeat RTT (E6), reconnect with backoff
//! (B4), and time-to-first-token measured here, where the orchestrator will send questions from.

use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tauri::async_runtime::JoinHandle;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, http::header, Message};

use crate::{
    audio::{self, Capture, Source},
    auth::Auth,
    config,
};


/// No message from the server for this long (it pongs every 5 s heartbeat) means the link is dead.
const DEAD_AFTER: Duration = Duration::from_secs(20);
/// Opening the connection, or handing one message to it, takes far less than this on any link that can
/// carry live audio. Without a limit a dropped network leaves either waiting for many minutes, and
/// while a write waits the DEAD_AFTER check can't run.
const NET_TIMEOUT: Duration = Duration::from_secs(10);
/// A capture that ran this long before failing was healthy: its next retry is quick again.
const CAPTURE_HEALTHY: Duration = Duration::from_secs(30);

/// How long one message may take to send: screenshots are megabytes, and slow uplinks exist (25 KB/s).
fn send_limit(bytes: usize) -> Duration {
    NET_TIMEOUT + Duration::from_secs(bytes as u64 / 25_000)
}

/// How long to wait before opening a failed capture again: at once after a device switch, then
/// slower while the device stays unavailable. It never gives up while the interview runs.
fn capture_retry_delay(failures: u32) -> Duration {
    Duration::from_millis((300u64 << failures.min(5)).min(5_000))
}

#[derive(Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LiveStatus {
    pub state: &'static str,
    pub session_id: Option<String>,
    pub rtt_ms: Option<u64>,
    pub error: Option<String>,
    /// When the user started this session (Unix ms), kept through reconnects so every window shows the
    /// same session timer.
    pub started_at: Option<u64>,
}

/// Capture state of one audio source, as shown on the overlay.
#[derive(Clone, Serialize)]
pub struct SourceStatus {
    /// The user wants this source (toggled on the overlay).
    pub enabled: bool,
    /// "off", "starting", "on" (capturing) or "error".
    pub state: &'static str,
    pub error: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioStatus {
    pub interviewer: SourceStatus,
    pub you: SourceStatus,
    /// Answer finished interviewer questions without a key press.
    pub auto_answer: bool,
}

impl Default for AudioStatus {
    fn default() -> Self {
        let on = || SourceStatus { enabled: true, state: "off", error: None };
        Self { interviewer: on(), you: on(), auto_answer: true }
    }
}

impl AudioStatus {
    fn source(&mut self, source: Source) -> &mut SourceStatus {
        match source {
            Source::Interviewer => &mut self.interviewer,
            Source::You => &mut self.you,
        }
    }

    /// The `listen` message: transcribe the sources that are actually capturing.
    fn listen_message(&self) -> String {
        let sources: Vec<&str> = Source::ALL
            .into_iter()
            .filter(|s| match s {
                Source::Interviewer => self.interviewer.state == "on",
                Source::You => self.you.state == "on",
            })
            .map(Source::name)
            .collect();
        json!({ "type": "listen", "sources": sources, "autoAnswer": self.auto_answer }).to_string()
    }
}

enum Outgoing {
    Text(String),
    Audio(Vec<u8>),
}

/// Reopening one source's capture after it failed.
#[derive(Default)]
struct Retry {
    /// Failures in a row.
    failures: u32,
    started: Option<Instant>,
    /// Identifies the latest scheduled retry, so an older one that wakes up later does nothing.
    scheduled: u64,
}

#[derive(Default)]
struct Inner {
    status: LiveStatus,
    tx: Option<mpsc::UnboundedSender<Outgoing>>,
    task: Option<JoinHandle<()>>,
    asked_at: HashMap<String, Instant>,
    audio: AudioStatus,
    captures: HashMap<Source, Capture>,
    retries: HashMap<Source, Retry>,
    /// Bumped on every connect/disconnect, so a capture that finishes opening late can tell it is stale.
    generation: u64,
    started_at: Option<u64>,
}

#[derive(Clone, Default)]
pub struct Live(Arc<Mutex<Inner>>);

impl Live {
    pub fn status(&self) -> LiveStatus {
        let s = self.0.lock().unwrap().status.clone();
        if s.state.is_empty() { LiveStatus { state: "disconnected", ..s } } else { s }
    }

    fn set_status(&self, app: &AppHandle, mut status: LiveStatus) {
        {
            let mut inner = self.0.lock().unwrap();
            status.started_at = inner.started_at;
            inner.status = status.clone();
        }
        let _ = app.emit("live:status", status);
    }

    fn patch_status(&self, app: &AppHandle, f: impl FnOnce(&mut LiveStatus)) {
        let mut s = self.status();
        f(&mut s);
        self.set_status(app, s);
    }

    pub fn connect(&self, app: AppHandle) {
        self.disconnect(&app);
        // Set before the task starts, so its first status update already carries it.
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
        self.0.lock().unwrap().started_at = Some(now.as_millis() as u64);
        let session_id = format!("dev-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
        let (tx, rx) = mpsc::unbounded_channel();
        let this = self.clone();
        let task = tauri::async_runtime::spawn({
            let app = app.clone();
            async move { this.run(app, session_id, rx).await }
        });
        {
            let mut inner = self.0.lock().unwrap();
            inner.tx = Some(tx);
            inner.task = Some(task);
            inner.generation += 1;
        }
        // The interview is live: start listening.
        self.sync_audio(&app);
    }

    pub fn disconnect(&self, app: &AppHandle) {
        let (task, captures) = {
            let mut inner = self.0.lock().unwrap();
            inner.tx = None;
            inner.asked_at.clear();
            inner.generation += 1;
            inner.started_at = None;
            inner.retries.clear();
            for s in Source::ALL {
                let status = inner.audio.source(s);
                status.state = "off";
                status.error = None;
            }
            (inner.task.take(), std::mem::take(&mut inner.captures))
        };
        if let Some(t) = task {
            t.abort();
        }
        drop(captures);
        self.emit_audio(app);
        self.set_status(app, LiveStatus { state: "disconnected", ..Default::default() });
    }

    // ---- audio ----------------------------------------------------------------------------------

    pub fn audio_status(&self) -> AudioStatus {
        self.0.lock().unwrap().audio.clone()
    }

    fn emit_audio(&self, app: &AppHandle) {
        let _ = app.emit("audio:status", self.audio_status());
    }

    /// Turns sources on or off and sets auto-answer (overlay toggles).
    pub fn set_audio(&self, app: &AppHandle, interviewer: bool, you: bool, auto_answer: bool) {
        {
            let mut inner = self.0.lock().unwrap();
            inner.audio.interviewer.enabled = interviewer;
            inner.audio.you.enabled = you;
            inner.audio.auto_answer = auto_answer;
        }
        self.sync_audio(app);
    }

    /// Starts or stops captures to match what's enabled, while a session is running. Device opening
    /// can block, so it happens on a blocking thread.
    fn sync_audio(&self, app: &AppHandle) {
        let (start, stop, generation) = {
            let mut inner = self.0.lock().unwrap();
            let in_session = inner.tx.is_some();
            let mut start = Vec::new();
            let mut stop = Vec::new();
            for s in Source::ALL {
                let wanted = in_session && inner.audio.source(s).enabled;
                let running = inner.captures.contains_key(&s);
                if wanted && !running && inner.audio.source(s).state != "starting" {
                    inner.audio.source(s).state = "starting";
                    inner.audio.source(s).error = None;
                    start.push(s);
                } else if !wanted && running {
                    stop.extend(inner.captures.remove(&s));
                    inner.audio.source(s).state = "off";
                } else if !wanted {
                    inner.audio.source(s).state = "off";
                    inner.audio.source(s).error = None;
                }
            }
            (start, stop, inner.generation)
        };
        drop(stop);
        self.emit_audio(app);
        self.send_listen();
        for source in start {
            let (this, app) = (self.clone(), app.clone());
            tauri::async_runtime::spawn_blocking(move || this.start_capture(&app, source, generation));
        }
    }

    fn start_capture(&self, app: &AppHandle, source: Source, generation: u64) {
        let dead = Arc::new(AtomicBool::new(false));
        let sink: audio::Sink = {
            let this = self.clone();
            std::sync::Arc::new(move |frame| this.send_audio(frame))
        };
        let on_fail: audio::OnFail = {
            let (this, app, dead) = (self.clone(), app.clone(), dead.clone());
            Box::new(move |error| {
                dead.store(true, Ordering::SeqCst);
                this.capture_failed(&app, source, generation, error)
            })
        };
        let result = audio::start(source, sink, on_fail);
        let failed = result.is_err();
        {
            let mut inner = self.0.lock().unwrap();
            if inner.generation != generation || !inner.audio.source(source).enabled {
                return; // the session ended (or the source was turned off) meanwhile; drops the capture
            }
            match result {
                // It already failed, before it could be stored: capture_failed opens it again.
                Ok(_) if dead.load(Ordering::SeqCst) => {
                    let status = inner.audio.source(source);
                    status.state = "error";
                    status.error.get_or_insert_with(|| "The audio device stopped.".into());
                }
                Ok(capture) => {
                    inner.captures.insert(source, capture);
                    inner.retries.entry(source).or_default().started = Some(Instant::now());
                    inner.audio.source(source).state = "on";
                }
                Err(error) => {
                    log::warn!("audio {}: {error}", source.name());
                    let status = inner.audio.source(source);
                    status.state = "error";
                    status.error = Some(error);
                }
            }
        }
        self.emit_audio(app);
        self.send_listen();
        if failed {
            self.retry_capture(app, source, generation);
        }
    }

    /// Opens a failed capture again after a short wait, for as long as the interview runs and the
    /// source is on. Headsets connect, disconnect and fall asleep during an interview; without this,
    /// one such change meant nothing more was heard until the user toggled the source.
    fn retry_capture(&self, app: &AppHandle, source: Source, generation: u64) {
        let (delay, scheduled) = {
            let mut inner = self.0.lock().unwrap();
            if inner.generation != generation {
                return;
            }
            let retry = inner.retries.entry(source).or_default();
            if retry.started.take().is_some_and(|at| at.elapsed() >= CAPTURE_HEALTHY) {
                retry.failures = 0;
            }
            let delay = capture_retry_delay(retry.failures);
            retry.failures += 1;
            retry.scheduled += 1;
            (delay, retry.scheduled)
        };
        let (this, app) = (self.clone(), app.clone());
        tauri::async_runtime::spawn_blocking(move || {
            std::thread::sleep(delay);
            {
                let mut inner = this.0.lock().unwrap();
                let current = inner.generation == generation
                    && inner.retries.get(&source).is_some_and(|r| r.scheduled == scheduled)
                    && !inner.captures.contains_key(&source);
                let status = inner.audio.source(source);
                // Turned off, or already being opened by the toggle, meanwhile: nothing to do.
                if !current || !status.enabled || status.state != "error" {
                    return;
                }
                status.state = "starting";
            }
            log::info!("audio {}: opening it again", source.name());
            this.start_capture(&app, source, generation);
        });
    }

    fn capture_failed(&self, app: &AppHandle, source: Source, generation: u64, error: String) {
        log::warn!("audio {}: {error}", source.name());
        let capture = {
            let mut inner = self.0.lock().unwrap();
            if inner.generation != generation {
                return;
            }
            let status = inner.audio.source(source);
            status.state = "error";
            status.error = Some(error);
            inner.captures.remove(&source)
        };
        // Dropped from another thread: a capture can't join its own thread.
        if let Some(capture) = capture {
            std::thread::spawn(move || drop(capture));
        }
        self.emit_audio(app);
        self.send_listen();
        self.retry_capture(app, source, generation);
    }

    fn send_audio(&self, frame: Vec<u8>) {
        let inner = self.0.lock().unwrap();
        if inner.status.state == "connected" {
            if let Some(tx) = &inner.tx {
                let _ = tx.send(Outgoing::Audio(frame));
            }
        }
    }

    /// Tells the server which sources to transcribe (also re-sent on every reconnect).
    fn send_listen(&self) {
        let inner = self.0.lock().unwrap();
        if inner.status.state == "connected" {
            if let Some(tx) = &inner.tx {
                let _ = tx.send(Outgoing::Text(inner.audio.listen_message()));
            }
        }
    }

    fn send(&self, msg: Value) -> Result<(), String> {
        let inner = self.0.lock().unwrap();
        if inner.status.state != "connected" {
            return Err("Live channel is not connected".into());
        }
        inner
            .tx
            .as_ref()
            .ok_or("Live channel is not connected")?
            .send(Outgoing::Text(msg.to_string()))
            .map_err(|e| e.to_string())
    }

    /// Sends a question, optionally with screenshots (base64 JPEGs, spec D3/D4).
    pub fn ask(&self, app: &AppHandle, text: &str, images: Vec<String>) -> Result<String, String> {
        let turn_id = uuid::Uuid::new_v4().to_string();
        let text: String = text.chars().take(4000).collect();
        let image_count = images.len();
        let images: Vec<Value> = images
            .into_iter()
            .map(|data| json!({ "mediaType": "image/jpeg", "data": data }))
            .collect();
        let mut msg = json!({ "type": "ask", "turnId": turn_id, "text": text });
        if !images.is_empty() {
            msg["images"] = Value::Array(images);
        }
        self.send(msg)?;
        self.0.lock().unwrap().asked_at.insert(turn_id.clone(), Instant::now());
        // Lets every window label the answer with its question (and show it in the transcript strip).
        let _ = app.emit("live:asked", json!({ "turnId": turn_id, "text": text, "imageCount": image_count }));
        Ok(turn_id)
    }

    pub fn cancel(&self, turn_id: &str) -> Result<(), String> {
        self.0.lock().unwrap().asked_at.remove(turn_id);
        self.send(json!({ "type": "cancel", "turnId": turn_id }))
    }

    async fn run(self, app: AppHandle, session_id: String, mut rx: mpsc::UnboundedReceiver<Outgoing>) {
        let mut attempts: u32 = 0;
        loop {
            let state = if attempts == 0 { "connecting" } else { "reconnecting" };
            self.set_status(&app, LiveStatus { state, session_id: Some(session_id.clone()), ..Default::default() });

            if let Err(error) = self.session(&app, &session_id, &mut rx, &mut attempts).await {
                log::warn!("live channel: {error}");
                self.patch_status(&app, |s| s.error = Some(error));
            }
            // Exponential backoff capped at 10 s.
            let delay = Duration::from_millis((500u64 << attempts.min(5)).min(10_000));
            attempts += 1;
            self.patch_status(&app, |s| {
                s.state = "reconnecting";
                s.rtt_ms = None;
            });
            tokio::time::sleep(delay).await;
        }
    }

    /// One connection lifetime. Returns when the socket closes or fails.
    async fn session(
        &self,
        app: &AppHandle,
        session_id: &str,
        rx: &mut mpsc::UnboundedReceiver<Outgoing>,
        attempts: &mut u32,
    ) -> Result<(), String> {
        let token = app.state::<Auth>().access_token().await.map_err(|e| e.to_string())?;
        let url = format!("{}/v1/live/{session_id}", config::API_URL.replacen("http", "ws", 1));
        let mut req = url.into_client_request().map_err(|e| e.to_string())?;
        req.headers_mut().insert(
            header::AUTHORIZATION,
            format!("Bearer {token}").parse().map_err(|_| "bad token".to_string())?,
        );
        // TCP_NODELAY: audio frames, pings and questions are small, latency-critical writes that
        // Nagle's algorithm would otherwise hold back waiting for the previous segment's ACK.
        let (ws, _) = timed("connecting", NET_TIMEOUT, tokio_tungstenite::connect_async_with_config(req, None, true)).await?;
        let (mut write, mut read) = ws.split();
        *attempts = 0;
        // Audio queued before the connection dropped is stale by now; keep anything else.
        let mut pending = Vec::new();
        while let Ok(out) = rx.try_recv() {
            if let Outgoing::Text(text) = out {
                pending.push(text);
            }
        }
        let listen = self.0.lock().unwrap().audio.listen_message();
        for text in std::iter::once(listen).chain(pending) {
            timed("sending", send_limit(text.len()), write.send(Message::text(text))).await?;
        }
        self.set_status(app, LiveStatus { state: "connected", session_id: Some(session_id.into()), ..Default::default() });

        let started = Instant::now();
        let mut heartbeat = tokio::time::interval(Duration::from_secs(5));
        // The server answers every ping. Silence for this long means the connection is dead even if
        // the socket still looks open (Wi-Fi switch, laptop sleep, a proxy dropping it): reconnect
        // instead of sitting "connected" while no question gets answered.
        let mut last_heard = Instant::now();
        loop {
            tokio::select! {
                incoming = read.next() => match incoming {
                    Some(Ok(Message::Text(text))) => {
                        last_heard = Instant::now();
                        self.on_message(app, text.as_str(), started)
                    }
                    Some(Ok(Message::Close(_))) | None => return Err("Connection closed".into()),
                    Some(Err(e)) => return Err(e.to_string()),
                    Some(Ok(_)) => last_heard = Instant::now(),
                },
                Some(out) = rx.recv() => {
                    let msg = match out {
                        Outgoing::Text(text) => Message::text(text),
                        Outgoing::Audio(frame) => Message::binary(frame),
                    };
                    timed("sending", send_limit(msg.len()), write.send(msg)).await?;
                }
                _ = heartbeat.tick() => {
                    if last_heard.elapsed() > DEAD_AFTER {
                        return Err("No reply from the server; reconnecting".into());
                    }
                    let t = started.elapsed().as_millis() as u64;
                    let ping = json!({ "type": "ping", "t": t }).to_string();
                    timed("sending", NET_TIMEOUT, write.send(Message::text(ping))).await?;
                }
            }
        }
    }

    fn on_message(&self, app: &AppHandle, text: &str, started: Instant) {
        let Ok(mut msg) = serde_json::from_str::<Value>(text) else { return };
        match msg["type"].as_str() {
            Some("pong") => {
                // `t` is our own monotonic timestamp echoed back, so no clock skew.
                if let Some(t) = msg["t"].as_u64() {
                    let rtt = (started.elapsed().as_millis() as u64).saturating_sub(t);
                    self.patch_status(app, |s| s.rtt_ms = Some(rtt));
                }
            }
            Some("token") => {
                let turn = msg["turnId"].as_str().unwrap_or_default().to_owned();
                if let Some(at) = self.0.lock().unwrap().asked_at.remove(&turn) {
                    msg["ttftMs"] = json!(at.elapsed().as_millis() as u64);
                }
            }
            // A question the server heard and is answering on its own (auto-answer): label it like
            // a question asked from this app. `replaces`: the answer to the first half of the same
            // question, which the windows drop.
            Some("question") => {
                let _ = app.emit(
                    "live:asked",
                    json!({ "turnId": msg["turnId"], "text": msg["text"], "imageCount": 0, "auto": true, "replaces": msg["replaces"] }),
                );
            }
            Some("done") | Some("error") => {
                if let Some(turn) = msg["turnId"].as_str() {
                    self.0.lock().unwrap().asked_at.remove(turn);
                } else if let Some(message) = trial_ended(&msg) {
                    // Out of free minutes: end the session so nothing keeps running (or counting) and
                    // the windows go back to "Start interview".
                    let (this, app) = (self.clone(), app.clone());
                    tauri::async_runtime::spawn(async move {
                        this.disconnect(&app);
                        this.patch_status(&app, |s| s.error = Some(message));
                    });
                }
            }
            _ => {}
        }
        let _ = app.emit("live:message", msg);
    }
}

/// Runs one network step with a time limit, so a dead link ends the connection (and it reconnects).
async fn timed<T, E: std::fmt::Display>(
    what: &str,
    limit: Duration,
    step: impl std::future::Future<Output = Result<T, E>>,
) -> Result<T, String> {
    match tokio::time::timeout(limit, step).await {
        Ok(result) => result.map_err(|e| e.to_string()),
        Err(_) => Err(format!("The network is not responding ({what})")),
    }
}

/// The reason to show when a server message says the free trial ran out (which ends the session).
fn trial_ended(msg: &Value) -> Option<String> {
    let session_wide = msg["type"] == "error" && msg["turnId"].is_null();
    (session_wide && msg["code"] == "trial_ended").then(|| {
        msg["message"].as_str().unwrap_or("Your free trial minutes are used up.").to_owned()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_capture_is_retried_at_once_then_slower_but_forever() {
        assert_eq!(capture_retry_delay(0), Duration::from_millis(300));
        assert_eq!(capture_retry_delay(1), Duration::from_millis(600));
        assert_eq!(capture_retry_delay(1_000), Duration::from_secs(5));
    }

    #[test]
    fn a_network_step_that_never_finishes_fails() {
        tauri::async_runtime::block_on(async {
            tokio::time::timeout(NET_TIMEOUT * 2, async {
                let stuck = std::future::pending::<Result<(), String>>();
                assert!(timed("sending", Duration::from_millis(50), stuck).await.is_err());
                assert_eq!(timed("sending", NET_TIMEOUT, async { Ok::<_, String>(1) }).await, Ok(1));
            })
            .await
            .expect("timed() must end by itself");
        });
    }

    #[test]
    fn trial_ended_ends_the_session() {
        let msg = json!({ "type": "error", "code": "trial_ended", "message": "Used up." });
        assert_eq!(trial_ended(&msg).as_deref(), Some("Used up."));
        let no_message = json!({ "type": "error", "code": "trial_ended" });
        assert_eq!(trial_ended(&no_message).as_deref(), Some("Your free trial minutes are used up."));
    }

    #[test]
    fn other_messages_do_not_end_the_session() {
        // A refused question carries a turnId: the answer shows the error, the session is ended by the
        // session-wide message instead.
        assert!(trial_ended(&json!({ "type": "error", "turnId": "t1", "code": "trial_ended", "message": "x" })).is_none());
        assert!(trial_ended(&json!({ "type": "error", "code": "daily_limit", "message": "x" })).is_none());
        assert!(trial_ended(&json!({ "type": "trial", "trial": { "totalSeconds": 600, "usedSeconds": 600 } })).is_none());
        assert!(trial_ended(&json!({ "type": "done", "turnId": "t1" })).is_none());
    }
}
