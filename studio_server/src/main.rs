use std::collections::{HashMap, VecDeque};
use std::env;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, ErrorKind, Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const SERVER_NAME: &str = "aeterna-3d-studio-server";
const SERVER_VERSION: &str = "1.0.0";
const DEFAULT_PORT: u16 = 8737;
const STREAM_BUF_SIZE: usize = 65_536; // 64 KiB zero-bloat streaming buffer
const MAX_HEADER_BYTES: usize = 65_536; // 64 KiB max HTTP header block
const MAX_JSON_BODY_BYTES: usize = 65_536; // 64 KiB max JSON API payload
const MAX_UPLOAD_BYTES: usize = 32 * 1024 * 1024; // 32 MiB max upload size
const MAX_LOG_LINES: usize = 40;
const MAX_CONCURRENT_CONNS: usize = 32;

const ALLOWED_SCENES: &[&str] = &[
    "book-hero",
    "book-spread",
    "book-dna",
    "book-trailer",
    "infinity-solo",
    "book-infinity",
    "cover-orbit",
    "tumor-hand",
    "chaos-gif",
];

const ALLOWED_LANGS: &[&str] = &["bg", "en"];
const ALLOWED_PRESETS: &[&str] = &["reels", "4k-vertical", "4k-cinema"];
const ALLOWED_UPLOAD_EXTS: &[&str] = &[
    "png", "jpg", "jpeg", "webp", "svg", "gif", "glb", "gltf", "obj", "ply", "stl", "mp4", "webm",
    "wav", "json",
];
const ALLOWED_IMAGE_EXTS: &[&str] = &["png", "jpg", "jpeg", "webp"];

// ---------------------------------------------------------------------------
// Configuration & Tool Registry
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct ServerConfig {
    port: u16,
    root_dir: PathBuf,
    exports_dir: PathBuf,
    hub_dir: PathBuf,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ToolInfo {
    id: &'static str,
    name: &'static str,
    available: bool,
    path: Option<PathBuf>,
    size_bytes: u64,
}

fn discover_tools(hub_dir: &Path) -> Vec<ToolInfo> {
    let specs: &[(&str, &str, &[&str])] = &[
        (
            "m82_reel_forge",
            "M82 3D Reel Forge (CUDA 13.1 RTX 4050 + Zig + Mojo + C11 + Rust)",
            &[
                "tools/aeterna_3d_reel_forge/aeterna-reel-forge.exe",
                ".cargo_shared_target/release/aeterna-reel-forge.exe",
                "bin/aeterna-reel-forge.exe",
            ],
        ),
        (
            "m37_3d_studio",
            "M37 3D Sovereign Studio (AVX-512 Depth/Normal/AO/PLY/OBJ/GLB)",
            &[
                ".cargo_shared_target/release/aeterna_3d_studio.exe",
                "37_AETERNA_3D_SOVEREIGN_STUDIO/target/release/aeterna_3d_studio.exe",
                "bin/aeterna_3d_studio.exe",
            ],
        ),
        (
            "m82_choreographer",
            "M82 Mojo AOT 3D Camera Kinematics Choreographer",
            &[
                "tools/aeterna_3d_reel_forge/aeterna_reel_choreographer.exe",
                "bin/aeterna_reel_choreographer.exe",
            ],
        ),
        (
            "cad_8k",
            "AETERNA 8K CAD Orchestrator",
            &[
                "bin/aeterna_8k_cad_orchestrator.exe",
                ".cargo_shared_target/release/aeterna_8k_cad_orchestrator.exe",
            ],
        ),
        (
            "ram_verifier",
            "AETERNA Rust In-RAM WebGL2 Verifier",
            &[
                "bin/aeterna-ram-verifier.exe",
                ".cargo_shared_target/release/aeterna-ram-verifier.exe",
            ],
        ),
        (
            "voice_forge",
            "AETERNA Voice Forge Native DSP",
            &[
                "bin/aeterna_voice_forge.exe",
                "bin/aeterna-voice-forge.exe",
                "tools/aeterna_voice_forge/aeterna_voice_forge.exe",
                "tools/aeterna_voice_forge/aeterna-voice-forge.exe",
                ".cargo_shared_target/release/aeterna-voice-forge.exe",
            ],
        ),
    ];

    let mut out = Vec::with_capacity(specs.len());
    for (id, name, candidates) in specs {
        let mut found: Option<(PathBuf, u64)> = None;
        for rel in *candidates {
            let candidate = hub_dir.join(rel);
            if let Ok(meta) = fs::metadata(&candidate) {
                if meta.is_file() {
                    found = Some((candidate, meta.len()));
                    break;
                }
            }
        }
        match found {
            Some((path, size_bytes)) => out.push(ToolInfo {
                id,
                name,
                available: true,
                path: Some(path),
                size_bytes,
            }),
            None => out.push(ToolInfo {
                id,
                name,
                available: false,
                path: None,
                size_bytes: 0,
            }),
        }
    }
    out
}

fn find_tool_path(hub_dir: &Path, tool_id: &str) -> Option<PathBuf> {
    discover_tools(hub_dir)
        .into_iter()
        .find(|t| t.id == tool_id && t.available)
        .and_then(|t| t.path)
}

// ---------------------------------------------------------------------------
// Strict 1-Job-At-A-Time Native Job Manager
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum JobStatusKind {
    Idle,
    Running,
    Done,
    Error,
}

impl JobStatusKind {
    fn as_str(self) -> &'static str {
        match self {
            JobStatusKind::Idle => "idle",
            JobStatusKind::Running => "running",
            JobStatusKind::Done => "done",
            JobStatusKind::Error => "error",
        }
    }
}

struct JobState {
    status: JobStatusKind,
    job_id: u64,
    tool: String,
    action: String,
    started_at: Option<Instant>,
    finished_elapsed_ms: u64,
    exit_code: Option<i32>,
    output_url: Option<String>,
    log_tail: VecDeque<String>,
}

impl JobState {
    fn new() -> Self {
        Self {
            status: JobStatusKind::Idle,
            job_id: 0,
            tool: String::new(),
            action: String::new(),
            started_at: None,
            finished_elapsed_ms: 0,
            exit_code: None,
            output_url: None,
            log_tail: VecDeque::with_capacity(MAX_LOG_LINES + 1),
        }
    }

    fn push_log(&mut self, line: String) {
        if self.log_tail.len() >= MAX_LOG_LINES {
            self.log_tail.pop_front();
        }
        self.log_tail.push_back(line);
    }

    fn elapsed_ms(&self) -> u64 {
        match self.status {
            JobStatusKind::Running => self
                .started_at
                .map(|t| t.elapsed().as_millis() as u64)
                .unwrap_or(0),
            _ => self.finished_elapsed_ms,
        }
    }
}

struct ActiveChild {
    pid: u32,
    child: Child,
}

struct AppState {
    cfg: ServerConfig,
    job: Mutex<JobState>,
    active_child: Mutex<Option<ActiveChild>>,
    cancelled: AtomicBool,
    next_job_id: AtomicU64,
    active_conns: AtomicUsize,
}

impl AppState {
    fn new(cfg: ServerConfig) -> Self {
        Self {
            cfg,
            job: Mutex::new(JobState::new()),
            active_child: Mutex::new(None),
            cancelled: AtomicBool::new(false),
            next_job_id: AtomicU64::new(1),
            active_conns: AtomicUsize::new(0),
        }
    }
}

struct JobLaunchSpec {
    tool_id: &'static str,
    action: &'static str,
    program: PathBuf,
    args: Vec<String>,
    cwd: PathBuf,
    expected_output_url: Option<String>,
    post_scan_dir: Option<(PathBuf, &'static str, &'static str)>, // (dir, url_prefix, ext_filter)
}

fn spawn_native_job(state: Arc<AppState>, spec: JobLaunchSpec) -> Result<u64, (u16, String)> {
    let mut guard = state.job.lock().unwrap_or_else(|e| e.into_inner());
    if guard.status == JobStatusKind::Running {
        return Err((
            409,
            "A native GPU/CPU job is already running (strict 1-job-at-a-time lock active)"
                .to_string(),
        ));
    }

    let job_id = state.next_job_id.fetch_add(1, Ordering::SeqCst);
    state.cancelled.store(false, Ordering::SeqCst);

    let mut cmd = Command::new(&spec.program);
    cmd.args(&spec.args)
        .current_dir(&spec.cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            return Err((500, format!("Failed to spawn {}: {}", spec.tool_id, err)));
        }
    };

    let pid = child.id();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    guard.status = JobStatusKind::Running;
    guard.job_id = job_id;
    guard.tool = spec.tool_id.to_string();
    guard.action = spec.action.to_string();
    guard.started_at = Some(Instant::now());
    guard.finished_elapsed_ms = 0;
    guard.exit_code = None;
    guard.output_url = spec.expected_output_url.clone();
    guard.log_tail.clear();
    guard.push_log(format!(
        "[JOB #{}] Spawned {} (pid={}) -> {:?}",
        job_id, spec.tool_id, pid, spec.args
    ));
    drop(guard);

    {
        let mut child_guard = state.active_child.lock().unwrap_or_else(|e| e.into_inner());
        *child_guard = Some(ActiveChild { pid, child });
    }

    let state_runner = Arc::clone(&state);
    thread::spawn(move || {
        let out_handle = stdout.map(|pipe| {
            let st = Arc::clone(&state_runner);
            thread::spawn(move || {
                let reader = BufReader::new(pipe);
                for line in reader.lines().map_while(Result::ok) {
                    let trimmed = line.trim_end().to_string();
                    if !trimmed.is_empty() {
                        let mut g = st.job.lock().unwrap_or_else(|e| e.into_inner());
                        if g.job_id == job_id {
                            g.push_log(trimmed);
                        }
                    }
                }
            })
        });

        let err_handle = stderr.map(|pipe| {
            let st = Arc::clone(&state_runner);
            thread::spawn(move || {
                let reader = BufReader::new(pipe);
                for line in reader.lines().map_while(Result::ok) {
                    let trimmed = line.trim_end().to_string();
                    if !trimmed.is_empty() {
                        let mut g = st.job.lock().unwrap_or_else(|e| e.into_inner());
                        if g.job_id == job_id {
                            g.push_log(format!("[stderr] {}", trimmed));
                        }
                    }
                }
            })
        });

        // Light poll on try_wait so cancel() can lock active_child without blocking
        let exit_code: Option<i32> = loop {
            let maybe_done = {
                let mut cg = state_runner
                    .active_child
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                match cg.as_mut() {
                    Some(ac) if ac.pid == pid => match ac.child.try_wait() {
                        Ok(Some(status)) => {
                            *cg = None;
                            Some(status.code())
                        }
                        Ok(None) => None,
                        Err(_) => {
                            *cg = None;
                            Some(Some(-1))
                        }
                    },
                    _ => Some(Some(-1)),
                }
            };
            if let Some(code) = maybe_done {
                break code;
            }
            thread::sleep(Duration::from_millis(50));
        };

        if let Some(h) = out_handle {
            let _ = h.join();
        }
        if let Some(h) = err_handle {
            let _ = h.join();
        }

        let was_cancelled = state_runner.cancelled.load(Ordering::SeqCst);
        let discovered_url = if !was_cancelled && exit_code == Some(0) {
            spec.post_scan_dir
                .as_ref()
                .and_then(|(dir, prefix, ext)| find_newest_file_url(dir, prefix, ext))
                .or(spec.expected_output_url)
        } else {
            spec.expected_output_url
        };

        let mut g = state_runner.job.lock().unwrap_or_else(|e| e.into_inner());
        if g.job_id == job_id {
            let elapsed = g
                .started_at
                .map(|t| t.elapsed().as_millis() as u64)
                .unwrap_or(0);
            g.finished_elapsed_ms = elapsed;
            g.exit_code = exit_code;
            if was_cancelled {
                g.status = JobStatusKind::Error;
                g.push_log(format!("[JOB #{}] Cancelled by user.", job_id));
            } else if exit_code == Some(0) {
                g.status = JobStatusKind::Done;
                g.output_url = discovered_url;
                g.push_log(format!(
                    "[JOB #{}] Completed successfully in {} ms.",
                    job_id, elapsed
                ));
            } else {
                g.status = JobStatusKind::Error;
                g.push_log(format!(
                    "[JOB #{}] Exited with code {:?} after {} ms.",
                    job_id, exit_code, elapsed
                ));
            }
        }
    });

    Ok(job_id)
}

fn cancel_active_job(state: &Arc<AppState>) -> bool {
    let mut cg = state.active_child.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(ref mut ac) = *cg {
        state.cancelled.store(true, Ordering::SeqCst);
        let pid = ac.pid;
        #[cfg(windows)]
        {
            // Kill full process tree (e.g. ffmpeg/nvenc subprocesses) cleanly
            let _ = Command::new("taskkill")
                .args(["/F", "/T", "/PID", &pid.to_string()])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
        let _ = ac.child.kill();
        let _ = pid;
        return true;
    }
    false
}

fn find_newest_file_url(dir: &Path, url_prefix: &str, ext_filter: &str) -> Option<String> {
    let entries = fs::read_dir(dir).ok()?;
    let mut best: Option<(SystemTime, String)> = None;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let ext_ok = ext_filter.is_empty()
            || path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case(ext_filter))
                .unwrap_or(false);
        if !ext_ok {
            continue;
        }
        let modified = entry
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(UNIX_EPOCH);
        if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
            let replace = match &best {
                Some((prev, _)) => modified >= *prev,
                None => true,
            };
            if replace {
                best = Some((modified, format!("{}/{}", url_prefix.trim_end_matches('/'), name)));
            }
        }
    }
    best.map(|(_, url)| url)
}

// ---------------------------------------------------------------------------
// MIME Types, Range Parsing & Strict Path-Traversal Guard
// ---------------------------------------------------------------------------

fn mime_type_for_path(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "glb" => "model/gltf-binary",
        "gltf" => "model/gltf+json",
        "obj" => "text/plain; charset=utf-8",
        "ply" => "application/octet-stream",
        "stl" => "model/stl",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "wav" => "audio/wav",
        "wasm" => "application/wasm",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn percent_decode(input: &str) -> Result<String, ()> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(());
            }
            let hi = hex_val(bytes[i + 1]).ok_or(())?;
            let lo = hex_val(bytes[i + 2]).ok_or(())?;
            let b = (hi << 4) | lo;
            if b == 0 {
                return Err(());
            }
            out.push(b);
            i += 3;
        } else {
            if bytes[i] == 0 {
                return Err(());
            }
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| ())
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn is_windows_reserved_name(seg: &str) -> bool {
    let stem = seg.split('.').next().unwrap_or(seg);
    let upper = stem.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

#[derive(Debug, PartialEq, Eq)]
enum PathError {
    Forbidden,
    NotFound,
}

/// Strictly resolves a URL/relative path underneath `base_dir`, blocking every
/// path-traversal, backslash, drive-letter, ADS (`:`), and symlink escape attempt.
fn resolve_safe_path(base_dir: &Path, raw_rel_path: &str) -> Result<PathBuf, PathError> {
    let decoded = percent_decode(raw_rel_path).map_err(|_| PathError::Forbidden)?;
    if decoded.contains('\\') || decoded.contains(':') || decoded.contains('\0') {
        return Err(PathError::Forbidden);
    }

    let trimmed = decoded.trim_start_matches('/');
    let mut joined = base_dir.to_path_buf();

    for seg in trimmed.split('/') {
        if seg.is_empty() {
            continue;
        }
        if seg == "." || seg == ".." || seg.contains("..") {
            return Err(PathError::Forbidden);
        }
        if is_windows_reserved_name(seg) {
            return Err(PathError::Forbidden);
        }
        let p = Path::new(seg);
        let mut comps = p.components();
        match (comps.next(), comps.next()) {
            (Some(Component::Normal(_)), None) => joined.push(seg),
            _ => return Err(PathError::Forbidden),
        }
    }

    let canon_base = fs::canonicalize(base_dir).map_err(|_| PathError::NotFound)?;
    let canon_target = fs::canonicalize(&joined).map_err(|_| PathError::NotFound)?;
    if !canon_target.starts_with(&canon_base) {
        return Err(PathError::Forbidden);
    }
    Ok(canon_target)
}

#[derive(Debug, PartialEq, Eq)]
enum RangeResult {
    Satisfiable(u64, u64), // inclusive (start, end)
    Unsatisfiable,
    Invalid,
}

/// Parses RFC 7233 single byte range: `bytes=start-end`, `bytes=start-`, `bytes=-suffix`.
fn parse_range_header(header: &str, total_len: u64) -> RangeResult {
    let h = header.trim();
    let Some(rest) = h.strip_prefix("bytes=") else {
        return RangeResult::Invalid;
    };
    if rest.contains(',') {
        return RangeResult::Invalid;
    }
    let Some((start_s, end_s)) = rest.split_once('-') else {
        return RangeResult::Invalid;
    };
    let start_s = start_s.trim();
    let end_s = end_s.trim();

    if total_len == 0 {
        return RangeResult::Unsatisfiable;
    }

    if start_s.is_empty() {
        // Suffix range: bytes=-N
        let Ok(suffix) = end_s.parse::<u64>() else {
            return RangeResult::Invalid;
        };
        if suffix == 0 {
            return RangeResult::Unsatisfiable;
        }
        let start = total_len.saturating_sub(suffix);
        return RangeResult::Satisfiable(start, total_len - 1);
    }

    let Ok(start) = start_s.parse::<u64>() else {
        return RangeResult::Invalid;
    };
    if start >= total_len {
        return RangeResult::Unsatisfiable;
    }

    if end_s.is_empty() {
        return RangeResult::Satisfiable(start, total_len - 1);
    }

    let Ok(end_req) = end_s.parse::<u64>() else {
        return RangeResult::Invalid;
    };
    if end_req < start {
        return RangeResult::Unsatisfiable;
    }
    let end = end_req.min(total_len - 1);
    RangeResult::Satisfiable(start, end)
}

// ---------------------------------------------------------------------------
// Validation & Sanitization Helpers
// ---------------------------------------------------------------------------

fn validate_scene(s: &str) -> Result<&'static str, String> {
    ALLOWED_SCENES
        .iter()
        .copied()
        .find(|&v| v == s)
        .ok_or_else(|| format!("Invalid scene '{}'. Allowed: {:?}", s, ALLOWED_SCENES))
}

fn validate_lang(s: &str) -> Result<&'static str, String> {
    ALLOWED_LANGS
        .iter()
        .copied()
        .find(|&v| v == s)
        .ok_or_else(|| format!("Invalid lang '{}'. Allowed: {:?}", s, ALLOWED_LANGS))
}

fn validate_preset(s: &str) -> Result<&'static str, String> {
    ALLOWED_PRESETS
        .iter()
        .copied()
        .find(|&v| v == s)
        .ok_or_else(|| format!("Invalid preset '{}'. Allowed: {:?}", s, ALLOWED_PRESETS))
}

fn validate_seconds(val: f64) -> Result<u32, String> {
    if !val.is_finite() {
        return Err("seconds must be a finite number".to_string());
    }
    let rounded = val.round() as i64;
    if !(4..=15).contains(&rounded) {
        return Err(format!("seconds must be between 4 and 15 (got {})", val));
    }
    Ok(rounded as u32)
}

fn validate_logo_size(val: f64) -> Result<u32, String> {
    if !val.is_finite() {
        return Err("size must be a finite number".to_string());
    }
    let rounded = val.round() as i64;
    if !(80..=200).contains(&rounded) {
        return Err(format!("logo size must be between 80 and 200 (got {})", val));
    }
    Ok(rounded as u32)
}

fn sanitize_logo_text(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("logo text must not be empty".to_string());
    }
    let mut cleaned = String::with_capacity(trimmed.len().min(80));
    let mut count = 0usize;
    for ch in trimmed.chars() {
        if count >= 80 {
            break;
        }
        if ch.is_control()
            || matches!(
                ch,
                ';' | '|' | '&' | '$' | '`' | '<' | '>' | '\\' | '"' | '\0'
            )
        {
            return Err(format!("Disallowed character '{}' in logo text", ch));
        }
        cleaned.push(ch);
        count += 1;
    }
    if cleaned.trim().is_empty() {
        return Err("logo text must not be empty".to_string());
    }
    Ok(cleaned)
}

fn validate_glb_variant(raw: &str) -> Result<&'static str, String> {
    match raw {
        "full-hero" => Ok("full-hero"),
        "book-only" | "book" => Ok("book"),
        "book-rings" => Ok("book-rings"),
        "book-dna" => Ok("book-dna"),
        "book-padlock" => Ok("book-padlock"),
        _ => Err(format!(
            "Invalid model-glb variant '{}'. Allowed: full-hero, book-only",
            raw
        )),
    }
}

fn sanitize_upload_filename(raw: &str) -> Result<String, String> {
    let decoded = percent_decode(raw).unwrap_or_else(|_| raw.to_string());
    // Strip any directory path component
    let base = decoded
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim();
    if base.is_empty() {
        return Err("Empty filename".to_string());
    }
    let mut safe = String::with_capacity(base.len().min(96));
    for ch in base.chars() {
        if safe.len() >= 96 {
            break;
        }
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            safe.push(ch);
        } else {
            safe.push('_');
        }
    }
    while safe.starts_with('.') {
        safe.remove(0);
    }
    if safe.is_empty() || safe.contains("..") || is_windows_reserved_name(&safe) {
        return Err("Invalid filename after sanitization".to_string());
    }
    let ext = Path::new(&safe)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if !ALLOWED_UPLOAD_EXTS.contains(&ext.as_str()) {
        return Err(format!(
            "Unsupported file extension '.{}'. Allowed: {:?}",
            ext, ALLOWED_UPLOAD_EXTS
        ));
    }
    Ok(safe)
}

fn has_image_ext(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| ALLOWED_IMAGE_EXTS.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

// ---------------------------------------------------------------------------
// Pure-std JSON Parser & Serializer + Base64 Decoder
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq)]
enum JsonVal {
    Str(String),
    Num(f64),
    Bool(bool),
    Null,
}

impl JsonVal {
    fn as_str(&self) -> Option<&str> {
        match self {
            JsonVal::Str(s) => Some(s.as_str()),
            _ => None,
        }
    }

    fn as_f64(&self) -> Option<f64> {
        match self {
            JsonVal::Num(n) => Some(*n),
            JsonVal::Str(s) => s.trim().parse::<f64>().ok(),
            _ => None,
        }
    }
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn new(s: &'a str) -> Self {
        Self {
            bytes: s.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len()
            && matches!(self.bytes[self.pos], b' ' | b'\t' | b'\r' | b'\n')
        {
            self.pos += 1;
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn parse_object(&mut self) -> Result<HashMap<String, JsonVal>, String> {
        self.skip_ws();
        if self.peek() != Some(b'{') {
            return Err("Expected JSON object '{'".to_string());
        }
        self.pos += 1;
        let mut map = HashMap::new();
        self.skip_ws();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(map);
        }
        loop {
            self.skip_ws();
            let key = self.parse_string()?;
            self.skip_ws();
            if self.peek() != Some(b':') {
                return Err("Expected ':' after JSON key".to_string());
            }
            self.pos += 1;
            self.skip_ws();
            let val = self.parse_value()?;
            map.insert(key, val);
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    break;
                }
                _ => return Err("Expected ',' or '}' in JSON object".to_string()),
            }
        }
        Ok(map)
    }

    fn parse_value(&mut self) -> Result<JsonVal, String> {
        self.skip_ws();
        match self.peek() {
            Some(b'"') => Ok(JsonVal::Str(self.parse_string()?)),
            Some(b't') => {
                if self.bytes[self.pos..].starts_with(b"true") {
                    self.pos += 4;
                    Ok(JsonVal::Bool(true))
                } else {
                    Err("Invalid token expecting 'true'".to_string())
                }
            }
            Some(b'f') => {
                if self.bytes[self.pos..].starts_with(b"false") {
                    self.pos += 5;
                    Ok(JsonVal::Bool(false))
                } else {
                    Err("Invalid token expecting 'false'".to_string())
                }
            }
            Some(b'n') => {
                if self.bytes[self.pos..].starts_with(b"null") {
                    self.pos += 4;
                    Ok(JsonVal::Null)
                } else {
                    Err("Invalid token expecting 'null'".to_string())
                }
            }
            Some(b'-') | Some(b'0'..=b'9') => self.parse_number(),
            Some(b'{') | Some(b'[') => {
                self.skip_nested(0)?;
                Ok(JsonVal::Null)
            }
            _ => Err("Unexpected JSON value token".to_string()),
        }
    }

    fn skip_nested(&mut self, depth: usize) -> Result<(), String> {
        if depth > 16 {
            return Err("JSON nesting too deep".to_string());
        }
        let open = self.peek().ok_or("Unexpected EOF")?;
        let close = if open == b'{' { b'}' } else { b']' };
        self.pos += 1;
        while self.pos < self.bytes.len() {
            self.skip_ws();
            match self.peek() {
                Some(c) if c == close => {
                    self.pos += 1;
                    return Ok(());
                }
                Some(b'"') => {
                    let _ = self.parse_string()?;
                }
                Some(b'{') | Some(b'[') => self.skip_nested(depth + 1)?,
                Some(_) => self.pos += 1,
                None => return Err("Unterminated nested JSON structure".to_string()),
            }
        }
        Err("Unterminated nested JSON structure".to_string())
    }

    fn parse_string(&mut self) -> Result<String, String> {
        if self.peek() != Some(b'"') {
            return Err("Expected '\"'".to_string());
        }
        self.pos += 1;
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if b == b'"' {
                self.pos += 1;
                return Ok(out);
            }
            if b == b'\\' {
                self.pos += 1;
                let esc = *self
                    .bytes
                    .get(self.pos)
                    .ok_or("Unterminated escape sequence")?;
                self.pos += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000C}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let code = self.parse_hex4()?;
                        if (0xD800..=0xDBFF).contains(&code) {
                            if self.pos + 6 <= self.bytes.len()
                                && self.bytes[self.pos] == b'\\'
                                && self.bytes[self.pos + 1] == b'u'
                            {
                                self.pos += 2;
                                let low = self.parse_hex4()?;
                                if (0xDC00..=0xDFFF).contains(&low) {
                                    let combined = 0x10000
                                        + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                                    if let Some(ch) = char::from_u32(combined) {
                                        out.push(ch);
                                    }
                                }
                            }
                        } else if let Some(ch) = char::from_u32(code as u32) {
                            out.push(ch);
                        }
                    }
                    _ => return Err("Invalid JSON escape".to_string()),
                }
            } else if b < 0x20 {
                return Err("Unescaped control char in JSON string".to_string());
            } else {
                // Safe UTF-8 slice copy
                let rest = std::str::from_utf8(&self.bytes[self.pos..])
                    .map_err(|_| "Invalid UTF-8 in JSON string".to_string())?;
                let ch = rest.chars().next().ok_or("Unexpected EOF")?;
                out.push(ch);
                self.pos += ch.len_utf8();
            }
        }
        Err("Unterminated JSON string".to_string())
    }

    fn parse_hex4(&mut self) -> Result<u16, String> {
        if self.pos + 4 > self.bytes.len() {
            return Err("Incomplete \\uXXXX escape".to_string());
        }
        let mut val: u16 = 0;
        for i in 0..4 {
            let d = hex_val(self.bytes[self.pos + i]).ok_or("Invalid hex in \\uXXXX")?;
            val = (val << 4) | (d as u16);
        }
        self.pos += 4;
        Ok(val)
    }

    fn parse_number(&mut self) -> Result<JsonVal, String> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        while let Some(b) = self.peek() {
            if b.is_ascii_digit() || matches!(b, b'.' | b'e' | b'E' | b'+' | b'-') {
                self.pos += 1;
            } else {
                break;
            }
        }
        let slice = std::str::from_utf8(&self.bytes[start..self.pos])
            .map_err(|_| "Invalid UTF-8 in number".to_string())?;
        let n = slice
            .parse::<f64>()
            .map_err(|_| format!("Invalid JSON number '{}'", slice))?;
        Ok(JsonVal::Num(n))
    }
}

fn parse_json_object(input: &str) -> Result<HashMap<String, JsonVal>, String> {
    let mut parser = JsonParser::new(input);
    let obj = parser.parse_object()?;
    parser.skip_ws();
    if parser.pos != parser.bytes.len() {
        return Err("Trailing characters after JSON object".to_string());
    }
    Ok(obj)
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{0008}' => out.push_str("\\b"),
            '\u{000C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    // Strip optional data URI prefix (`data:image/png;base64,...`)
    let clean = match input.split_once(";base64,") {
        Some((_, b64)) => b64,
        None => input,
    };
    let mut out = Vec::with_capacity((clean.len() * 3) / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for b in clean.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            break;
        }
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => return Err("Invalid base64 character".to_string()),
        };
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// HTTP Request Parsing & Zero-Copy Streaming Response Writer
// ---------------------------------------------------------------------------

struct HttpRequest {
    method: String,
    path: String,
    query: HashMap<String, String>,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

fn parse_query_string(q: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in q.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        let dk = percent_decode(&k.replace('+', " ")).unwrap_or_else(|_| k.to_string());
        let dv = percent_decode(&v.replace('+', " ")).unwrap_or_else(|_| v.to_string());
        map.insert(dk, dv);
    }
    map
}

fn read_http_request(stream: &mut TcpStream) -> Result<Option<HttpRequest>, (u16, String)> {
    let mut buf = Vec::with_capacity(4096);
    let mut temp = [0u8; 4096];
    let header_end;

    loop {
        if let Some(pos) = find_subsequence(&buf, b"\r\n\r\n") {
            header_end = pos + 4;
            break;
        }
        if buf.len() >= MAX_HEADER_BYTES {
            return Err((431, "Request headers too large".to_string()));
        }
        match stream.read(&mut temp) {
            Ok(0) => {
                if buf.is_empty() {
                    return Ok(None);
                }
                return Err((400, "Incomplete HTTP request".to_string()));
            }
            Ok(n) => buf.extend_from_slice(&temp[..n]),
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) if e.kind() == ErrorKind::WouldBlock || e.kind() == ErrorKind::TimedOut => {
                return Ok(None);
            }
            Err(_) => return Ok(None),
        }
    }

    let header_str = std::str::from_utf8(&buf[..header_end - 4])
        .map_err(|_| (400, "Invalid UTF-8 in HTTP headers".to_string()))?;
    let mut lines = header_str.split("\r\n");
    let req_line = lines
        .next()
        .ok_or_else(|| (400, "Empty request line".to_string()))?;
    let mut parts = req_line.split_whitespace();
    let method = parts
        .next()
        .ok_or_else(|| (400, "Missing HTTP method".to_string()))?
        .to_ascii_uppercase();
    let raw_target = parts
        .next()
        .ok_or_else(|| (400, "Missing request target".to_string()))?;

    let (path_part, query_part) = match raw_target.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (raw_target, None),
    };
    let query = query_part.map(parse_query_string).unwrap_or_default();

    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let content_len: usize = match headers.get("content-length") {
        Some(v) => v
            .parse::<usize>()
            .map_err(|_| (400, "Invalid Content-Length header".to_string()))?,
        None => 0,
    };

    let max_body = if path_part == "/api/save-upload" {
        MAX_UPLOAD_BYTES
    } else {
        MAX_JSON_BODY_BYTES
    };
    if content_len > max_body {
        return Err((
            413,
            format!(
                "Payload too large ({} bytes > limit {} bytes)",
                content_len, max_body
            ),
        ));
    }

    // Handle `Expect: 100-continue` for large uploads
    if content_len > 0
        && headers
            .get("expect")
            .map(|v| v.eq_ignore_ascii_case("100-continue"))
            .unwrap_or(false)
    {
        let _ = stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n");
    }

    let mut body = Vec::with_capacity(content_len.min(65_536));
    if header_end < buf.len() {
        let already = (buf.len() - header_end).min(content_len);
        body.extend_from_slice(&buf[header_end..header_end + already]);
    }
    while body.len() < content_len {
        let to_read = (content_len - body.len()).min(temp.len());
        match stream.read(&mut temp[..to_read]) {
            Ok(0) => return Err((400, "Unexpected EOF while reading body".to_string())),
            Ok(n) => body.extend_from_slice(&temp[..n]),
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) => return Err((408, format!("Body read error: {}", e))),
        }
    }

    Ok(Some(HttpRequest {
        method,
        path: path_part.to_string(),
        query,
        headers,
        body,
    }))
}

fn find_subsequence(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn status_reason(code: u16) -> &'static str {
    match code {
        200 => "OK",
        202 => "Accepted",
        204 => "No Content",
        206 => "Partial Content",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        409 => "Conflict",
        413 => "Payload Too Large",
        416 => "Range Not Satisfiable",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        _ => "OK",
    }
}

fn write_json_response(stream: &mut TcpStream, status: u16, json_body: &str) {
    let bytes = json_body.as_bytes();
    let header = format!(
        "HTTP/1.1 {} {}\r\n\
         Content-Type: application/json; charset=utf-8\r\n\
         Content-Length: {}\r\n\
         Cache-Control: no-store\r\n\
         Access-Control-Allow-Origin: *\r\n\
         Access-Control-Allow-Methods: GET, POST, HEAD, OPTIONS\r\n\
         Access-Control-Allow-Headers: Content-Type, X-Filename, Range\r\n\
         Connection: close\r\n\r\n",
        status,
        status_reason(status),
        bytes.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(bytes);
}

fn write_error_json(stream: &mut TcpStream, status: u16, msg: &str) {
    let body = format!(
        "{{\"ok\":false,\"error\":{},\"status\":{}}}",
        json_escape(msg),
        status
    );
    write_json_response(stream, status, &body);
}

fn write_cors_preflight(stream: &mut TcpStream) {
    let resp = "HTTP/1.1 204 No Content\r\n\
                Access-Control-Allow-Origin: *\r\n\
                Access-Control-Allow-Methods: GET, POST, HEAD, OPTIONS\r\n\
                Access-Control-Allow-Headers: Content-Type, X-Filename, Range\r\n\
                Access-Control-Max-Age: 600\r\n\
                Connection: close\r\n\r\n";
    let _ = stream.write_all(resp.as_bytes());
}

/// Streams exactly `len` bytes from `file` to `stream` using a fixed 64 KiB heap buffer
/// so multi-hundred-MB OBJ/GLB/MP4 files never load into RAM.
fn stream_file_range(file: &mut File, stream: &mut TcpStream, mut remaining: u64) -> io::Result<()> {
    let mut buf = vec![0u8; STREAM_BUF_SIZE];
    while remaining > 0 {
        let want = (remaining as usize).min(STREAM_BUF_SIZE);
        let n = match file.read(&mut buf[..want]) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        stream.write_all(&buf[..n])?;
        remaining -= n as u64;
    }
    Ok(())
}

fn serve_static_file(stream: &mut TcpStream, req: &HttpRequest, cfg: &ServerConfig) {
    let (base_dir, rel_path, no_cache) =
        if let Some(rest) = req.path.strip_prefix("/_studio_exports/") {
            (&cfg.exports_dir, rest, true)
        } else if let Some(rest) = req.path.strip_prefix("/studio_outputs/") {
            (&cfg.exports_dir, rest, true)
        } else {
            let trimmed = req.path.trim_start_matches('/');
            let effective = if trimmed.is_empty() {
                "index.html"
            } else {
                trimmed
            };
            (&cfg.root_dir, effective, false)
        };

    let mut target = match resolve_safe_path(base_dir, rel_path) {
        Ok(p) => p,
        Err(PathError::Forbidden) => {
            write_error_json(stream, 403, "Path traversal or forbidden path rejected");
            return;
        }
        Err(PathError::NotFound) => {
            write_error_json(stream, 404, "File not found");
            return;
        }
    };

    if target.is_dir() {
        let idx = target.join("index.html");
        if idx.is_file() {
            target = idx;
        } else {
            write_error_json(stream, 404, "Directory index not found");
            return;
        }
    }

    let mut file = match File::open(&target) {
        Ok(f) => f,
        Err(_) => {
            write_error_json(stream, 404, "Unable to open file");
            return;
        }
    };

    let total_len = match file.metadata() {
        Ok(m) if m.is_file() => m.len(),
        _ => {
            write_error_json(stream, 404, "Not a regular file");
            return;
        }
    };

    let mime = mime_type_for_path(&target);
    let cache_hdr = if no_cache || mime.starts_with("text/html") || mime.starts_with("application/json") {
        "no-cache"
    } else {
        "public, max-age=300"
    };

    if let Some(range_hdr) = req.headers.get("range") {
        match parse_range_header(range_hdr, total_len) {
            RangeResult::Satisfiable(start, end) => {
                let len = end - start + 1;
                if file.seek(SeekFrom::Start(start)).is_err() {
                    write_error_json(stream, 500, "Seek failed");
                    return;
                }
                let hdr = format!(
                    "HTTP/1.1 206 Partial Content\r\n\
                     Content-Type: {}\r\n\
                     Content-Length: {}\r\n\
                     Content-Range: bytes {}-{}/{}\r\n\
                     Accept-Ranges: bytes\r\n\
                     Cache-Control: {}\r\n\
                     Access-Control-Allow-Origin: *\r\n\
                     Connection: close\r\n\r\n",
                    mime, len, start, end, total_len, cache_hdr
                );
                if stream.write_all(hdr.as_bytes()).is_ok() && req.method != "HEAD" {
                    let _ = stream_file_range(&mut file, stream, len);
                }
                return;
            }
            RangeResult::Unsatisfiable => {
                let hdr = format!(
                    "HTTP/1.1 416 Range Not Satisfiable\r\n\
                     Content-Range: bytes */{}\r\n\
                     Content-Length: 0\r\n\
                     Access-Control-Allow-Origin: *\r\n\
                     Connection: close\r\n\r\n",
                    total_len
                );
                let _ = stream.write_all(hdr.as_bytes());
                return;
            }
            RangeResult::Invalid => {
                // Per RFC 7233, ignore syntactically invalid Range and serve full entity
            }
        }
    }

    let hdr = format!(
        "HTTP/1.1 200 OK\r\n\
         Content-Type: {}\r\n\
         Content-Length: {}\r\n\
         Accept-Ranges: bytes\r\n\
         Cache-Control: {}\r\n\
         Access-Control-Allow-Origin: *\r\n\
         Connection: close\r\n\r\n",
        mime, total_len, cache_hdr
    );
    if stream.write_all(hdr.as_bytes()).is_ok() && req.method != "HEAD" {
        let _ = stream_file_range(&mut file, stream, total_len);
    }
}

// ---------------------------------------------------------------------------
// API Endpoints
// ---------------------------------------------------------------------------

fn handle_api_health(stream: &mut TcpStream, state: &Arc<AppState>) {
    let busy = {
        let g = state.job.lock().unwrap_or_else(|e| e.into_inner());
        g.status == JobStatusKind::Running
    };
    let tools = discover_tools(&state.cfg.hub_dir);
    let mut tools_json = String::from("[");
    for (idx, t) in tools.iter().enumerate() {
        if idx > 0 {
            tools_json.push(',');
        }
        let path_json = match &t.path {
            Some(p) => json_escape(&p.to_string_lossy()),
            None => "null".to_string(),
        };
        tools_json.push_str(&format!(
            "{{\"id\":{},\"name\":{},\"available\":{},\"path\":{},\"size_bytes\":{}}}",
            json_escape(t.id),
            json_escape(t.name),
            t.available,
            path_json,
            t.size_bytes
        ));
    }
    tools_json.push(']');

    let body = format!(
        "{{\"status\":\"ok\",\"engine\":{},\"version\":{},\"busy\":{},\"root\":{},\"exports_dir\":{},\"tools\":{}}}",
        json_escape(SERVER_NAME),
        json_escape(SERVER_VERSION),
        busy,
        json_escape(&state.cfg.root_dir.to_string_lossy()),
        json_escape(&state.cfg.exports_dir.to_string_lossy()),
        tools_json
    );
    write_json_response(stream, 200, &body);
}

fn handle_api_status(stream: &mut TcpStream, state: &Arc<AppState>) {
    let g = state.job.lock().unwrap_or_else(|e| e.into_inner());
    let exit_json = match g.exit_code {
        Some(c) => c.to_string(),
        None => "null".to_string(),
    };
    let out_url_json = match &g.output_url {
        Some(u) => json_escape(u),
        None => "null".to_string(),
    };
    let mut logs = String::from("[");
    for (i, line) in g.log_tail.iter().enumerate() {
        if i > 0 {
            logs.push(',');
        }
        logs.push_str(&json_escape(line));
    }
    logs.push(']');

    let body = format!(
        "{{\"status\":{},\"busy\":{},\"job_id\":{},\"tool\":{},\"action\":{},\"elapsed_ms\":{},\"exit_code\":{},\"output_url\":{},\"log_tail\":{}}}",
        json_escape(g.status.as_str()),
        g.status == JobStatusKind::Running,
        g.job_id,
        json_escape(&g.tool),
        json_escape(&g.action),
        g.elapsed_ms(),
        exit_json,
        out_url_json,
        logs
    );
    write_json_response(stream, 200, &body);
}

fn collect_outputs_recursive(
    base: &Path,
    cur: &Path,
    depth: usize,
    out: &mut Vec<(u64, String, String, u64)>,
) {
    if depth > 3 {
        return;
    }
    let Ok(entries) = fs::read_dir(cur) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_outputs_recursive(base, &path, depth + 1, out);
        } else if path.is_file() {
            if let Ok(meta) = entry.metadata() {
                let modified = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                if let Ok(rel) = path.strip_prefix(base) {
                    let rel_slash = rel.to_string_lossy().replace('\\', "/");
                    let name = path
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_else(|| rel_slash.clone());
                    out.push((modified, name, rel_slash, meta.len()));
                }
            }
        }
    }
}

fn classify_output_kind(rel: &str) -> &'static str {
    let ext = Path::new(rel)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "mp4" | "webm" => "video",
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "svg" => "image",
        "glb" | "gltf" | "obj" | "ply" | "stl" => "model",
        "wav" => "audio",
        "html" => "showcase",
        _ => "other",
    }
}

fn handle_api_outputs(stream: &mut TcpStream, state: &Arc<AppState>) {
    let mut files = Vec::new();
    collect_outputs_recursive(&state.cfg.exports_dir, &state.cfg.exports_dir, 0, &mut files);
    // Newest first
    files.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.2.cmp(&b.2)));

    let mut items = String::from("[");
    for (i, (modified, name, rel_slash, size)) in files.iter().enumerate() {
        if i > 0 {
            items.push(',');
        }
        let url = format!("/_studio_exports/{}", rel_slash);
        let alt_url = format!("/studio_outputs/{}", rel_slash);
        let kind = classify_output_kind(rel_slash);
        items.push_str(&format!(
            "{{\"name\":{},\"rel_path\":{},\"url\":{},\"studio_url\":{},\"size_bytes\":{},\"modified_unix\":{},\"kind\":{}}}",
            json_escape(name),
            json_escape(rel_slash),
            json_escape(&url),
            json_escape(&alt_url),
            size,
            modified,
            json_escape(kind)
        ));
    }
    items.push(']');

    let body = format!("{{\"ok\":true,\"count\":{},\"files\":{}}}", files.len(), items);
    write_json_response(stream, 200, &body);
}

fn unix_timestamp() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn handle_api_save_upload(stream: &mut TcpStream, req: &HttpRequest, state: &Arc<AppState>) {
    if req.body.is_empty() {
        write_error_json(stream, 400, "Empty upload payload");
        return;
    }

    let is_json = req
        .headers
        .get("content-type")
        .map(|ct| ct.to_ascii_lowercase().contains("application/json"))
        .unwrap_or(false);

    let (raw_filename, data_bytes): (String, Vec<u8>) = if is_json {
        let text = match std::str::from_utf8(&req.body) {
            Ok(s) => s,
            Err(_) => {
                write_error_json(stream, 400, "Invalid UTF-8 in JSON upload");
                return;
            }
        };
        let obj = match parse_json_object(text) {
            Ok(m) => m,
            Err(e) => {
                write_error_json(stream, 400, &format!("Invalid JSON: {}", e));
                return;
            }
        };
        let fname = obj
            .get("filename")
            .and_then(JsonVal::as_str)
            .map(String::from)
            .or_else(|| req.query.get("filename").cloned())
            .or_else(|| req.headers.get("x-filename").cloned())
            .unwrap_or_else(|| format!("upload_{}.png", unix_timestamp()));
        let b64 = match obj
            .get("data_base64")
            .or_else(|| obj.get("data"))
            .and_then(JsonVal::as_str)
        {
            Some(s) => s,
            None => {
                write_error_json(stream, 400, "JSON upload requires 'data_base64' field");
                return;
            }
        };
        let decoded = match decode_base64(b64) {
            Ok(b) => b,
            Err(e) => {
                write_error_json(stream, 400, &e);
                return;
            }
        };
        if decoded.len() > MAX_UPLOAD_BYTES {
            write_error_json(stream, 413, "Decoded upload exceeds 32 MiB limit");
            return;
        }
        (fname, decoded)
    } else {
        let fname = req
            .query
            .get("filename")
            .cloned()
            .or_else(|| req.headers.get("x-filename").cloned())
            .unwrap_or_else(|| format!("upload_{}.png", unix_timestamp()));
        (fname, req.body.clone())
    };

    let safe_name = match sanitize_upload_filename(&raw_filename) {
        Ok(n) => n,
        Err(e) => {
            write_error_json(stream, 400, &e);
            return;
        }
    };

    if let Err(e) = fs::create_dir_all(&state.cfg.exports_dir) {
        write_error_json(stream, 500, &format!("Failed to create exports dir: {}", e));
        return;
    }

    let dest = state.cfg.exports_dir.join(&safe_name);
    if let Err(e) = fs::write(&dest, &data_bytes) {
        write_error_json(stream, 500, &format!("Failed to write upload: {}", e));
        return;
    }

    let url = format!("/_studio_exports/{}", safe_name);
    let body = format!(
        "{{\"ok\":true,\"filename\":{},\"size_bytes\":{},\"path\":{},\"url\":{}}}",
        json_escape(&safe_name),
        data_bytes.len(),
        json_escape(&dest.to_string_lossy()),
        json_escape(&url)
    );
    write_json_response(stream, 200, &body);
}

fn handle_api_run(stream: &mut TcpStream, req: &HttpRequest, state: &Arc<AppState>) {
    let text = match std::str::from_utf8(&req.body) {
        Ok(s) => s,
        Err(_) => {
            write_error_json(stream, 400, "Invalid UTF-8 in JSON body");
            return;
        }
    };
    let obj = match parse_json_object(text) {
        Ok(m) => m,
        Err(e) => {
            write_error_json(stream, 400, &format!("Malformed JSON: {}", e));
            return;
        }
    };
    let action = match obj.get("action").and_then(JsonVal::as_str) {
        Some(a) => a,
        None => {
            write_error_json(stream, 400, "Missing 'action' string field");
            return;
        }
    };

    if action == "cancel" {
        let cancelled = cancel_active_job(state);
        let body = format!("{{\"ok\":true,\"action\":\"cancel\",\"cancelled\":{}}}", cancelled);
        write_json_response(stream, 200, &body);
        return;
    }

    if let Err(e) = fs::create_dir_all(&state.cfg.exports_dir) {
        write_error_json(stream, 500, &format!("Failed to prepare exports dir: {}", e));
        return;
    }

    let ts = unix_timestamp();
    let spec: JobLaunchSpec = match action {
        "reel_render" => {
            let Some(exe) = find_tool_path(&state.cfg.hub_dir, "m82_reel_forge") else {
                write_error_json(stream, 503, "m82_reel_forge binary not found on disk");
                return;
            };
            let scene = match validate_scene(
                obj.get("scene")
                    .and_then(JsonVal::as_str)
                    .unwrap_or("book-hero"),
            ) {
                Ok(v) => v,
                Err(e) => {
                    write_error_json(stream, 400, &e);
                    return;
                }
            };
            let lang = match validate_lang(obj.get("lang").and_then(JsonVal::as_str).unwrap_or("bg"))
            {
                Ok(v) => v,
                Err(e) => {
                    write_error_json(stream, 400, &e);
                    return;
                }
            };
            let preset = match validate_preset(
                obj.get("preset")
                    .and_then(JsonVal::as_str)
                    .unwrap_or("reels"),
            ) {
                Ok(v) => v,
                Err(e) => {
                    write_error_json(stream, 400, &e);
                    return;
                }
            };
            let seconds = match validate_seconds(
                obj.get("seconds").and_then(JsonVal::as_f64).unwrap_or(8.0),
            ) {
                Ok(v) => v,
                Err(e) => {
                    write_error_json(stream, 400, &e);
                    return;
                }
            };

            let out_name = format!("reel_{}_{}_{}.mp4", scene, lang, ts);
            let out_path = state.cfg.exports_dir.join(&out_name);
            let mut args = vec![
                "render".to_string(),
                "--scene".to_string(),
                scene.to_string(),
                "--lang".to_string(),
                lang.to_string(),
                "--preset".to_string(),
                preset.to_string(),
                "--seconds".to_string(),
                seconds.to_string(),
                "--out".to_string(),
                out_path.to_string_lossy().to_string(),
            ];

            if let Some(front_rel) = obj.get("front").and_then(JsonVal::as_str) {
                if !front_rel.trim().is_empty() {
                    match resolve_safe_path(&state.cfg.root_dir, front_rel) {
                        Ok(front_abs) if front_abs.is_file() && has_image_ext(&front_abs) => {
                            args.push("--front".to_string());
                            args.push(front_abs.to_string_lossy().to_string());
                        }
                        _ => {
                            write_error_json(
                                stream,
                                400,
                                "Invalid '--front' cover path (must be an image inside output_books_2026)",
                            );
                            return;
                        }
                    }
                }
            }

            JobLaunchSpec {
                tool_id: "m82_reel_forge",
                action: "reel_render",
                program: exe,
                args,
                cwd: state.cfg.hub_dir.clone(),
                expected_output_url: Some(format!("/_studio_exports/{}", out_name)),
                post_scan_dir: None,
            }
        }
        "organic_logo" => {
            let Some(exe) = find_tool_path(&state.cfg.hub_dir, "m82_reel_forge") else {
                write_error_json(stream, 503, "m82_reel_forge binary not found on disk");
                return;
            };
            let text_clean = match sanitize_logo_text(
                obj.get("text")
                    .and_then(JsonVal::as_str)
                    .unwrap_or("AETERNA"),
            ) {
                Ok(v) => v,
                Err(e) => {
                    write_error_json(stream, 400, &e);
                    return;
                }
            };
            let size =
                match validate_logo_size(obj.get("size").and_then(JsonVal::as_f64).unwrap_or(120.0))
                {
                    Ok(v) => v,
                    Err(e) => {
                        write_error_json(stream, 400, &e);
                        return;
                    }
                };
            let out_name = format!("organic_logo_{}.png", ts);
            let out_path = state.cfg.exports_dir.join(&out_name);
            let args = vec![
                "logo".to_string(),
                "--text".to_string(),
                text_clean,
                "--size".to_string(),
                size.to_string(),
                "--out".to_string(),
                out_path.to_string_lossy().to_string(),
            ];
            JobLaunchSpec {
                tool_id: "m82_reel_forge",
                action: "organic_logo",
                program: exe,
                args,
                cwd: state.cfg.hub_dir.clone(),
                expected_output_url: Some(format!("/_studio_exports/{}", out_name)),
                post_scan_dir: None,
            }
        }
        "model_glb" => {
            let Some(exe) = find_tool_path(&state.cfg.hub_dir, "m82_reel_forge") else {
                write_error_json(stream, 503, "m82_reel_forge binary not found on disk");
                return;
            };
            let variant = match validate_glb_variant(
                obj.get("variant")
                    .and_then(JsonVal::as_str)
                    .unwrap_or("full-hero"),
            ) {
                Ok(v) => v,
                Err(e) => {
                    write_error_json(stream, 400, &e);
                    return;
                }
            };
            let models_dir = state.cfg.exports_dir.join("models");
            if let Err(e) = fs::create_dir_all(&models_dir) {
                write_error_json(stream, 500, &format!("Failed to create models dir: {}", e));
                return;
            }
            let args = vec![
                "model-glb".to_string(),
                "--variant".to_string(),
                variant.to_string(),
                "--out-dir".to_string(),
                models_dir.to_string_lossy().to_string(),
            ];
            JobLaunchSpec {
                tool_id: "m82_reel_forge",
                action: "model_glb",
                program: exe,
                args,
                cwd: state.cfg.hub_dir.clone(),
                expected_output_url: Some("/_studio_exports/models".to_string()),
                post_scan_dir: Some((models_dir, "/_studio_exports/models", "glb")),
            }
        }
        "m37_reprocess" => {
            let Some(exe) = find_tool_path(&state.cfg.hub_dir, "m37_3d_studio") else {
                write_error_json(stream, 503, "m37_3d_studio binary not found on disk");
                return;
            };
            let Some(input_rel) = obj.get("input").and_then(JsonVal::as_str) else {
                write_error_json(stream, 400, "m37_reprocess requires 'input' relative path");
                return;
            };
            let input_abs = match resolve_safe_path(&state.cfg.root_dir, input_rel) {
                Ok(p) if p.is_file() && has_image_ext(&p) => p,
                _ => {
                    write_error_json(
                        stream,
                        400,
                        "Invalid 'input' path (must be an existing image inside output_books_2026)",
                    );
                    return;
                }
            };
            let depth_scale = obj
                .get("depth_scale")
                .and_then(JsonVal::as_f64)
                .unwrap_or(1.0);
            let normal_scale = obj
                .get("normal_scale")
                .and_then(JsonVal::as_f64)
                .unwrap_or(2.0);
            if !depth_scale.is_finite()
                || !(0.01..=10.0).contains(&depth_scale)
                || !normal_scale.is_finite()
                || !(0.01..=20.0).contains(&normal_scale)
            {
                write_error_json(
                    stream,
                    400,
                    "depth_scale must be in [0.01, 10.0] and normal_scale in [0.01, 20.0]",
                );
                return;
            }
            let out_dir = state.cfg.exports_dir.join("m37_out");
            if let Err(e) = fs::create_dir_all(&out_dir) {
                write_error_json(stream, 500, &format!("Failed to create m37_out dir: {}", e));
                return;
            }
            let args = vec![
                "process".to_string(),
                input_abs.to_string_lossy().to_string(),
                out_dir.to_string_lossy().to_string(),
                format!("{:.3}", depth_scale),
                format!("{:.3}", normal_scale),
            ];
            JobLaunchSpec {
                tool_id: "m37_3d_studio",
                action: "m37_reprocess",
                program: exe,
                args,
                cwd: state.cfg.hub_dir.clone(),
                expected_output_url: Some("/_studio_exports/m37_out".to_string()),
                post_scan_dir: Some((out_dir, "/_studio_exports/m37_out", "glb")),
            }
        }
        other => {
            write_error_json(
                stream,
                400,
                &format!(
                    "Unsupported action '{}'. Allowed: reel_render, organic_logo, model_glb, m37_reprocess, cancel",
                    other
                ),
            );
            return;
        }
    };

    let expected_url = spec.expected_output_url.clone();
    let tool_id = spec.tool_id;
    let action_name = spec.action;

    match spawn_native_job(Arc::clone(state), spec) {
        Ok(job_id) => {
            let out_json = match expected_url {
                Some(u) => json_escape(&u),
                None => "null".to_string(),
            };
            let body = format!(
                "{{\"ok\":true,\"status\":\"running\",\"job_id\":{},\"tool\":{},\"action\":{},\"output_url\":{}}}",
                job_id,
                json_escape(tool_id),
                json_escape(action_name),
                out_json
            );
            write_json_response(stream, 202, &body);
        }
        Err((code, msg)) => write_error_json(stream, code, &msg),
    }
}

// ---------------------------------------------------------------------------
// Connection Router & CLI Entrypoint
// ---------------------------------------------------------------------------

fn handle_client(mut stream: TcpStream, state: Arc<AppState>) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(60)));
    let _ = stream.set_nodelay(true);

    let req = match read_http_request(&mut stream) {
        Ok(Some(r)) => r,
        Ok(None) => return,
        Err((code, msg)) => {
            write_error_json(&mut stream, code, &msg);
            return;
        }
    };

    if req.method == "OPTIONS" {
        write_cors_preflight(&mut stream);
        return;
    }

    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/api/health") => handle_api_health(&mut stream, &state),
        ("GET", "/api/status") => handle_api_status(&mut stream, &state),
        ("GET", "/api/outputs") => handle_api_outputs(&mut stream, &state),
        ("POST", "/api/save-upload") => handle_api_save_upload(&mut stream, &req, &state),
        ("POST", "/api/run") => handle_api_run(&mut stream, &req, &state),
        (m, p) if p.starts_with("/api/") => {
            write_error_json(
                &mut stream,
                405,
                &format!("Unsupported method {} for {}", m, p),
            );
        }
        ("GET", _) | ("HEAD", _) => serve_static_file(&mut stream, &req, &state.cfg),
        _ => write_error_json(&mut stream, 405, "Method not allowed"),
    }
}

fn detect_hub_dir(root_override: Option<&Path>) -> PathBuf {
    // 1. Walk up from root_override looking for 37_AETERNA_3D_SOVEREIGN_STUDIO or tools/
    if let Some(root) = root_override {
        for anc in root.ancestors() {
            if anc.join("tools").is_dir() && anc.join("37_AETERNA_3D_SOVEREIGN_STUDIO").is_dir() {
                return anc.to_path_buf();
            }
        }
    }
    // 2. Walk up from current executable (e.g. bin/aeterna-3d-studio-server.exe)
    if let Ok(exe) = env::current_exe() {
        for anc in exe.ancestors() {
            if anc.join("tools").is_dir() && anc.join("37_AETERNA_3D_SOVEREIGN_STUDIO").is_dir() {
                return anc.to_path_buf();
            }
        }
    }
    // 3. Walk up from CWD
    if let Ok(cwd) = env::current_dir() {
        for anc in cwd.ancestors() {
            if anc.join("tools").is_dir() && anc.join("37_AETERNA_3D_SOVEREIGN_STUDIO").is_dir() {
                return anc.to_path_buf();
            }
        }
        return cwd;
    }
    PathBuf::from(".")
}

fn print_usage() {
    println!(
        "{} v{} — Pure-std Rust Zero-Bloat Local HTTP + Native 3D Tool Bridge\n\n\
         USAGE:\n\
         \x20 aeterna-3d-studio-server [OPTIONS]\n\n\
         OPTIONS:\n\
         \x20 --port <PORT>   TCP port on 127.0.0.1 (default: {})\n\
         \x20 --root <DIR>    Static web root (default: <hub>/37_AETERNA_3D_SOVEREIGN_STUDIO/output_books_2026)\n\
         \x20 --hub <DIR>     AETERNA Hub root for native tool discovery (auto-detected)\n\
         \x20 -h, --help      Show this help message and exit 0",
        SERVER_NAME, SERVER_VERSION, DEFAULT_PORT
    );
}

fn parse_cli_args() -> Result<Option<ServerConfig>, String> {
    let mut port: u16 = DEFAULT_PORT;
    let mut root_opt: Option<PathBuf> = None;
    let mut hub_opt: Option<PathBuf> = None;

    let mut args = env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "-h" | "--help" => {
                print_usage();
                return Ok(None);
            }
            "--port" => {
                let val = args.next().ok_or("Missing value for --port")?;
                port = val
                    .parse::<u16>()
                    .map_err(|_| format!("Invalid port '{}'", val))?;
            }
            "--root" => {
                let val = args.next().ok_or("Missing value for --root")?;
                root_opt = Some(PathBuf::from(val));
            }
            "--hub" => {
                let val = args.next().ok_or("Missing value for --hub")?;
                hub_opt = Some(PathBuf::from(val));
            }
            other => return Err(format!("Unknown argument '{}'. Use --help.", other)),
        }
    }

    let hub_dir = hub_opt.unwrap_or_else(|| detect_hub_dir(root_opt.as_deref()));
    let root_dir = root_opt.unwrap_or_else(|| {
        hub_dir
            .join("37_AETERNA_3D_SOVEREIGN_STUDIO")
            .join("output_books_2026")
    });
    let exports_dir = root_dir.join("_studio_exports");

    Ok(Some(ServerConfig {
        port,
        root_dir,
        exports_dir,
        hub_dir,
    }))
}

fn main() {
    let cfg = match parse_cli_args() {
        Ok(Some(c)) => c,
        Ok(None) => return,
        Err(e) => {
            eprintln!("error: {}", e);
            std::process::exit(2);
        }
    };

    if let Err(e) = fs::create_dir_all(&cfg.exports_dir) {
        eprintln!(
            "warn: could not create exports dir {}: {}",
            cfg.exports_dir.display(),
            e
        );
    }

    let addr = format!("127.0.0.1:{}", cfg.port);
    let listener = match TcpListener::bind(&addr) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("fatal: failed to bind {}: {}", addr, e);
            std::process::exit(1);
        }
    };

    let tools = discover_tools(&cfg.hub_dir);
    let available_count = tools.iter().filter(|t| t.available).count();

    println!(
        "[{}] v{} listening on http://{}",
        SERVER_NAME, SERVER_VERSION, addr
    );
    println!("  Root:    {}", cfg.root_dir.display());
    println!("  Exports: {}", cfg.exports_dir.display());
    println!("  Hub:     {}", cfg.hub_dir.display());
    println!(
        "  Native Tools: {}/{} discovered",
        available_count,
        tools.len()
    );
    for t in &tools {
        println!(
            "    - {:<18} : {}",
            t.id,
            if t.available { "READY" } else { "MISSING" }
        );
    }

    let state = Arc::new(AppState::new(cfg));

    // Blocking accept loop -> 0.0% idle CPU
    for incoming in listener.incoming() {
        let Ok(mut stream) = incoming else {
            continue;
        };
        let cur = state.active_conns.fetch_add(1, Ordering::AcqRel);
        if cur >= MAX_CONCURRENT_CONNS {
            state.active_conns.fetch_sub(1, Ordering::AcqRel);
            write_error_json(&mut stream, 503, "Too many concurrent connections");
            continue;
        }
        let st = Arc::clone(&state);
        thread::spawn(move || {
            handle_client(stream, Arc::clone(&st));
            st.active_conns.fetch_sub(1, Ordering::AcqRel);
        });
    }
}

// ---------------------------------------------------------------------------
// Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn make_temp_test_dir(tag: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!(
            "aeterna_studio_srv_test_{}_{}",
            tag,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    #[test]
    fn test_mime_types() {
        assert_eq!(
            mime_type_for_path(Path::new("index.html")),
            "text/html; charset=utf-8"
        );
        assert_eq!(
            mime_type_for_path(Path::new("app.mjs")),
            "application/javascript; charset=utf-8"
        );
        assert_eq!(
            mime_type_for_path(Path::new("style.css")),
            "text/css; charset=utf-8"
        );
        assert_eq!(
            mime_type_for_path(Path::new("manifest.json")),
            "application/json; charset=utf-8"
        );
        assert_eq!(mime_type_for_path(Path::new("cover.png")), "image/png");
        assert_eq!(mime_type_for_path(Path::new("cover.jpg")), "image/jpeg");
        assert_eq!(mime_type_for_path(Path::new("cover.webp")), "image/webp");
        assert_eq!(mime_type_for_path(Path::new("icon.svg")), "image/svg+xml");
        assert_eq!(
            mime_type_for_path(Path::new("favicon.ico")),
            "image/x-icon"
        );
        assert_eq!(
            mime_type_for_path(Path::new("mesh.glb")),
            "model/gltf-binary"
        );
        assert_eq!(
            mime_type_for_path(Path::new("mesh.obj")),
            "text/plain; charset=utf-8"
        );
        assert_eq!(
            mime_type_for_path(Path::new("cloud.ply")),
            "application/octet-stream"
        );
        assert_eq!(mime_type_for_path(Path::new("part.stl")), "model/stl");
        assert_eq!(mime_type_for_path(Path::new("reel.mp4")), "video/mp4");
        assert_eq!(mime_type_for_path(Path::new("clip.webm")), "video/webm");
        assert_eq!(mime_type_for_path(Path::new("audio.wav")), "audio/wav");
        assert_eq!(
            mime_type_for_path(Path::new("unknown.xyz")),
            "application/octet-stream"
        );
    }

    #[test]
    fn test_path_traversal_rejection() {
        let base = make_temp_test_dir("traversal");
        let sub = base.join("01_book1_chaos_bg");
        fs::create_dir_all(&sub).unwrap();
        let good_file = sub.join("cover.png");
        fs::write(&good_file, b"PNG").unwrap();

        // Valid path succeeds
        let resolved = resolve_safe_path(&base, "01_book1_chaos_bg/cover.png").unwrap();
        assert_eq!(resolved, fs::canonicalize(&good_file).unwrap());

        // Traversal vectors MUST be rejected as Forbidden
        for attack in [
            "../secret.txt",
            "01_book1_chaos_bg/../../secret.txt",
            "%2e%2e/secret.txt",
            "..%2F..%2FWindows/win.ini",
            "01_book1_chaos_bg\\cover.png",
            "C:/Windows/System32/cmd.exe",
            "cover.png:Zone.Identifier",
            "01_book1_chaos_bg/cover.png%00.jpg",
            "CON/test.png",
        ] {
            assert_eq!(
                resolve_safe_path(&base, attack),
                Err(PathError::Forbidden),
                "attack vector should be rejected: {}",
                attack
            );
        }

        // Missing safe file returns NotFound
        assert_eq!(
            resolve_safe_path(&base, "01_book1_chaos_bg/does_not_exist.png"),
            Err(PathError::NotFound)
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_json_field_parser() {
        let sample = r#"{
            "action": "organic_logo",
            "text": "\u0410\u0415\u0422\u0415\u0420\u041d\u0410 \"3D\"",
            "size": 140,
            "depth_scale": 1.25,
            "flag": true,
            "empty": null
        }"#;
        let map = parse_json_object(sample).expect("valid JSON");
        assert_eq!(map.get("action").and_then(JsonVal::as_str), Some("organic_logo"));
        assert_eq!(
            map.get("text").and_then(JsonVal::as_str),
            Some("АЕТЕРНА \"3D\"")
        );
        assert_eq!(map.get("size").and_then(JsonVal::as_f64), Some(140.0));
        assert_eq!(map.get("depth_scale").and_then(JsonVal::as_f64), Some(1.25));
        assert_eq!(map.get("flag"), Some(&JsonVal::Bool(true)));
        assert_eq!(map.get("empty"), Some(&JsonVal::Null));

        // Malformed JSON rejected
        assert!(parse_json_object("not json").is_err());
        assert!(parse_json_object("{\"a\": }").is_err());
        assert!(parse_json_object("{\"a\": 1} trailing").is_err());
    }

    #[test]
    fn test_whitelist_validation() {
        assert_eq!(validate_scene("book-hero").unwrap(), "book-hero");
        assert_eq!(validate_scene("chaos-gif").unwrap(), "chaos-gif");
        assert!(validate_scene("evil;calc.exe").is_err());

        assert_eq!(validate_lang("bg").unwrap(), "bg");
        assert_eq!(validate_lang("en").unwrap(), "en");
        assert!(validate_lang("fr").is_err());

        assert_eq!(validate_preset("reels").unwrap(), "reels");
        assert_eq!(validate_preset("4k-vertical").unwrap(), "4k-vertical");
        assert_eq!(validate_preset("4k-cinema").unwrap(), "4k-cinema");
        assert!(validate_preset("8k-master").is_err());

        assert_eq!(validate_seconds(4.0).unwrap(), 4);
        assert_eq!(validate_seconds(15.0).unwrap(), 15);
        assert!(validate_seconds(3.0).is_err());
        assert!(validate_seconds(16.0).is_err());

        assert_eq!(validate_logo_size(80.0).unwrap(), 80);
        assert_eq!(validate_logo_size(200.0).unwrap(), 200);
        assert!(validate_logo_size(79.0).is_err());
        assert!(validate_logo_size(201.0).is_err());

        assert_eq!(
            sanitize_logo_text("АРХИТЕКТИ НА ХАОСА").unwrap(),
            "АРХИТЕКТИ НА ХАОСА"
        );
        assert!(sanitize_logo_text("AETERNA; rm -rf /").is_err());
        assert!(sanitize_logo_text("   ").is_err());

        assert_eq!(validate_glb_variant("full-hero").unwrap(), "full-hero");
        assert_eq!(validate_glb_variant("book-only").unwrap(), "book");
        assert!(validate_glb_variant("invalid-variant").is_err());

        assert_eq!(
            sanitize_upload_filename("../../sculpted depth.png").unwrap(),
            "sculpted_depth.png"
        );
        assert!(sanitize_upload_filename("payload.exe").is_err());
    }

    #[test]
    fn test_http_range_parser() {
        // Explicit start-end
        assert_eq!(
            parse_range_header("bytes=0-1023", 10_000),
            RangeResult::Satisfiable(0, 1023)
        );
        // Open-ended start-
        assert_eq!(
            parse_range_header("bytes=5000-", 10_000),
            RangeResult::Satisfiable(5000, 9999)
        );
        // Suffix -N
        assert_eq!(
            parse_range_header("bytes=-512", 10_000),
            RangeResult::Satisfiable(9488, 9999)
        );
        // End beyond EOF clamps to EOF - 1
        assert_eq!(
            parse_range_header("bytes=9000-999999", 10_000),
            RangeResult::Satisfiable(9000, 9999)
        );
        // Out of bounds -> 416 Unsatisfiable
        assert_eq!(
            parse_range_header("bytes=10000-10001", 10_000),
            RangeResult::Unsatisfiable
        );
        assert_eq!(
            parse_range_header("bytes=500-100", 10_000),
            RangeResult::Unsatisfiable
        );
        // Multi-range / malformed -> Invalid
        assert_eq!(
            parse_range_header("bytes=0-10, 20-30", 10_000),
            RangeResult::Invalid
        );
        assert_eq!(
            parse_range_header("items=0-10", 10_000),
            RangeResult::Invalid
        );
    }

    #[test]
    fn test_tool_discovery() {
        let hub = make_temp_test_dir("tools");
        let forge_dir = hub.join("tools").join("aeterna_3d_reel_forge");
        let bin_dir = hub.join("bin");
        fs::create_dir_all(&forge_dir).unwrap();
        fs::create_dir_all(&bin_dir).unwrap();

        fs::write(forge_dir.join("aeterna-reel-forge.exe"), vec![0u8; 128]).unwrap();
        fs::write(bin_dir.join("aeterna-ram-verifier.exe"), vec![0u8; 64]).unwrap();

        let tools = discover_tools(&hub);
        assert_eq!(tools.len(), 6);

        let m82 = tools.iter().find(|t| t.id == "m82_reel_forge").unwrap();
        assert!(m82.available);
        assert_eq!(m82.size_bytes, 128);

        let ram = tools.iter().find(|t| t.id == "ram_verifier").unwrap();
        assert!(ram.available);
        assert_eq!(ram.size_bytes, 64);

        let m37 = tools.iter().find(|t| t.id == "m37_3d_studio").unwrap();
        assert!(!m37.available);
        assert_eq!(m37.size_bytes, 0);

        let _ = fs::remove_dir_all(&hub);
    }

    #[test]
    fn test_base64_and_json_escape() {
        let decoded = decode_base64("data:image/png;base64,SGVsbG8gQUVURVJOQQ==").unwrap();
        assert_eq!(decoded, b"Hello AETERNA");
        assert!(decode_base64("not!valid!b64").is_err());

        assert_eq!(json_escape("a\"b\\c\n"), "\"a\\\"b\\\\c\\n\"");
    }

    #[test]
    fn test_log_ring_buffer_cap() {
        let mut st = JobState::new();
        for i in 0..100 {
            st.push_log(format!("line {}", i));
        }
        assert_eq!(st.log_tail.len(), MAX_LOG_LINES);
        assert_eq!(st.log_tail.front().unwrap(), "line 60");
        assert_eq!(st.log_tail.back().unwrap(), "line 99");
    }
}
