// Cloud providers that speak the OpenAI chat completions API: OpenAI, Google AI
// (Gemini's OpenAI-compatible endpoint, as ClaudeService.swift uses it),
// OpenRouter, GitHub Models, NVIDIA NIM and Groq. One table describes them; one
// client talks to all of them.
//
// Same contract as claude.rs: the key never leaves the credential store and
// file bytes never cross the IPC boundary. Providers marked `tools` get the
// island chat's tools (tools.rs): the model asks, the machine acts, and the
// loop feeds the results back. Gemini's tool calls carry a thought signature
// that must ride back untouched, so the model's own messages are echoed
// verbatim.

use std::time::Duration;

use reqwest::Url;
use serde_json::{json, Value};

use crate::chat::{self, Chat, ChatContext, ChatReply, ModelInfo};
use crate::i18n::{t, tf};
use crate::{net, secrets};

pub struct Provider {
    pub id: &'static str,
    pub name: &'static str,
    pub base_url: &'static str,
    /// Credential store entry of its API key.
    pub key: &'static str,
    /// Relative to `base_url`.
    pub models_path: &'static str,
    pub default_model: &'static str,
    /// Model ids containing any of these are not chat models.
    pub not_chat: &'static [&'static str],
    /// OpenAI's reasoning models refuse `max_tokens` and want
    /// `max_completion_tokens`; the compatible APIs take the older name.
    pub max_tokens_field: &'static str,
    /// Whether the island chat's tools are sent to it.
    pub tools: bool,
}

pub const PROVIDERS: &[Provider] = &[
    Provider {
        id: "openai",
        name: "OpenAI",
        base_url: "https://api.openai.com/v1",
        key: "openai-api-key",
        models_path: "models",
        default_model: "gpt-4o",
        not_chat: &[
            "embed", "tts", "whisper", "dall-e", "audio", "realtime", "moderat", "codex",
            "computer-use", "transcribe", "image", "sora", "babbage", "davinci", "instruct",
        ],
        max_tokens_field: "max_completion_tokens",
        tools: true,
    },
    Provider {
        id: "google",
        name: "Google AI",
        base_url: "https://generativelanguage.googleapis.com/v1beta/openai",
        key: "google-api-key",
        models_path: "models",
        default_model: "gemini-3.8-flash",
        not_chat: &["embed", "imagen", "veo", "aqa", "tts", "audio", "live"],
        max_tokens_field: "max_tokens",
        tools: true,
    },
    Provider {
        id: "openrouter",
        name: "OpenRouter",
        base_url: "https://openrouter.ai/api/v1",
        key: "openrouter-api-key",
        models_path: "models",
        default_model: "openrouter/auto",
        not_chat: &[],
        max_tokens_field: "max_tokens",
        tools: true,
    },
    Provider {
        id: "github",
        name: "GitHub Models",
        base_url: "https://models.github.ai/inference",
        key: "github-models-token",
        models_path: "models",
        default_model: "openai/gpt-4o-mini",
        not_chat: &["embed", "rerank"],
        max_tokens_field: "max_tokens",
        tools: false,
    },
    Provider {
        id: "nvidia",
        name: "NVIDIA NIM",
        base_url: "https://integrate.api.nvidia.com/v1",
        key: "nvidia-api-key",
        models_path: "models",
        default_model: "nvidia/nemotron-3-ultra-550b-a55b",
        not_chat: &["embed", "rerank", "parse", "safety", "guard", "tts", "asr"],
        max_tokens_field: "max_tokens",
        tools: true,
    },
    Provider {
        id: "groq",
        name: "Groq",
        base_url: "https://api.groq.com/openai/v1",
        key: "groq-api-key",
        models_path: "models",
        default_model: "llama-3.3-70b-versatile",
        not_chat: &["whisper", "tts", "embed", "guard"],
        max_tokens_field: "max_tokens",
        tools: true,
    },
];

pub fn provider(id: &str) -> Option<&'static Provider> {
    PROVIDERS.iter().find(|p| p.id == id)
}

const MAX_TOKENS: u32 = 4096;
/// Text and code files are inlined; anything larger is skipped.
const MAX_INLINE_TEXT: u64 = 200_000;
/// Images are sent inline as data URLs; past this size they are skipped.
const MAX_IMAGE: u64 = 5_000_000;

fn url(p: &Provider, tail: &str) -> Result<Url, String> {
    let base = Url::parse(p.base_url).map_err(|e| e.to_string())?;
    Url::parse(&net::join(&base, tail)).map_err(|e| e.to_string())
}

/// The user's message for one turn: plain text, or text and an image part
/// when the first turn carries a dropped picture.
fn user_message(first: bool, context: Option<&ChatContext>, query: &str) -> Value {
    let mut prefix = String::new();
    let mut image = None;
    match context {
        Some(ChatContext::Screen { name, path }) => match file_part(path) {
            Some(FilePart::Image(part)) => {
                image = Some(part);
                prefix = format!("Screen: {name}\n\n");
            }
            Some(FilePart::Text(body)) => prefix = format!("Screen: {name}\n{body}\n\n"),
            None => prefix = format!("Screen: {name}\n\n"),
        },
        Some(ChatContext::File { name, path }) if first => match file_part(path) {
            Some(FilePart::Image(part)) => {
                image = Some(part);
                prefix = format!("File: {name}\n\n");
            }
            Some(FilePart::Text(body)) => prefix = format!("File: {name}\nFile contents:\n{body}\n\n"),
            None => prefix = format!("File: {name}\n\n"),
        },
        Some(ChatContext::Window { app_name, title, url }) if first => {
            prefix = format!("{}\n\n", chat::window_line(app_name, title, url.as_deref()));
        }
        _ => {}
    }
    let text = format!("{prefix}{query}");
    match image {
        None => json!({ "role": "user", "content": text }),
        Some(part) => json!({ "role": "user", "content": [part, { "type": "text", "text": text }] }),
    }
}

fn request_body(p: &Provider, model: &str, system: &str, history: &[Value], user: &Value) -> Value {
    let mut messages = vec![json!({ "role": "system", "content": system })];
    messages.extend(history.iter().cloned());
    messages.push(user.clone());
    let mut body = json!({ "model": model, "messages": messages });
    body[p.max_tokens_field] = json!(MAX_TOKENS);
    body
}

/// The answer's text, or the error the provider put in a 200 reply
/// (OpenRouter does when the upstream model fails).
fn reply_text(p: &Provider, response: &Value) -> Result<String, String> {
    let text = response
        .pointer("/choices/0/message/content")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if !text.is_empty() {
        return Ok(text);
    }
    if let Some(msg) = response.pointer("/error/message").and_then(Value::as_str) {
        return Err(format!("{}: {msg}", p.name));
    }
    Err(t("No response text."))
}

/// OpenRouter answers 402 with "…can only afford N…" when the balance cannot
/// cover the requested max tokens. Parse N so the caller can retry smaller
/// instead of failing every turn on the same fixed ceiling.
fn affordable_tokens(detail: &str) -> Option<u32> {
    let marker = "can only afford ";
    let start = detail.find(marker)? + marker.len();
    let digits: String = detail[start..]
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    digits.parse::<u32>().ok().filter(|&n| n >= 256)
}

fn status_error(p: &Provider, status: u16, detail: &str) -> String {
    match status {
        401 | 403 => tf(
            "{name} rejected the API key ({status}). Check it in Settings.",
            &[("name", p.name), ("status", &status.to_string())],
        ),
        402 => tf(
            "{name}: not enough credits (402). {detail} Tip: top up the provider balance, or pick a free model (\":free\") in the model picker.",
            &[("name", p.name), ("detail", detail)],
        ),
        404 => tf(
            "{name}: model not found (404). Pick another one above the chat box. {detail}",
            &[("name", p.name), ("detail", detail)],
        ),
        429 => tf("{name} rate limit reached (429): {detail}", &[("name", p.name), ("detail", detail)]),
        _ => format!("{} {status}: {detail}", p.name),
    }
}

/// One chat turn with a cloud provider. With `app` and a provider that takes
/// tools, the model can act through tools.rs until it answers.
pub async fn send(
    app: Option<&tauri::AppHandle>,
    chat: &Chat,
    p: &'static Provider,
    model: &str,
    query: String,
    context: Option<ChatContext>,
) -> Result<ChatReply, String> {
    let key = secrets::get(p.key).ok_or_else(|| tf("{name} API key missing. Add it in Settings.", &[("name", p.name)]))?;
    if model.is_empty() {
        return Err(tf("Pick a {name} model above the chat box.", &[("name", p.name)]));
    }
    let turn = chat.begin(p.id);
    let user = user_message(turn.first, context.as_ref(), &query);
    let plain = chat::plain_question(turn.first, context.as_ref(), &query);
    if p.tools && app.is_some() {
        return act(app, chat, p, model, &key, turn, user, plain).await;
    }
    let mut body = request_body(p, model, &chat::system_prompt(false), &turn.history, &user);

    let endpoint = url(p, "chat/completions")?;
    let mut lowered = false;
    let response = loop {
        let response = net::client(&endpoint, Duration::from_secs(90))?
            .post(endpoint.clone())
            .bearer_auth(&key)
            .json(&body)
            .send()
            .await
            .map_err(|e| tf("Network error: {error}", &[("error", &e.to_string())]))?;
        let status = response.status();
        if status.is_success() {
            break response;
        }
        let err_body = net::read_capped(response, net::MAX_ERROR_BODY).await.unwrap_or_default();
        let detail = net::error_detail(&err_body);
        // 402 with an affordable amount: retry once with that ceiling.
        if status.as_u16() == 402 && !lowered {
            if let Some(n) = affordable_tokens(&detail) {
                crate::log::line(format!("chat: {} 402 — retrying with max_tokens={n}", p.id));
                body[p.max_tokens_field] = json!(n);
                lowered = true;
                continue;
            }
        }
        return Err(status_error(p, status.as_u16(), &detail));
    };
    let bytes = net::read_capped(response, net::MAX_BODY).await?;
    let json: Value = serde_json::from_slice(&bytes).map_err(|e| tf("Bad API response: {error}", &[("error", &e.to_string())]))?;
    let text = reply_text(p, &json)?;

    chat.commit(&turn, user, json!({ "role": "assistant", "content": text }), &plain, &text);
    Ok(ChatReply { text })
}

/// The turn with the tools in the loop: ask, run what the model asked for,
/// give it back, until it answers in words. The model's own turns are echoed
/// verbatim — Gemini's tool calls carry a thought signature that the next
/// request must bring back untouched. A provider that refuses `tools`
/// (a model without function calling) is retried without them, plainly.
///
/// The last round runs without tools: if the model still asks for one, it is
/// not executed — the loop never ends on a dangling call whose result no one
/// would read.
const MAX_ROUNDS: usize = 7;

async fn act(
    app: Option<&tauri::AppHandle>,
    chat: &Chat,
    p: &'static Provider,
    model: &str,
    key: &str,
    turn: chat::Turn,
    user: Value,
    plain: String,
) -> Result<ChatReply, String> {
    let system = format!(
        "{} You can act on this computer with your tools: open_app opens an app by name, music \
controls Spotify, pills manages the island's pills, service_info reads the user's live data (never \
invent it), prepare_email opens their mail app with a draft you write (never sent by you), \
web_search looks up anything current — use it instead of guessing news, weather, scores or prices.",
        chat::system_prompt(true)
    );
    let mut messages: Vec<Value> = turn.history.clone();
    messages.push(user.clone());
    let mut tail: Vec<Value> = vec![user];
    let mut answer = String::new();
    let mut tools_on = true;
    let endpoint = url(p, "chat/completions")?;

    let mut round = 0;
    let mut token_cap: u32 = MAX_TOKENS;
    let mut last: Option<Value> = None;
    loop {
        round += 1;
        if round > MAX_ROUNDS + 1 {
            break;
        }
        let mut body = json!({ "model": model, "messages": wire(&system, &messages) });
        body[p.max_tokens_field] = json!(token_cap);
        if tools_on {
            body["tools"] = json!(crate::tools::schemas());
        }
        let response = net::client(&endpoint, Duration::from_secs(90))?
            .post(endpoint.clone())
            .bearer_auth(key)
            .json(&body)
            .send()
            .await
            .map_err(|e| tf("Network error: {error}", &[("error", &e.to_string())]))?;
        let status = response.status();
        if !status.is_success() {
            let body = net::read_capped(response, net::MAX_ERROR_BODY).await.unwrap_or_default();
            let detail = net::error_detail(&body);
            // A model without function calling says so; answer plainly instead.
            if tools_on && round < MAX_ROUNDS && status.as_u16() == 400 && detail.to_lowercase().contains("tool") {
                crate::log::line(format!("chat: {} refused tools; retrying without them", p.id));
                tools_on = false;
                continue;
            }
            // 402 with an affordable amount: lower the ceiling for this and
            // the following rounds, then ask again instead of failing.
            if status.as_u16() == 402 {
                if let Some(n) = affordable_tokens(&detail) {
                    if n < token_cap {
                        crate::log::line(format!("chat: {} 402 — lowering max_tokens to {n}", p.id));
                        token_cap = n;
                        continue;
                    }
                }
            }
            return Err(status_error(p, status.as_u16(), &detail));
        }
        let bytes = net::read_capped(response, net::MAX_BODY).await?;
        let json: Value = serde_json::from_slice(&bytes).map_err(|e| tf("Bad API response: {error}", &[("error", &e.to_string())]))?;
        let message = json.pointer("/choices/0/message").cloned().unwrap_or_default();
        last = Some(json);
        let text = message.get("content").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let calls = message.get("tool_calls").and_then(Value::as_array).cloned().unwrap_or_default();
        if !text.is_empty() {
            answer = text;
        }
        if calls.is_empty() {
            break;
        }
        if !tools_on || round >= MAX_ROUNDS {
            // Asked for a tool we no longer offer: it is not run, and the model
            // answers plainly next time (or this text stands).
            tools_on = false;
            continue;
        }
        // The model's turn rides back verbatim (thought signature included),
        // then each tool's answer, then the next round.
        let step = json!({
            "role": "assistant",
            "content": message.get("content").cloned().unwrap_or(json!("")),
            "tool_calls": calls
        });
        messages.push(step.clone());
        tail.push(step);
        for call in &calls {
            let name = call.pointer("/function/name").and_then(Value::as_str).unwrap_or("").to_string();
            let input: Value = call
                .pointer("/function/arguments")
                .and_then(Value::as_str)
                .and_then(|a| serde_json::from_str(a).ok())
                .unwrap_or_else(|| json!({}));
            let (result, changed) = crate::tools::run(app, &name, &input).await;
            // Never write what a tool read (messages, files, contacts) to the log.
            crate::log::line(format!(
                "chat: tool {name} ({} chars, changed={changed})",
                result.chars().count()
            ));
            let tool = json!({ "role": "tool", "tool_call_id": call["id"], "content": result });
            messages.push(tool.clone());
            tail.push(tool);
        }
    }
    let answer = if answer.is_empty() {
        match last.as_ref().map(|j| reply_text(p, j)).transpose()? {
            Some(text) => text,
            None => t("No response text.").to_string(),
        }
    } else {
        answer
    };
    tail.push(json!({ "role": "assistant", "content": answer }));
    chat.commit_rich(&turn, tail, &plain, &answer);
    Ok(ChatReply { text: answer })
}

/// System first, then the exchange as it stands.
fn wire(system: &str, messages: &[Value]) -> Vec<Value> {
    let mut all = vec![json!({ "role": "system", "content": system })];
    all.extend(messages.iter().cloned());
    all
}

/// The provider's chat models. Only ever asked with the user's key, once they
/// picked this provider in the chat.
pub async fn models(p: &Provider, key: &str) -> Result<Vec<ModelInfo>, String> {
    let endpoint = url(p, p.models_path)?;
    let response = net::client(&endpoint, Duration::from_secs(15))?
        .get(endpoint)
        .bearer_auth(key)
        .send()
        .await
        .map_err(|e| tf("Network error: {error}", &[("error", &e.to_string())]))?;
    let status = response.status();
    if !status.is_success() {
        let body = net::read_capped(response, net::MAX_ERROR_BODY).await.unwrap_or_default();
        return Err(status_error(p, status.as_u16(), &net::error_detail(&body)));
    }
    let bytes = net::read_capped(response, net::MAX_BODY).await?;
    let json: Value = serde_json::from_slice(&bytes).map_err(|_| t("Unexpected API response."))?;
    Ok(parse_models(p, &json))
}

fn parse_models(p: &Provider, json: &Value) -> Vec<ModelInfo> {
    let items = json.get("data").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut models: Vec<(ModelInfo, i64, bool)> = items
        .iter()
        .filter(|m| {
            // OpenRouter lists image and audio generators too.
            m.pointer("/architecture/output_modalities")
                .and_then(Value::as_array)
                .is_none_or(|mods| mods.iter().any(|x| x.as_str() == Some("text")))
        })
        .filter_map(|m| {
            let raw = m.get("id")?.as_str()?;
            // Gemini sometimes answers "models/gemini-…".
            let id = raw.strip_prefix("models/").unwrap_or(raw).to_string();
            let lower = id.to_lowercase();
            if id.is_empty() || p.not_chat.iter().any(|x| lower.contains(x)) {
                return None;
            }
            let created = m.get("created").and_then(Value::as_i64).unwrap_or(0);
            let free = p.id == "openrouter" && is_free(m, &id);
            let name = m.get("name").and_then(Value::as_str).unwrap_or(&id);
            let label = if free && !name.to_lowercase().contains("(free)") { format!("{name} (free)") } else { name.to_string() };
            Some((ModelInfo { id, label }, created, free))
        })
        .collect();
    match p.id {
        // Newest first, as on the Mac.
        "openai" => models.sort_by_key(|m| std::cmp::Reverse(m.1)),
        // Free models first, then by name.
        "openrouter" => models.sort_by(|a, b| {
            b.2.cmp(&a.2).then_with(|| a.0.label.to_lowercase().cmp(&b.0.label.to_lowercase()))
        }),
        _ => {}
    }
    models.into_iter().map(|(m, _, _)| m).collect()
}

fn is_free(m: &Value, id: &str) -> bool {
    let zero = |ptr: &str| {
        m.pointer(ptr)
            .and_then(Value::as_str)
            .is_some_and(|v| v.parse::<f64>().ok() == Some(0.0))
    };
    id.ends_with(":free") || (zero("/pricing/prompt") && zero("/pricing/completion"))
}

enum FilePart {
    Image(Value),
    Text(String),
}

/// Images → image_url data URL, text/code → inline text. PDFs and other binary
/// files go by name only (there is no portable document part).
fn file_part(path: &str) -> Option<FilePart> {
    let ext = std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    let len = std::fs::metadata(path).ok()?.len();
    let image = match ext.as_str() {
        "jpg" | "jpeg" => Some("image/jpeg"),
        "png" => Some("image/png"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    };
    if let Some(media) = image {
        if len > MAX_IMAGE {
            return None;
        }
        let bytes = std::fs::read(path).ok()?;
        let url = format!("data:{media};base64,{}", crate::claude::base64_for(&bytes));
        return Some(FilePart::Image(json!({ "type": "image_url", "image_url": { "url": url } })));
    }
    if ext == "pdf" {
        // These providers have no file upload: the text is extracted here, and
        // when that fails the caller falls back to the file's name.
        return crate::tools::pdf_text(std::path::Path::new(path))
            .map(|text| FilePart::Text(text.chars().take(MAX_INLINE_TEXT as usize).collect()));
    }
    if len > MAX_INLINE_TEXT {
        return None;
    }
    std::fs::read_to_string(path).ok().map(FilePart::Text)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(id: &str) -> &'static Provider {
        provider(id).unwrap()
    }

    #[test]
    fn the_table_points_at_each_providers_own_api_and_key() {
        assert_eq!(url(p("openai"), "chat/completions").unwrap().as_str(), "https://api.openai.com/v1/chat/completions");
        assert_eq!(
            url(p("google"), "chat/completions").unwrap().as_str(),
            "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
        );
        assert_eq!(url(p("openrouter"), "models").unwrap().as_str(), "https://openrouter.ai/api/v1/models");
        assert_eq!(
            url(p("nvidia"), "chat/completions").unwrap().as_str(),
            "https://integrate.api.nvidia.com/v1/chat/completions"
        );
        assert_eq!(url(p("groq"), "models").unwrap().as_str(), "https://api.groq.com/openai/v1/models");
        for prov in PROVIDERS {
            assert!(crate::secrets::KNOWN_KEYS.contains(&prov.key), "{}", prov.key);
            assert!(prov.base_url.starts_with("https://"));
        }
        assert!(provider("anthropic").is_none());
        assert!(provider("ollama").is_none());
    }

    #[test]
    fn the_request_is_system_then_history_then_the_new_turn() {
        let history = vec![json!({"role":"user","content":"a"}), json!({"role":"assistant","content":"b"})];
        let user = user_message(false, None, "c");
        assert_eq!(user, json!({"role":"user","content":"c"}));
        let body = request_body(p("google"), "gemini-x", "sys", &history, &user);
        assert_eq!(body["model"], "gemini-x");
        assert_eq!(body["max_tokens"], MAX_TOKENS);
        let msgs = body["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 4);
        assert_eq!(msgs[0], json!({"role":"system","content":"sys"}));
        assert_eq!(msgs[3], user);
        assert!(body.get("tools").is_none(), "chat only: no tools");
        // OpenAI's reasoning models refuse the old field name.
        let body = request_body(p("openai"), "gpt-5", "sys", &[], &user);
        assert_eq!(body["max_completion_tokens"], MAX_TOKENS);
        assert!(body.get("max_tokens").is_none());
    }

    #[test]
    fn context_rides_with_the_first_turn_as_text_or_an_image() {
        let dir = std::env::temp_dir().join(format!("coucou-oai-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let txt = dir.join("notes.txt");
        std::fs::write(&txt, "hello").unwrap();
        let ctx = ChatContext::File { name: "notes.txt".into(), path: txt.to_string_lossy().into() };
        assert_eq!(
            user_message(true, Some(&ctx), "sum up")["content"],
            "File: notes.txt\nFile contents:\nhello\n\nsum up"
        );
        assert_eq!(user_message(false, Some(&ctx), "more")["content"], "more");

        let png = dir.join("pic.png");
        std::fs::write(&png, [0x89, b'P', b'N', b'G']).unwrap();
        let ctx = ChatContext::File { name: "pic.png".into(), path: png.to_string_lossy().into() };
        let msg = user_message(true, Some(&ctx), "what is it?");
        let parts = msg["content"].as_array().unwrap();
        assert_eq!(parts[0]["type"], "image_url");
        assert!(parts[0]["image_url"]["url"].as_str().unwrap().starts_with("data:image/png;base64,"));
        assert_eq!(parts[1], json!({"type":"text","text":"File: pic.png\n\nwhat is it?"}));

        let ctx = ChatContext::Screen { name: "shot.png".into(), path: png.to_string_lossy().into() };
        let msg = user_message(false, Some(&ctx), "what is on it?");
        let parts = msg["content"].as_array().unwrap();
        assert_eq!(parts[0]["type"], "image_url");
        assert_eq!(parts[1], json!({"type":"text","text":"Screen: shot.png\n\nwhat is on it?"}));

        let pdf = dir.join("doc.pdf");
        std::fs::write(&pdf, "%PDF").unwrap();
        let ctx = ChatContext::File { name: "doc.pdf".into(), path: pdf.to_string_lossy().into() };
        assert_eq!(user_message(true, Some(&ctx), "q")["content"], "File: doc.pdf\n\nq");
        let _ = std::fs::remove_dir_all(dir);

        let ctx = ChatContext::Window { app_name: "Code".into(), title: "x".into(), url: None };
        assert_eq!(user_message(true, Some(&ctx), "q")["content"], "Context — App: Code, Window: x\n\nq");
    }

    #[test]
    fn the_reply_text_or_the_error_inside_a_200_is_read() {
        let ok = json!({"choices":[{"message":{"role":"assistant","content":"  Hi!  "}}]});
        assert_eq!(reply_text(p("openai"), &ok).unwrap(), "Hi!");
        let failed = json!({"error":{"message":"upstream down"}});
        assert_eq!(reply_text(p("openrouter"), &failed).unwrap_err(), "OpenRouter: upstream down");
        assert_eq!(reply_text(p("google"), &json!({"choices":[]})).unwrap_err(), "No response text.");
    }

    #[test]
    fn status_errors_say_what_to_do() {
        assert!(status_error(p("openai"), 401, "x").contains("rejected the API key"));
        assert!(status_error(p("openrouter"), 402, "x").contains("credits"));
        assert_eq!(status_error(p("google"), 500, "boom"), "Google AI 500: boom");
    }

    #[test]
    fn openrouter_402_reports_what_the_balance_can_afford() {
        let detail = "This request requires more credits, or fewer max_tokens. \
                      You requested up to 4096 tokens, but can only afford 1198. \
                      To increase, visit https://openrouter.ai/settings/credits";
        assert_eq!(affordable_tokens(detail), Some(1198));
        assert_eq!(affordable_tokens("nope"), None);
        // Below the floor a retry would be pointless noise.
        assert_eq!(affordable_tokens("can only afford 100 tokens"), None);
    }

    #[test]
    fn model_lists_keep_chat_models_only() {
        let openai = json!({"data":[
            {"id":"gpt-4o","created":100},
            {"id":"text-embedding-3-small","created":300},
            {"id":"gpt-5-mini","created":200},
            {"id":"whisper-1","created":400},
            {"id":"dall-e-3","created":500}
        ]});
        let ids: Vec<_> = parse_models(p("openai"), &openai).into_iter().map(|m| m.id).collect();
        assert_eq!(ids, vec!["gpt-5-mini", "gpt-4o"]);

        let google = json!({"data":[
            {"id":"models/gemini-2.0-flash"},
            {"id":"models/text-embedding-004"},
            {"id":"gemini-2.5-pro"},
            {"id":"models/imagen-3.0"}
        ]});
        let ids: Vec<_> = parse_models(p("google"), &google).into_iter().map(|m| m.id).collect();
        assert_eq!(ids, vec!["gemini-2.0-flash", "gemini-2.5-pro"]);

        let openrouter = json!({"data":[
            {"id":"b/paid","name":"B Paid","pricing":{"prompt":"0.000001","completion":"0.000002"}},
            {"id":"a/free:free","name":"A (free)"},
            {"id":"c/zero","name":"C Zero","pricing":{"prompt":"0","completion":"0"}},
            {"id":"d/image","name":"D Image","architecture":{"output_modalities":["image"]}}
        ]});
        let models = parse_models(p("openrouter"), &openrouter);
        let labels: Vec<_> = models.iter().map(|m| m.label.as_str()).collect();
        assert_eq!(labels, vec!["A (free)", "C Zero (free)", "B Paid"]);
    }

    #[test]
    fn an_unknown_answer_gives_an_empty_list() {
        assert!(parse_models(p("openai"), &json!({"nope":true})).is_empty());
    }
}
