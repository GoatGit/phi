use base64::Engine as _;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::Duration;
use tauri::Emitter;

const MAX_AUDIO_BYTES: usize = 10 * 1024 * 1024;
const TARGET_SAMPLE_RATE: u32 = 16_000;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(45);

/// 默认双地域阿里云香港 FC 中转端点（免 ICP 备案，自带免费 HTTPS）。
/// - 国内（百炼千问 qwen3-asr-flash）：phi-voice-relay-cn
/// - 海外（Groq whisper-large-v3-turbo）：phi-voice-relay-hk
const DEFAULT_CN_RELAY_URL: &str = "https://phi-voirelay-cn-gbdflyapas.cn-hongkong.fcapp.run";
const DEFAULT_OVERSEAS_RELAY_URL: &str = "https://phi-voirelay-hk-gugflyapas.cn-hongkong.fcapp.run";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceRecordedAudio {
    pub audio_base64: String,
    pub mime_type: String,
    pub duration_seconds: u32,
}

struct ActiveRecording {
    stop_tx: mpsc::Sender<()>,
    samples: Arc<Mutex<Vec<f32>>>,
    sample_rate: u32,
    join: Option<JoinHandle<()>>,
}

fn recorder_slot() -> &'static Mutex<Option<ActiveRecording>> {
    static SLOT: OnceLock<Mutex<Option<ActiveRecording>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

fn encode_wav_16k_mono(input: &[f32], input_rate: u32) -> (Vec<u8>, u32) {
    let ratio = (input_rate.max(1) as f64) / (TARGET_SAMPLE_RATE as f64);
    let out_len = ((input.len() as f64) / ratio).round().max(1.0) as usize;
    let mut pcm = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let start = ((i as f64) * ratio).round() as usize;
        let end = (((i + 1) as f64) * ratio).round().min(input.len() as f64) as usize;
        let sample = if end > start && start < input.len() {
            let slice = &input[start..end];
            slice.iter().copied().sum::<f32>() / (slice.len() as f32)
        } else {
            input.get(start).copied().unwrap_or(0.0)
        };
        let clamped = sample.clamp(-1.0, 1.0);
        let s16 = if clamped < 0.0 {
            (clamped * 32768.0) as i16
        } else {
            (clamped * 32767.0) as i16
        };
        pcm.push(s16);
    }

    let data_bytes = (pcm.len() * 2) as u32;
    let mut buf = Vec::with_capacity(44 + data_bytes as usize);
    buf.extend_from_slice(b"RIFF");
    buf.extend_from_slice(&(36 + data_bytes).to_le_bytes());
    buf.extend_from_slice(b"WAVE");
    buf.extend_from_slice(b"fmt ");
    buf.extend_from_slice(&16u32.to_le_bytes());
    buf.extend_from_slice(&1u16.to_le_bytes()); // PCM
    buf.extend_from_slice(&1u16.to_le_bytes()); // mono
    buf.extend_from_slice(&TARGET_SAMPLE_RATE.to_le_bytes());
    buf.extend_from_slice(&(TARGET_SAMPLE_RATE * 2).to_le_bytes());
    buf.extend_from_slice(&2u16.to_le_bytes());
    buf.extend_from_slice(&16u16.to_le_bytes());
    buf.extend_from_slice(b"data");
    buf.extend_from_slice(&data_bytes.to_le_bytes());
    for s in &pcm {
        buf.extend_from_slice(&s.to_le_bytes());
    }
    let duration_seconds = ((pcm.len() as f64) / (TARGET_SAMPLE_RATE as f64))
        .ceil()
        .max(1.0) as u32;
    (buf, duration_seconds)
}

const MASKED_API_KEY: &str = "••••••";
const MIC_INIT_TIMEOUT: Duration = Duration::from_secs(30);

fn is_valid_custom_stt_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("https://") {
        let _ = reqwest::Url::parse(trimmed).map_err(|_| "自定义语音接口地址无效".to_string())?;
        return Ok(trimmed.to_string());
    }
    if lower.starts_with("http://") {
        let _ = reqwest::Url::parse(trimmed).map_err(|_| "自定义语音接口地址无效".to_string())?;
        if crate::proxy::http_client::is_loopback_url(trimmed) {
            return Ok(trimmed.to_string());
        }
        return Err("非本机语音接口必须使用 HTTPS，避免明文传输音频与 API Key".to_string());
    }
    Err("自定义语音接口仅支持 HTTPS 或本机 HTTP".to_string())
}

fn merge_voice_settings_for_save(
    mut incoming: VoiceSettings,
    existing: &VoiceSettings,
) -> VoiceSettings {
    // 保留已有密钥：前端回传脱敏占位符时不覆盖真实 API Key
    if incoming.api_key.as_deref().map(str::trim) == Some(MASKED_API_KEY) {
        incoming.api_key = existing.api_key.clone();
    } else if incoming
        .api_key
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| s.is_empty())
    {
        incoming.api_key = None;
    }
    incoming.base_url = incoming
        .base_url
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty());
    incoming.model = incoming
        .model
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    incoming
}

/// 原生 Rust 麦克风录音（绕过 macOS WKWebView `getUserMedia` 限制，稳定触发系统权限弹窗）。
/// 放到 `spawn_blocking` 中执行，避免权限弹窗或驱动初始化阻塞 Tauri 主线程。
#[tauri::command]
pub async fn voice_start_recording(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || voice_start_recording_blocking(app))
        .await
        .map_err(|e| format!("录音任务执行失败：{e}"))?
}

fn voice_start_recording_blocking(app: tauri::AppHandle) -> Result<(), String> {
    let mut slot = recorder_slot()
        .lock()
        .map_err(|_| "recorder_lock_poisoned".to_string())?;
    if slot.is_some() {
        return Ok(());
    }

    let (ready_tx, ready_rx) = mpsc::channel::<Result<u32, String>>();
    let (stop_tx, stop_rx) = mpsc::channel::<()>();
    let samples = Arc::new(Mutex::new(Vec::<f32>::new()));
    let samples_bg = Arc::clone(&samples);
    let level_bits = Arc::new(AtomicU32::new(0));
    let level_bits_bg = Arc::clone(&level_bits);

    let join = std::thread::spawn(move || {
        let host = cpal::default_host();
        let Some(device) = host.default_input_device() else {
            let _ = ready_tx.send(Err("未检测到可用的麦克风设备".to_string()));
            return;
        };
        let supported = match device.default_input_config() {
            Ok(cfg) => cfg,
            Err(e) => {
                let raw = e.to_string();
                let friendly = if raw.contains("coreaudio-rs") || raw.contains("NoDevice") {
                    "未检测到可用的麦克风输入设备，请先连接麦克风或开启 iPhone 连续互通麦克风"
                        .to_string()
                } else {
                    format!("无法读取麦克风配置：{raw}")
                };
                let _ = ready_tx.send(Err(friendly));
                return;
            }
        };
        let sample_rate = supported.sample_rate().0;
        let channels = supported.channels() as usize;
        let err_fn = |err| {
            eprintln!("[phi-voice] input stream error: {err}");
        };

        let stream_res = match supported.sample_format() {
            cpal::SampleFormat::F32 => {
                let buf = Arc::clone(&samples_bg);
                let lvl = Arc::clone(&level_bits_bg);
                device.build_input_stream(
                    &supported.into(),
                    move |data: &[f32], _| {
                        let mut sum_sq = 0.0_f32;
                        let mut count = 0usize;
                        if let Ok(mut out) = buf.lock() {
                            for frame in data.chunks(channels.max(1)) {
                                let mono = frame.iter().copied().sum::<f32>()
                                    / (frame.len().max(1) as f32);
                                sum_sq += mono * mono;
                                count += 1;
                                out.push(mono);
                            }
                        }
                        if count > 0 {
                            let rms = (sum_sq / count as f32).sqrt();
                            let prev = f32::from_bits(lvl.load(Ordering::Relaxed));
                            if rms > prev {
                                lvl.store(rms.to_bits(), Ordering::Relaxed);
                            }
                        }
                    },
                    err_fn,
                    None,
                )
            }
            cpal::SampleFormat::I16 => {
                let buf = Arc::clone(&samples_bg);
                let lvl = Arc::clone(&level_bits_bg);
                device.build_input_stream(
                    &supported.into(),
                    move |data: &[i16], _| {
                        let mut sum_sq = 0.0_f32;
                        let mut count = 0usize;
                        if let Ok(mut out) = buf.lock() {
                            for frame in data.chunks(channels.max(1)) {
                                let mono = frame.iter().map(|&s| (s as f32) / 32768.0).sum::<f32>()
                                    / (frame.len().max(1) as f32);
                                sum_sq += mono * mono;
                                count += 1;
                                out.push(mono);
                            }
                        }
                        if count > 0 {
                            let rms = (sum_sq / count as f32).sqrt();
                            let prev = f32::from_bits(lvl.load(Ordering::Relaxed));
                            if rms > prev {
                                lvl.store(rms.to_bits(), Ordering::Relaxed);
                            }
                        }
                    },
                    err_fn,
                    None,
                )
            }
            cpal::SampleFormat::U16 => {
                let buf = Arc::clone(&samples_bg);
                let lvl = Arc::clone(&level_bits_bg);
                device.build_input_stream(
                    &supported.into(),
                    move |data: &[u16], _| {
                        let mut sum_sq = 0.0_f32;
                        let mut count = 0usize;
                        if let Ok(mut out) = buf.lock() {
                            for frame in data.chunks(channels.max(1)) {
                                let mono = frame
                                    .iter()
                                    .map(|&s| ((s as f32) - 32768.0) / 32768.0)
                                    .sum::<f32>()
                                    / (frame.len().max(1) as f32);
                                sum_sq += mono * mono;
                                count += 1;
                                out.push(mono);
                            }
                        }
                        if count > 0 {
                            let rms = (sum_sq / count as f32).sqrt();
                            let prev = f32::from_bits(lvl.load(Ordering::Relaxed));
                            if rms > prev {
                                lvl.store(rms.to_bits(), Ordering::Relaxed);
                            }
                        }
                    },
                    err_fn,
                    None,
                )
            }
            other => {
                let _ = ready_tx.send(Err(format!("不支持的麦克风采样格式：{other:?}")));
                return;
            }
        };

        let stream = match stream_res {
            Ok(s) => s,
            Err(e) => {
                let _ = ready_tx.send(Err(format!("无法打开麦克风：{e}")));
                return;
            }
        };
        if let Err(e) = stream.play() {
            let _ = ready_tx.send(Err(format!("无法启动麦克风录音：{e}")));
            return;
        }
        let _ = ready_tx.send(Ok(sample_rate));
        loop {
            match stop_rx.recv_timeout(Duration::from_millis(45)) {
                Ok(()) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    let rms = f32::from_bits(level_bits.swap(0, Ordering::Relaxed));
                    let level = ((rms - 0.008) * 10.0).clamp(0.0, 1.0);
                    let _ = app.emit("voice:level", level);
                }
            }
        }
        drop(stream);
    });

    match ready_rx.recv_timeout(MIC_INIT_TIMEOUT) {
        Ok(Ok(sample_rate)) => {
            *slot = Some(ActiveRecording {
                stop_tx,
                samples,
                sample_rate,
                join: Some(join),
            });
            Ok(())
        }
        Ok(Err(msg)) => {
            let _ = join.join();
            Err(msg)
        }
        Err(_) => {
            let _ = stop_tx.send(());
            // 不要在持有 recorder_slot() 全局锁时阻塞 join()，交给后台线程收尾避免死锁
            let _ = std::thread::spawn(move || {
                let _ = join.join();
            });
            Err("麦克风初始化超时，请在系统设置中检查麦克风权限".to_string())
        }
    }
}

#[tauri::command]
pub async fn voice_stop_recording() -> Result<VoiceRecordedAudio, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut rec = recorder_slot()
            .lock()
            .map_err(|_| "recorder_lock_poisoned".to_string())?
            .take()
            .ok_or_else(|| "not_recording".to_string())?;
        let _ = rec.stop_tx.send(());
        if let Some(join) = rec.join.take() {
            let _ = join.join();
        }
        let samples = rec
            .samples
            .lock()
            .map_err(|_| "samples_lock_poisoned".to_string())?
            .clone();
        if samples.is_empty() {
            return Err("empty_audio".to_string());
        }
        let (wav, duration_seconds) = encode_wav_16k_mono(&samples, rec.sample_rate);
        Ok(VoiceRecordedAudio {
            audio_base64: base64::engine::general_purpose::STANDARD.encode(wav),
            mime_type: "audio/wav".to_string(),
            duration_seconds,
        })
    })
    .await
    .map_err(|e| format!("停止录音任务失败：{e}"))?
}

#[tauri::command]
pub async fn voice_cancel_recording() {
    let _ = tauri::async_runtime::spawn_blocking(|| {
        if let Ok(mut guard) = recorder_slot().lock() {
            if let Some(mut rec) = guard.take() {
                let _ = rec.stop_tx.send(());
                if let Some(join) = rec.join.take() {
                    let _ = join.join();
                }
            }
        }
    })
    .await;
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTranscribeRequest {
    pub audio_base64: String,
    pub mime_type: String,
    #[serde(default)]
    pub duration_seconds: Option<u32>,
    #[serde(default)]
    pub language: Option<String>,
    /// "cn" | "overseas"
    #[serde(default)]
    pub region_hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTranscribeResponse {
    pub text: String,
    pub duration_seconds: u32,
    pub region: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceSettings {
    /// 可选：用户自定义 OpenAI 兼容 /audio/transcriptions 端点（或本地 whisper.cpp）
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
}

fn select_relay_url(region_hint: Option<&str>) -> (&'static str, Option<String>) {
    let is_cn = region_hint
        .map(|s| s.eq_ignore_ascii_case("cn"))
        .unwrap_or(true);
    let region = if is_cn { "cn" } else { "overseas" };

    let env_key = if is_cn {
        "PHI_VOICE_RELAY_CN_URL"
    } else {
        "PHI_VOICE_RELAY_OVERSEAS_URL"
    };
    if let Ok(url) = std::env::var(env_key) {
        let trimmed = url.trim().trim_end_matches('/').to_string();
        if !trimmed.is_empty() {
            return (region, Some(trimmed));
        }
    }
    let fallback = if is_cn {
        DEFAULT_CN_RELAY_URL
    } else {
        DEFAULT_OVERSEAS_RELAY_URL
    };
    if !fallback.is_empty() {
        return (region, Some(fallback.to_string()));
    }
    (region, None)
}

fn load_device_id() -> String {
    let cfg_dir = crate::config::get_app_config_dir();
    if let Ok(node) = crate::bots::domain::load_or_create_node_identity_in(&cfg_dir) {
        return node.node_id;
    }
    "unknown-device".to_string()
}

fn load_voice_settings() -> VoiceSettings {
    let path = crate::config::get_app_config_dir().join("voice_settings.json");
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

#[tauri::command]
pub fn voice_save_settings(settings: VoiceSettings) -> Result<(), String> {
    let existing = load_voice_settings();
    let merged = merge_voice_settings_for_save(settings, &existing);
    if let Some(base_url) = merged.base_url.as_deref() {
        is_valid_custom_stt_url(base_url)?;
    }

    let path = crate::config::get_app_config_dir().join("voice_settings.json");
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_string_pretty(&merged).map_err(|e| e.to_string())?;
    let tmp = path.with_file_name(format!(".voice_settings.{}.tmp", uuid::Uuid::new_v4()));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    use std::io::Write;
    let mut file = opts.open(&tmp).map_err(|e| e.to_string())?;
    if let Err(e) = file
        .write_all(json.as_bytes())
        .and_then(|()| file.sync_all())
    {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    if let Err(e) = std::fs::rename(&tmp, &path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

#[tauri::command]
pub fn voice_get_settings() -> Result<VoiceSettings, String> {
    let mut s = load_voice_settings();
    if s.api_key.as_deref().is_some_and(|k| !k.trim().is_empty()) {
        s.api_key = Some(MASKED_API_KEY.to_string());
    }
    Ok(s)
}

fn has_crlf(s: &str) -> bool {
    s.contains('\r') || s.contains('\n') || s.contains('\0')
}

async fn read_voice_response_limited(mut resp: reqwest::Response) -> String {
    const MAX_BYTES: usize = 2 * 1024 * 1024;
    let mut buf = Vec::new();
    while let Ok(Some(chunk)) = resp.chunk().await {
        if buf.len().saturating_add(chunk.len()) > MAX_BYTES {
            break;
        }
        buf.extend_from_slice(&chunk);
    }
    String::from_utf8_lossy(&buf).into_owned()
}

#[tauri::command]
pub async fn voice_transcribe(
    req: VoiceTranscribeRequest,
) -> Result<VoiceTranscribeResponse, String> {
    let trimmed_b64 = req.audio_base64.trim();
    if trimmed_b64.len() > MAX_AUDIO_BYTES * 4 / 3 + 4 {
        return Err("audio_too_large".to_string());
    }
    let audio_bytes = base64::engine::general_purpose::STANDARD
        .decode(trimmed_b64)
        .map_err(|_| "invalid_audio_base64".to_string())?;
    if audio_bytes.is_empty() {
        return Err("empty_audio".to_string());
    }
    if audio_bytes.len() > MAX_AUDIO_BYTES {
        return Err("audio_too_large".to_string());
    }
    if has_crlf(&req.mime_type) || req.language.as_deref().is_some_and(has_crlf) {
        return Err("invalid_voice_header_field".to_string());
    }

    // 1. 优先走用户自有 STT 端点（OpenAI / Groq / 硅基流动 / 本地 whisper.cpp）
    let custom = load_voice_settings();
    if let Some(base_url) = custom
        .base_url
        .as_deref()
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty())
    {
        let base_url = is_valid_custom_stt_url(base_url)?;
        let client = crate::proxy::http_client::for_url(&base_url);
        let model = custom
            .model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("whisper-large-v3-turbo");
        if has_crlf(model) {
            return Err("invalid_voice_header_field".to_string());
        }
        let ext = if req.mime_type.contains("mp4") {
            "m4a"
        } else if req.mime_type.contains("webm") {
            "webm"
        } else {
            "wav"
        };
        let boundary = format!("----phi-voice-{}", uuid::Uuid::new_v4().simple());
        let mut body_bytes = Vec::with_capacity(audio_bytes.len() + 512);
        body_bytes.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n{model}\r\n\
                 --{boundary}\r\nContent-Disposition: form-data; name=\"response_format\"\r\n\r\njson\r\n"
            )
            .as_bytes(),
        );
        if let Some(lang) = req.language.as_deref().filter(|s| !s.trim().is_empty()) {
            let lang = lang.trim();
            body_bytes.extend_from_slice(
                format!(
                    "--{boundary}\r\nContent-Disposition: form-data; name=\"language\"\r\n\r\n{lang}\r\n"
                )
                .as_bytes(),
            );
        }
        body_bytes.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"audio.{ext}\"\r\nContent-Type: {}\r\n\r\n",
                req.mime_type
            )
            .as_bytes(),
        );
        body_bytes.extend_from_slice(&audio_bytes);
        body_bytes.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        let mut builder = client
            .post(format!("{base_url}/audio/transcriptions"))
            .timeout(REQUEST_TIMEOUT)
            .header(
                reqwest::header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(body_bytes);
        if let Some(key) = custom
            .api_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != MASKED_API_KEY)
        {
            builder = builder.bearer_auth(key);
        }
        let resp = builder
            .send()
            .await
            .map_err(|e| format!("network_error:{e}"))?;
        let status = resp.status();
        let body = read_voice_response_limited(resp).await;
        if !status.is_success() {
            return Err(format!("custom_stt_error:{status}:{body}"));
        }
        let parsed: serde_json::Value =
            serde_json::from_str(&body).map_err(|_| "invalid_stt_response".to_string())?;
        let text = parsed
            .get("text")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        return Ok(VoiceTranscribeResponse {
            text,
            duration_seconds: req.duration_seconds.unwrap_or(1),
            region: "custom".to_string(),
        });
    }

    // 2. 否则按地域走 PHI 阿里云香港 FC 免费中转
    let (region, Some(relay_url)) = select_relay_url(req.region_hint.as_deref()) else {
        return Err("not_configured".to_string());
    };
    let device_id = load_device_id();
    let payload = serde_json::json!({
        "audioBase64": trimmed_b64,
        "mimeType": req.mime_type,
        "language": req.language.unwrap_or_default(),
    });
    let client = crate::proxy::http_client::for_url(&relay_url);
    let resp = client
        .post(format!("{relay_url}/v1/voice/transcribe"))
        .timeout(REQUEST_TIMEOUT)
        .header("X-PHI-Device-Id", device_id)
        .header("X-PHI-App-Version", env!("CARGO_PKG_VERSION"))
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("network_error:{e}"))?;

    let status = resp.status();
    let body = read_voice_response_limited(resp).await;
    if status.as_u16() == 402 {
        return Err("quota_exhausted".to_string());
    }
    if status.as_u16() == 429 {
        return Err("rate_limited".to_string());
    }
    if status.as_u16() == 503 {
        return Err("budget_paused".to_string());
    }
    if !status.is_success() {
        return Err(format!("relay_error:{status}:{body}"));
    }
    let parsed: serde_json::Value =
        serde_json::from_str(&body).map_err(|_| "invalid_relay_response".to_string())?;
    let text = parsed
        .get("text")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let duration_seconds = parsed
        .get("durationSeconds")
        .and_then(|v| v.as_u64())
        .map(|n| n as u32)
        .or(req.duration_seconds)
        .unwrap_or(1);
    Ok(VoiceTranscribeResponse {
        text,
        duration_seconds,
        region: region.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::{
        encode_wav_16k_mono, is_valid_custom_stt_url, merge_voice_settings_for_save,
        select_relay_url, VoiceSettings, MASKED_API_KEY,
    };

    #[test]
    fn selects_region_labels_consistently() {
        let (cn_region, _) = select_relay_url(Some("cn"));
        assert_eq!(cn_region, "cn");
        let (overseas_region, _) = select_relay_url(Some("overseas"));
        assert_eq!(overseas_region, "overseas");
    }

    #[test]
    fn encodes_valid_16k_mono_wav_header() {
        let samples = vec![0.0f32; 48_000];
        let (wav, secs) = encode_wav_16k_mono(&samples, 48_000);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(secs, 1);
        assert_eq!(wav.len(), 44 + 16_000 * 2);
    }

    #[test]
    fn merge_voice_settings_preserves_key_on_mask_and_clears_on_empty() {
        let existing = VoiceSettings {
            base_url: Some("https://api.groq.com/openai/v1".to_string()),
            api_key: Some("gsk_real_secret".to_string()),
            model: Some("whisper-large-v3-turbo".to_string()),
        };
        let masked_incoming = VoiceSettings {
            base_url: Some("https://api.openai.com/v1/".to_string()),
            api_key: Some(MASKED_API_KEY.to_string()),
            model: Some("whisper-1".to_string()),
        };
        let merged = merge_voice_settings_for_save(masked_incoming, &existing);
        assert_eq!(merged.api_key.as_deref(), Some("gsk_real_secret"));
        assert_eq!(
            merged.base_url.as_deref(),
            Some("https://api.openai.com/v1")
        );

        let cleared = merge_voice_settings_for_save(
            VoiceSettings {
                base_url: None,
                api_key: Some("   ".to_string()),
                model: None,
            },
            &existing,
        );
        assert_eq!(cleared.api_key, None);
    }

    #[test]
    fn validates_custom_stt_url_scheme_and_loopback() {
        assert!(is_valid_custom_stt_url("https://api.groq.com/openai/v1").is_ok());
        assert!(is_valid_custom_stt_url("http://127.0.0.1:8080/v1").is_ok());
        assert!(is_valid_custom_stt_url("http://localhost:9000").is_ok());
        assert!(is_valid_custom_stt_url("http://example.com/v1").is_err());
        assert!(is_valid_custom_stt_url("file:///etc/passwd").is_err());
    }
}
