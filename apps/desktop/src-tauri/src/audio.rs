//! TTS 音频落盘：把回环 HTTP 音频下载到临时目录，供 LVE `PlaySound` 使用。
//!
//! 只接受 http(s) + 回环地址；限制大小/超时；文件放在
//! `%TEMP%\dounai-tts`，不写入日志正文。

use std::fs;
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;

use crate::proxy::is_loopback_url;

const MAX_BYTES: usize = 20 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(10);
/// 旧临时文件保留 10 分钟，之后在下一次落盘时清理。
const MAX_AGE: Duration = Duration::from_secs(600);

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpooledAudio {
    pub path: String,
    pub bytes: usize,
    pub content_type: String,
}

fn extension_for(url: &str, content_type: &str) -> &'static str {
    let path = url.split('?').next().unwrap_or(url).to_ascii_lowercase();
    if path.ends_with(".wav") {
        "wav"
    } else if path.ends_with(".ogg") {
        "ogg"
    } else if path.ends_with(".mp3") {
        "mp3"
    } else if path.ends_with(".m4a") {
        "m4a"
    } else if content_type.contains("wav") {
        "wav"
    } else if content_type.contains("ogg") {
        "ogg"
    } else {
        "mp3"
    }
}

fn cleanup(dir: &PathBuf) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(modified) = entry.metadata().and_then(|m| m.modified()) else {
            continue;
        };
        if now.duration_since(modified).unwrap_or_default() > MAX_AGE {
            let _ = fs::remove_file(path);
        }
    }
}

fn beep_wav(seconds: f32, freq: f32) -> Vec<u8> {
    let rate = 16_000u32;
    let count = (rate as f32 * seconds) as u32;
    let data_len = count * 2;
    let mut out = Vec::with_capacity(44 + data_len as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_len).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    for i in 0..count {
        let t = i as f32 / rate as f32;
        let envelope = 0.25 + 0.75 * (2.0 * std::f32::consts::PI * 5.0 * t).sin().abs();
        let sample = (f32::sin(2.0 * std::f32::consts::PI * freq * t) * envelope * 0.35 * 32767.0)
            as i16;
        out.extend_from_slice(&sample.to_le_bytes());
    }
    out
}

/// 生成一段固定短试听音频（A1 面板用），不读取用户内容。
#[tauri::command]
pub fn spool_test_audio() -> Result<SpooledAudio, String> {
    let dir = std::env::temp_dir().join("dounai-tts");
    fs::create_dir_all(&dir).map_err(|e| format!("创建临时目录失败：{e}"))?;
    cleanup(&dir);
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let path = dir.join(format!("test-{}-{}.wav", std::process::id(), stamp));
    let data = beep_wav(1.4, 660.0);
    fs::write(&path, &data).map_err(|e| format!("写入试听音频失败：{e}"))?;
    Ok(SpooledAudio {
        path: path.display().to_string(),
        bytes: data.len(),
        content_type: "audio/wav".into(),
    })
}

#[tauri::command]
pub async fn spool_tts_audio(url: String) -> Result<SpooledAudio, String> {
    if !is_loopback_url(&url) {
        return Err("只允许下载本机回环 http(s) 音频".into());
    }
    let client = reqwest::Client::builder()
        .timeout(TIMEOUT)
        .build()
        .map_err(|e| format!("创建下载客户端失败：{e}"))?;
    let response = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("下载 TTS 音频失败：{e}"))?;
    if !response.status().is_success() {
        return Err(format!("下载 TTS 音频失败：HTTP {}", response.status()));
    }
    if let Some(length) = response.content_length() {
        if length as usize > MAX_BYTES {
            return Err(format!("TTS 音频超过上限（{} bytes）", MAX_BYTES));
        }
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("audio/mpeg")
        .to_string();
    let mut data = Vec::new();
    let mut response = response;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("读取 TTS 音频失败：{e}"))?
    {
        if data.len() + chunk.len() > MAX_BYTES {
            return Err(format!("TTS 音频超过上限（{} bytes）", MAX_BYTES));
        }
        data.extend_from_slice(&chunk);
    }
    if data.is_empty() {
        return Err("TTS 音频为空".into());
    }

    let dir = std::env::temp_dir().join("dounai-tts");
    fs::create_dir_all(&dir).map_err(|e| format!("创建临时目录失败：{e}"))?;
    cleanup(&dir);
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let path = dir.join(format!(
        "tts-{}-{}.{}",
        std::process::id(),
        stamp,
        extension_for(&url, &content_type)
    ));
    fs::write(&path, &data).map_err(|e| format!("写入 TTS 临时文件失败：{e}"))?;
    Ok(SpooledAudio {
        path: path.display().to_string(),
        bytes: data.len(),
        content_type,
    })
}
