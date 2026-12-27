//! AI explanations through an API the user connects with their own key
//! (desktop only).
//!
//! Setsuna ships no key and runs no proxy: requests go straight from the
//! user's computer to the provider they picked. OpenRouter, OpenAI, DeepSeek
//! and "custom" (Ollama, LM Studio, any compatible server) speak the OpenAI
//! chat-completions format; Claude uses its own Messages API.
//!
//! * Keys live in the system credential store and never reach the frontend,
//!   the settings, backups or logs. The addresses of the known providers are
//!   fixed here, so a key can't be sent anywhere else by changing a setting.
//! * Answers are streamed to the frontend as `ai://chunk` events.
//! * Commands fail with `"<kind>|<detail>"`; `aiErrorText` in
//!   `src/utils/aiAssistant.ts` turns the kind into a readable message.
//!
//! Older builds ran Gemma 4 locally through llama.cpp. That is gone; what is
//! left is `ai_delete_local_data`, which frees the ~5 GB it downloaded.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::future::Future;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};

const KEYRING_SERVICE: &str = "com.serichka.setsuna";
const ANTHROPIC_VERSION: &str = "2026-10-21";
/// Reasoning counts towards these limits on most providers. OpenRouter also
/// reserves credit for the whole limit, so it can't be simply "very large".
const MAX_TOKENS: u32 = 8_000;
const MAX_TOKENS_THINKING: u32 = 16_000;

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Provider {
    OpenRouter,
    OpenAi,
    DeepSeek,
    Anthropic,
    Custom,
}

const PROVIDERS: [Provider; 5] = [
    Provider::OpenRouter,
    Provider::OpenAi,
    Provider::DeepSeek,
    Provider::Anthropic,
    Provider::Custom,
];

impl Provider {
    fn parse(id: &str) -> Result<Self, String> {
        PROVIDERS
            .into_iter()
            .find(|provider| provider.id() == id)
            .ok_or_else(|| fail("other", format!("Unknown provider: {id}")))
    }

    fn id(self) -> &'static str {
        match self {
            Provider::OpenRouter => "openrouter",
            Provider::OpenAi => "openai",
            Provider::DeepSeek => "deepseek",
            Provider::Anthropic => "anthropic",
            Provider::Custom => "custom",
        }
    }

    fn base_url(self, custom: Option<&str>) -> Result<String, String> {
        Ok(match self {
            Provider::OpenRouter => "https://openrouter.ai/api/v1".into(),
            Provider::OpenAi => "https://api.openai.com/v1".into(),
            Provider::DeepSeek => "https://api.deepseek.com".into(),
            Provider::Anthropic => "https://api.anthropic.com/v1".into(),
            Provider::Custom => custom_base_url(custom.unwrap_or_default())?,
        })
    }
}

fn fail(kind: &str, detail: impl std::fmt::Display) -> String {
    format!("{kind}|{detail}")
}

/// Is this host the user's own machine or local network?
fn is_local_host(host: &str) -> bool {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    match host.parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => ip.is_loopback() || ip.is_private() || ip.is_link_local(),
        Ok(IpAddr::V6(ip)) => ip.is_loopback() || (ip.segments()[0] & 0xfe00) == 0xfc00,
        Err(_) => host == "localhost" || !host.contains('.') || host.ends_with(".local") || host.ends_with(".lan"),
    }
}

/// Checks a user-supplied address. Plain http is only for local servers: over
/// the internet it would expose both the key and the text.
fn custom_base_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let trimmed = trimmed.strip_suffix("/chat/completions").unwrap_or(trimmed);
    if trimmed.is_empty() {
        return Err(fail("no_url", ""));
    }
    let url = reqwest::Url::parse(trimmed).map_err(|e| fail("bad_url", e))?;
    let host = url.host_str().unwrap_or_default();
    match url.scheme() {
        "https" if !host.is_empty() => {}
        "http" if is_local_host(host) => {}
        "http" => return Err(fail("insecure_url", host)),
        _ => return Err(fail("bad_url", trimmed)),
    }
    if url.query().is_some() || url.fragment().is_some() || !url.username().is_empty() || url.password().is_some() {
        return Err(fail("bad_url", "Only the address itself, without ?, # or a login"));
    }
    Ok(trimmed.to_string())
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

fn key_entry(provider: Provider) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, &format!("ai-{}", provider.id())).map_err(|e| fail("keyring", e))
}

fn read_key(provider: Provider) -> Result<Option<String>, String> {
    match key_entry(provider)?.get_password() {
        Ok(key) => Ok(Some(key)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(fail("keyring", error)),
    }
}

/// The credential store can block (D-Bus on Linux), so it stays off the async threads.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| fail("other", e))?
}

/// The key for a request. Only a custom server may work without one.
async fn key_for(provider: Provider) -> Result<Option<String>, String> {
    let key = blocking(move || read_key(provider)).await?;
    if key.is_none() && provider != Provider::Custom {
        return Err(fail("no_key", ""));
    }
    Ok(key)
}

/// Saves the key of a provider; an empty one removes it.
#[tauri::command]
pub async fn ai_set_key(provider: String, key: String) -> Result<(), String> {
    let provider = Provider::parse(&provider)?;
    let key = key.trim().to_string();
    if !key.chars().all(|c| c.is_ascii_graphic()) {
        return Err(fail("bad_key", ""));
    }
    blocking(move || {
        let entry = key_entry(provider)?;
        if key.is_empty() {
            return match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(error) => Err(fail("keyring", error)),
            };
        }
        entry.set_password(&key).map_err(|e| fail("keyring", e))
    })
    .await
}

// ---------------------------------------------------------------------------
// Status and what the old local model left on the disk
// ---------------------------------------------------------------------------

fn ai_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("ai");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// Exactly the files older builds created, never the rest of a folder the user picked.
fn local_leftovers(ai_dir: &Path) -> Vec<PathBuf> {
    const MODEL: &str = "gemma-4-E4B-it-Q4_K_M.gguf";
    let mut folders = vec![ai_dir.join("models")];
    let custom = fs::read_to_string(ai_dir.join("config.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|config| config.get("modelsDir").and_then(Value::as_str).map(PathBuf::from))
        .filter(|dir| dir.is_absolute());
    folders.extend(custom);
    let mut paths: Vec<PathBuf> = folders
        .iter()
        .flat_map(|dir| ["", ".part", ".ok"].map(|suffix| dir.join(format!("{MODEL}{suffix}"))))
        .collect();
    paths.push(ai_dir.join("runtime"));
    paths.push(ai_dir.join("server.log"));
    paths.retain(|path| path.exists());
    paths
}

fn size_of(path: &Path) -> u64 {
    let Ok(meta) = fs::symlink_metadata(path) else { return 0 };
    if !meta.is_dir() {
        return meta.len();
    }
    fs::read_dir(path)
        .map(|entries| entries.flatten().map(|entry| size_of(&entry.path())).sum())
        .unwrap_or(0)
}

#[tauri::command]
pub async fn ai_status(app: AppHandle) -> Result<Value, String> {
    let dir = ai_dir(&app)?;
    blocking(move || {
        let mut keys = serde_json::Map::new();
        let mut key_error = None;
        for provider in PROVIDERS {
            let saved = read_key(provider).unwrap_or_else(|error| {
                key_error = Some(error);
                None
            });
            keys.insert(provider.id().into(), json!(saved.is_some()));
        }
        let local_bytes: u64 = local_leftovers(&dir).iter().map(|path| size_of(path)).sum();
        Ok(json!({ "keys": keys, "keyError": key_error, "localBytes": local_bytes }))
    })
    .await
}

#[tauri::command]
pub async fn ai_delete_local_data(app: AppHandle) -> Result<(), String> {
    let dir = ai_dir(&app)?;
    blocking(move || {
        for path in local_leftovers(&dir) {
            let removed = if path.is_dir() { fs::remove_dir_all(&path) } else { fs::remove_file(&path) };
            removed.map_err(|e| fail("other", format!("{}: {e}", path.display())))?;
        }
        // Only an empty folder goes away here.
        let _ = fs::remove_dir(dir.join("models"));
        let _ = fs::remove_file(dir.join("config.json"));
        Ok(())
    })
    .await
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

struct ChatRequest {
    provider: Provider,
    base_url: String,
    key: Option<String>,
    model: String,
    messages: Vec<Value>,
    think: bool,
    max_tokens: u32,
}

/// Claude models from before the effort setting; they would reject it.
fn claude_without_effort(model: &str) -> bool {
    ["claude-3", "claude-haiku-4", "claude-sonnet-4-0", "claude-sonnet-4-2", "claude-sonnet-4-5", "claude-opus-4-0", "claude-opus-4-1", "claude-opus-4-2"]
        .iter()
        .any(|prefix| model.starts_with(prefix))
}

/// The request body. `extras` are the tuning fields a model or a server may not
/// know; the request is repeated without them when it is refused as malformed.
fn chat_body(request: &ChatRequest, extras: bool) -> Value {
    let effort = if request.think { "high" } else { "low" };
    if request.provider == Provider::Anthropic {
        let is_system = |message: &&Value| message["role"] == "system";
        let system: Vec<&str> = request.messages.iter().filter(is_system).filter_map(|m| m["content"].as_str()).collect();
        let messages: Vec<&Value> = request.messages.iter().filter(|m| !is_system(m)).collect();
        let mut body = json!({
            "model": request.model,
            "max_tokens": request.max_tokens,
            "stream": true,
            "messages": messages,
        });
        if !system.is_empty() {
            body["system"] = json!(system.join("\n\n"));
        }
        if extras && !claude_without_effort(&request.model) {
            body["output_config"] = json!({ "effort": effort });
        }
        return body;
    }

    let mut body = json!({
        "model": request.model,
        "stream": true,
        "messages": request.messages,
    });
    let limit = if request.provider == Provider::OpenAi { "max_completion_tokens" } else { "max_tokens" };
    body[limit] = json!(request.max_tokens);
    if !extras {
        return body;
    }
    body["stream_options"] = json!({ "include_usage": true });
    match request.provider {
        Provider::OpenRouter => body["reasoning"] = json!({ "effort": effort }),
        Provider::OpenAi => body["reasoning_effort"] = json!(effort),
        Provider::DeepSeek => {
            body["thinking"] = json!({ "type": if request.think { "enabled" } else { "disabled" } });
            if request.think {
                body["reasoning_effort"] = json!(effort);
            }
        }
        Provider::Custom if request.think => body["reasoning_effort"] = json!(effort),
        Provider::Custom | Provider::Anthropic => {}
    }
    body
}

fn http_client() -> Result<reqwest::Client, String> {
    crate::http_client::builder()
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(300))
        // A redirect must not carry the text to another address.
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| fail("other", e))
}

fn with_auth(builder: reqwest::RequestBuilder, provider: Provider, key: Option<&str>) -> reqwest::RequestBuilder {
    let builder = match key {
        Some(key) => builder.bearer_auth(key),
        None => builder,
    };
    match provider {
        Provider::Anthropic => builder.header("anthropic-version", ANTHROPIC_VERSION),
        Provider::OpenRouter => builder.header("X-Title", "Setsuna"),
        _ => builder,
    }
}

fn network_error(error: reqwest::Error) -> String {
    let kind = if error.is_timeout() { "timeout" } else { "network" };
    // reqwest's own text is just "error sending request"; the cause says why.
    let error = error.without_url();
    let mut detail = error.to_string();
    let mut source = std::error::Error::source(&error);
    while let Some(cause) = source {
        detail = cause.to_string();
        source = cause.source();
    }
    fail(kind, detail)
}

/// Sorts a provider's refusal into the kinds the interface can explain.
fn api_error(status: u16, body: &str, key: Option<&str>) -> String {
    let parsed: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    // Ollama answers {"error": "text"}, everyone else {"error": {"message", "type", "code"}}.
    let error = &parsed["error"];
    let message = error["message"].as_str().or(error.as_str()).unwrap_or(body);
    let mut detail: String = message.split_whitespace().collect::<Vec<_>>().join(" ");
    // Some providers quote the key back; errors are shown and kept in the history.
    if let Some(key) = key.filter(|key| !key.is_empty()) {
        detail = detail.replace(key, "…");
    }
    let detail: String = detail.chars().take(300).collect();
    let code = format!(
        "{} {}",
        error["code"].as_str().unwrap_or_default(),
        error["type"].as_str().unwrap_or_default()
    );
    let out_of_money = ["insufficient_quota", "balance_exhausted", "limit_exceeded", "billing"];
    let kind = match status {
        401 => "auth",
        402 => "billing",
        403 => "forbidden",
        404 => "not_found",
        // "limit_exceeded" also ends the name of plain rate limits.
        429 if !code.contains("rate_limit_exceeded") && out_of_money.iter().any(|word| code.contains(word)) => "billing",
        429 => "rate",
        408 | 504 => "timeout",
        500..=599 => "server",
        _ => "other",
    };
    fail(kind, format!("{status}: {detail}"))
}

/// Runs `future`, giving up as soon as the request is cancelled. A model can
/// think for minutes without sending anything, so waiting for data isn't enough.
async fn or_cancelled<F: Future>(cancel: &AtomicBool, future: F) -> Option<F::Output> {
    let mut future = Box::pin(future);
    loop {
        if cancel.load(Ordering::SeqCst) {
            return None;
        }
        if let Ok(output) = tokio::time::timeout(Duration::from_millis(150), &mut future).await {
            return Some(output);
        }
    }
}

#[derive(Default, Debug)]
struct Answer {
    content: String,
    reasoning_chars: usize,
    finish: Option<String>,
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    cancelled: bool,
}

/// One decoded stream event: the new text and the new reasoning.
fn read_event(event: &Value, answer: &mut Answer, key: Option<&str>) -> Result<(String, String), String> {
    if !event["error"].is_null() {
        let code = event["error"]["code"].as_u64();
        let status = code.unwrap_or(match event["error"]["type"].as_str() {
            Some("rate_limit_error") => 429,
            _ => 503,
        });
        return Err(api_error(status as u16, &event.to_string(), key));
    }
    let text = |value: &Value| value.as_str().unwrap_or_default().to_string();

    // Claude Messages API.
    match event["type"].as_str() {
        Some("message_start") => {
            answer.input_tokens = event["message"]["usage"]["input_tokens"].as_u64();
            return Ok(Default::default());
        }
        Some("content_block_delta") => {
            return Ok((text(&event["delta"]["text"]), text(&event["delta"]["thinking"])));
        }
        Some("message_delta") => {
            answer.finish = event["delta"]["stop_reason"].as_str().map(str::to_string).or(answer.finish.take());
            answer.output_tokens = event["usage"]["output_tokens"].as_u64().or(answer.output_tokens);
            return Ok(Default::default());
        }
        _ => {}
    }

    // Chat completions.
    let usage = &event["usage"];
    answer.input_tokens = usage["prompt_tokens"].as_u64().or(answer.input_tokens);
    answer.output_tokens = usage["completion_tokens"].as_u64().or(answer.output_tokens);
    let choice = &event["choices"][0];
    if let Some(finish) = choice["finish_reason"].as_str() {
        answer.finish = Some(finish.to_string());
    }
    let delta = &choice["delta"];
    let mut thought = text(&delta["reasoning_content"]);
    if thought.is_empty() {
        thought = text(&delta["reasoning"]);
    }
    Ok((text(&delta["content"]), thought))
}

async fn send_chat(request: &ChatRequest, cancel: &AtomicBool) -> Result<Option<reqwest::Response>, String> {
    let path = if request.provider == Provider::Anthropic { "messages" } else { "chat/completions" };
    let url = format!("{}/{path}", request.base_url);
    let client = http_client()?;
    let key = request.key.as_deref();
    for extras in [true, false] {
        let body = serde_json::to_vec(&chat_body(request, extras)).map_err(|e| fail("other", e))?;
        let builder = with_auth(client.post(&url), request.provider, key)
            .header("Content-Type", "application/json")
            .body(body);
        let Some(response) = or_cancelled(cancel, builder.send()).await else {
            return Ok(None);
        };
        let response = response.map_err(network_error)?;
        let status = response.status();
        if status.is_success() {
            return Ok(Some(response));
        }
        if extras && matches!(status.as_u16(), 400 | 422) {
            continue;
        }
        let text = response.text().await.unwrap_or_default();
        return Err(api_error(status.as_u16(), &text, key));
    }
    unreachable!("the last attempt always returns")
}

/// Sends a request and reads the streamed answer, passing on each new piece.
async fn stream_chat(request: &ChatRequest, cancel: &AtomicBool, mut on_piece: impl FnMut(&str, &str)) -> Result<Answer, String> {
    let mut answer = Answer::default();
    let Some(mut response) = send_chat(request, cancel).await? else {
        answer.cancelled = true;
        return Ok(answer);
    };
    let mut buffer: Vec<u8> = Vec::new();
    let mut ended = false;
    while !ended {
        let Some(chunk) = or_cancelled(cancel, response.chunk()).await else {
            answer.cancelled = true;
            return Ok(answer);
        };
        match chunk.map_err(network_error)? {
            Some(chunk) => buffer.extend_from_slice(&chunk),
            None => {
                // The last line may come without a line break.
                buffer.push(b'\n');
                ended = true;
            }
        }
        while let Some(end) = buffer.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = buffer.drain(..=end).collect();
            let line = String::from_utf8_lossy(&line);
            let Some(data) = line.trim().strip_prefix("data:").map(str::trim) else {
                continue;
            };
            if data == "[DONE]" {
                ended = true;
                break;
            }
            let Ok(event) = serde_json::from_str::<Value>(data) else {
                continue;
            };
            let (text, thought) = read_event(&event, &mut answer, request.key.as_deref())?;
            if !text.is_empty() || !thought.is_empty() {
                answer.content.push_str(&text);
                answer.reasoning_chars += thought.chars().count();
                on_piece(&text, &thought);
            }
        }
    }
    if matches!(answer.finish.as_deref(), Some("refusal" | "content_filter")) {
        return Err(fail("refusal", ""));
    }
    if answer.content.trim().is_empty() {
        let truncated = matches!(answer.finish.as_deref(), Some("length" | "max_tokens"));
        return Err(fail(if truncated { "too_long" } else { "empty" }, ""));
    }
    Ok(answer)
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[derive(Default)]
pub struct AiState {
    cancels: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

/// Forgets the request however it ends.
struct ActiveGuard<'a>(&'a AiState, String);

impl Drop for ActiveGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut cancels) = self.0.cancels.lock() {
            cancels.remove(&self.1);
        }
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn ai_chat(
    app: AppHandle,
    state: State<'_, AiState>,
    request_id: String,
    provider: String,
    base_url: Option<String>,
    model: String,
    messages: Vec<Value>,
    think: bool,
) -> Result<Value, String> {
    let provider = Provider::parse(&provider)?;
    let model = model.trim().to_string();
    if model.is_empty() {
        return Err(fail("no_model", ""));
    }
    let cancel = Arc::new(AtomicBool::new(false));
    state
        .cancels
        .lock()
        .map_err(|e| e.to_string())?
        .insert(request_id.clone(), cancel.clone());
    let _active = ActiveGuard(&state, request_id.clone());

    let request = ChatRequest {
        provider,
        base_url: provider.base_url(base_url.as_deref())?,
        key: key_for(provider).await?,
        model,
        messages,
        think,
        max_tokens: if think { MAX_TOKENS_THINKING } else { MAX_TOKENS },
    };
    let answer = stream_chat(&request, &cancel, |content, reasoning| {
        let _ = app.emit("ai://chunk", json!({ "requestId": request_id, "content": content, "reasoning": reasoning }));
    })
    .await?;
    Ok(json!({
        "content": answer.content,
        "reasoningChars": answer.reasoning_chars,
        "truncated": matches!(answer.finish.as_deref(), Some("length" | "max_tokens")),
        "inputTokens": answer.input_tokens,
        "outputTokens": answer.output_tokens,
        "cancelled": answer.cancelled,
    }))
}

#[tauri::command]
pub fn ai_cancel(state: State<'_, AiState>, request_id: String) {
    if let Ok(cancels) = state.cancels.lock() {
        if let Some(cancel) = cancels.get(&request_id) {
            cancel.store(true, Ordering::SeqCst);
        }
    }
}

/// Picks the models that can chat from a provider's list.
fn chat_models(provider: Provider, list: &Value) -> Vec<Value> {
    let not_chat = ["embedding", "whisper", "tts", "audio", "realtime", "image", "transcribe", "moderation", "sora", "dall-e", "babbage", "davinci", "instruct"];
    let price = |value: &Value| value.as_str().and_then(|p| p.parse::<f64>().ok()).filter(|p| *p >= 0.0).map(|p| p * 1e6);
    let mut models: Vec<Value> = list["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|model| {
            let id = model["id"].as_str()?;
            let chat = match provider {
                Provider::OpenAi => !not_chat.iter().any(|word| id.contains(word)),
                // ":batch" models don't answer right away.
                Provider::OpenRouter => {
                    !id.ends_with(":batch")
                        && model["architecture"]["output_modalities"]
                            .as_array()
                            .map_or(true, |kinds| kinds.len() == 1 && kinds[0] == "text")
                }
                _ => true,
            };
            chat.then(|| {
                json!({
                    "id": id,
                    "name": model["name"].as_str().or(model["display_name"].as_str()),
                    "inputPrice": price(&model["pricing"]["prompt"]),
                    "outputPrice": price(&model["pricing"]["completion"]),
                })
            })
        })
        .collect();
    models.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    models
}

#[tauri::command]
pub async fn ai_list_models(provider: String, base_url: Option<String>) -> Result<Vec<Value>, String> {
    let provider = Provider::parse(&provider)?;
    let base_url = provider.base_url(base_url.as_deref())?;
    let key = key_for(provider).await?;
    let query = if provider == Provider::Anthropic { "?limit=1000" } else { "" };
    let response = with_auth(http_client()?.get(format!("{base_url}/models{query}")), provider, key.as_deref())
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(network_error)?;
    let status = response.status();
    let text = response.text().await.map_err(network_error)?;
    if !status.is_success() {
        return Err(api_error(status.as_u16(), &text, key.as_deref()));
    }
    let list: Value = serde_json::from_str(&text).map_err(|_| fail("bad_url", ""))?;
    Ok(chat_models(provider, &list))
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn ai_history_load(app: AppHandle) -> Result<Value, String> {
    let path = ai_dir(&app)?.join("history.json");
    match fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str(&text).map_err(|e| e.to_string()),
        Err(_) => Ok(json!({ "version": 1, "threads": [] })),
    }
}

#[tauri::command]
pub fn ai_history_save(app: AppHandle, data: Value) -> Result<(), String> {
    let dir = ai_dir(&app)?;
    let tmp = dir.join("history.json.tmp");
    let text = serde_json::to_string(&data).map_err(|e| e.to_string())?;
    fs::write(&tmp, text).map_err(|e| e.to_string())?;
    fs::rename(&tmp, dir.join("history.json")).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn request(provider: Provider, base_url: &str, think: bool) -> ChatRequest {
        ChatRequest {
            provider,
            base_url: base_url.into(),
            key: Some("sk-secret".into()),
            model: "some-model".into(),
            messages: vec![json!({ "role": "system", "content": "S" }), json!({ "role": "user", "content": "U" })],
            think,
            max_tokens: 100,
        }
    }

    /// Answers one connection per reply and returns the requests it received.
    fn serve(replies: Vec<(u16, &'static str)>) -> (String, std::thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            let mut seen = Vec::new();
            for (status, body) in replies {
                let (mut stream, _) = listener.accept().unwrap();
                let mut data = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    let n = stream.read(&mut chunk).unwrap();
                    data.extend_from_slice(&chunk[..n]);
                    let text = String::from_utf8_lossy(&data).to_string();
                    let Some((head, rest)) = text.split_once("\r\n\r\n") else { continue };
                    let length = head
                        .lines()
                        .find_map(|l| l.to_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap()))
                        .unwrap_or(0);
                    if n == 0 || rest.len() >= length {
                        break;
                    }
                }
                seen.push(String::from_utf8_lossy(&data).to_string());
                write!(stream, "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
            seen
        });
        (url, handle)
    }

    fn run(request: &ChatRequest) -> Result<(Answer, String), String> {
        let mut pieces = String::new();
        let answer = tauri::async_runtime::block_on(stream_chat(request, &AtomicBool::new(false), |text, _| pieces.push_str(text)))?;
        Ok((answer, pieces))
    }

    #[test]
    fn reads_a_chat_completions_stream() {
        let (url, server) = serve(vec![(
            200,
            ": keep-alive\n\ndata: {\"choices\":[{\"delta\":{\"reasoning_content\":\"хм\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"При\"}}],\"usage\":null}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"вет\"},\"finish_reason\":\"stop\"}]}\n\ndata: {\"choices\":[],\"usage\":{\"prompt_tokens\":7,\"completion_tokens\":3}}\n\ndata: [DONE]\n\n",
        )]);
        let (answer, pieces) = run(&request(Provider::DeepSeek, &url, true)).unwrap();
        assert_eq!((answer.content.as_str(), pieces.as_str()), ("Привет", "Привет"));
        assert_eq!((answer.reasoning_chars, answer.input_tokens, answer.output_tokens), (2, Some(7), Some(3)));
        let sent = server.join().unwrap().remove(0);
        assert!(sent.starts_with("POST /chat/completions "));
        assert!(sent.to_lowercase().contains("authorization: bearer sk-secret"));
    }

    #[test]
    fn reads_a_claude_stream() {
        let (url, server) = serve(vec![(
            200,
            "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":11}}}\n\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"Да\"}}\n\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":5}}\n\ndata: {\"type\":\"message_stop\"}",
        )]);
        let (answer, _) = run(&request(Provider::Anthropic, &url, false)).unwrap();
        assert_eq!((answer.content.as_str(), answer.input_tokens, answer.output_tokens), ("Да", Some(11), Some(5)));
        let sent = server.join().unwrap().remove(0);
        assert!(sent.starts_with("POST /messages "));
        assert!(sent.to_lowercase().contains("anthropic-version: 2026-10-21"));
    }

    #[test]
    fn repeats_without_tuning_fields_when_they_are_refused() {
        let (url, server) = serve(vec![
            (400, "{\"error\":{\"message\":\"Unknown parameter\"}}"),
            (200, "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\n"),
        ]);
        assert_eq!(run(&request(Provider::OpenAi, &url, true)).unwrap().0.content, "ok");
        let sent = server.join().unwrap();
        assert!(sent[0].contains("reasoning_effort") && !sent[1].contains("reasoning_effort"));
    }

    #[test]
    fn reports_errors_in_the_middle_of_a_stream_and_empty_answers() {
        let (url, _server) = serve(vec![(200, "data: {\"error\":{\"code\":402,\"message\":\"No credits\"},\"choices\":[]}\n\n")]);
        assert_eq!(run(&request(Provider::OpenRouter, &url, false)).unwrap_err(), "billing|402: No credits");
        let (url, _server) = serve(vec![(200, "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"length\"}]}\n\n")]);
        assert_eq!(run(&request(Provider::OpenRouter, &url, false)).unwrap_err(), "too_long|");
    }

    #[test]
    fn cancelling_does_not_wait_for_a_silent_server() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let cancel = Arc::new(AtomicBool::new(false));
        let later = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            later.store(true, Ordering::SeqCst);
        });
        let started = std::time::Instant::now();
        let answer = tauri::async_runtime::block_on(stream_chat(&request(Provider::Custom, &url, false), &cancel, |_, _| {})).unwrap();
        assert!(answer.cancelled && started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn sorts_errors_and_hides_the_key() {
        let echoed = "{\"error\":{\"message\":\"Your api key: sk-secret is invalid\"}}";
        assert_eq!(api_error(401, echoed, Some("sk-secret")), "auth|401: Your api key: … is invalid");
        let kind = |status, body: &str| api_error(status, body, None).split('|').next().unwrap().to_string();
        assert_eq!(kind(429, "{\"error\":{\"code\":\"credit_balance_exhausted\"}}"), "billing");
        assert_eq!(kind(429, "{\"error\":{\"type\":\"insufficient_quota\"}}"), "billing");
        assert_eq!(kind(429, "{\"error\":{\"code\":\"rate_limit_exceeded\"}}"), "rate");
        assert_eq!(kind(404, "{\"error\":\"model not found\"}"), "not_found");
        assert_eq!(kind(529, "busy"), "server");
    }

    #[test]
    fn builds_each_providers_body() {
        let body = chat_body(&request(Provider::Anthropic, "", true), true);
        assert_eq!(body["system"], "S");
        assert_eq!(body["messages"], json!([{ "role": "user", "content": "U" }]));
        assert_eq!(body["output_config"]["effort"], "high");
        let mut old = request(Provider::Anthropic, "", false);
        old.model = "claude-haiku-4-5".into();
        assert!(chat_body(&old, true)["output_config"].is_null());

        assert_eq!(chat_body(&request(Provider::OpenAi, "", false), true)["max_completion_tokens"], 100);
        assert_eq!(chat_body(&request(Provider::OpenRouter, "", false), true)["reasoning"]["effort"], "low");
        assert_eq!(chat_body(&request(Provider::DeepSeek, "", false), true)["thinking"]["type"], "disabled");
        assert!(chat_body(&request(Provider::Custom, "", false), true)["reasoning_effort"].is_null());
    }

    #[test]
    fn plain_http_is_only_for_local_servers() {
        assert_eq!(custom_base_url(" http://localhost:11434/v1/ ").unwrap(), "http://localhost:11434/v1");
        assert_eq!(custom_base_url("http://192.168.1.5:1234/v1/chat/completions").unwrap(), "http://192.168.1.5:1234/v1");
        assert!(custom_base_url("https://example.com/v1").is_ok());
        assert!(custom_base_url("http://example.com/v1").unwrap_err().starts_with("insecure_url|"));
        assert!(custom_base_url("http://8.8.8.8/v1").unwrap_err().starts_with("insecure_url|"));
        assert!(custom_base_url("ftp://localhost").unwrap_err().starts_with("bad_url|"));
        assert!(custom_base_url("").unwrap_err().starts_with("no_url|"));
    }

    #[test]
    fn keeps_only_chat_models() {
        let list = json!({ "data": [
            { "id": "b/chat", "name": "B", "pricing": { "prompt": "0.0000001", "completion": "0.0000005" }, "architecture": { "output_modalities": ["text"] } },
            { "id": "b/chat:batch", "architecture": { "output_modalities": ["text"] } },
            { "id": "a/draw", "architecture": { "output_modalities": ["image", "text"] } },
        ] });
        let models = chat_models(Provider::OpenRouter, &list);
        assert_eq!(models.len(), 1);
        assert!((models[0]["outputPrice"].as_f64().unwrap() - 0.5).abs() < 1e-9);
        let openai = json!({ "data": [{ "id": "gpt-6-luna" }, { "id": "text-embedding-3-small" }, { "id": "gpt-audio" }] });
        assert_eq!(chat_models(Provider::OpenAi, &openai).len(), 1);
    }

    #[test]
    fn local_cleanup_touches_only_our_files() {
        let root = std::env::temp_dir().join(format!("setsuna-ai-{}", std::process::id()));
        let picked = root.join("picked");
        fs::create_dir_all(root.join("runtime/b1")).unwrap();
        fs::create_dir_all(&picked).unwrap();
        fs::write(root.join("runtime/b1/llama-server.exe"), "1234").unwrap();
        fs::write(root.join("history.json"), "{}").unwrap();
        fs::write(picked.join("gemma-4-E4B-it-Q4_K_M.gguf"), "12").unwrap();
        fs::write(picked.join("someone-elses.gguf"), "123456").unwrap();
        fs::write(root.join("config.json"), json!({ "modelsDir": picked }).to_string()).unwrap();
        let found = local_leftovers(&root);
        assert_eq!(found, vec![picked.join("gemma-4-E4B-it-Q4_K_M.gguf"), root.join("runtime")]);
        assert_eq!(found.iter().map(|p| size_of(p)).sum::<u64>(), 6);
        fs::remove_dir_all(root).unwrap();
    }
}
