use std::{env, sync::OnceLock, time::Duration};

use futures_util::StreamExt;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{Result, UacieError};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProviderId {
    OpenAi,
    Anthropic,
    Ollama,
    OpenAiCompatible,
}

#[derive(Clone, Debug)]
pub struct ProviderConfig {
    pub id: ProviderId,
    pub model: String,
    pub base_url: String,
    pub api_key: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProviderMessage {
    pub role: String,
    pub content: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct ProviderStatus {
    pub id: ProviderId,
    pub configured: bool,
    pub model: Option<String>,
    pub capabilities: Vec<&'static str>,
    pub note: &'static str,
}

pub fn configured_providers() -> Vec<ProviderStatus> {
    vec![
        ProviderStatus {
            id: ProviderId::OpenAi,
            configured: configured(&["OPENAI_API_KEY", "OPENAI_MODEL"]),
            model: env::var("OPENAI_MODEL").ok(),
            capabilities: vec!["text", "non_streaming"],
            note: "Configuration presence only; no provider availability probe has run.",
        },
        ProviderStatus {
            id: ProviderId::Anthropic,
            configured: configured(&["ANTHROPIC_API_KEY", "ANTHROPIC_MODEL"]),
            model: env::var("ANTHROPIC_MODEL").ok(),
            capabilities: vec!["text", "non_streaming"],
            note: "Configuration presence only; no provider availability probe has run.",
        },
        ProviderStatus {
            id: ProviderId::Ollama,
            configured: configured(&["OLLAMA_MODEL"]),
            model: env::var("OLLAMA_MODEL").ok(),
            capabilities: vec!["text", "local_endpoint", "non_streaming"],
            note: "Configuration presence only; local endpoint has not been probed.",
        },
        ProviderStatus {
            id: ProviderId::OpenAiCompatible,
            configured: configured(&["CUSTOM_BASE_URL", "CUSTOM_MODEL"]),
            model: env::var("CUSTOM_MODEL").ok(),
            capabilities: vec!["text", "non_streaming"],
            note: "Configuration presence only; endpoint has not been probed.",
        },
    ]
}

fn configured(names: &[&str]) -> bool {
    names
        .iter()
        .all(|name| env::var(name).is_ok_and(|v| !v.trim().is_empty()))
}

impl ProviderConfig {
    pub fn from_env(provider: &str, model_override: Option<&str>) -> Result<Self> {
        let (id, base_env, default_base, model_env, key_env) = match provider {
            "openai" => (
                ProviderId::OpenAi,
                "OPENAI_BASE_URL",
                "https://api.openai.com/v1",
                "OPENAI_MODEL",
                Some("OPENAI_API_KEY"),
            ),
            "anthropic" => (
                ProviderId::Anthropic,
                "ANTHROPIC_BASE_URL",
                "https://api.anthropic.com",
                "ANTHROPIC_MODEL",
                Some("ANTHROPIC_API_KEY"),
            ),
            "ollama" => (
                ProviderId::Ollama,
                "OLLAMA_BASE_URL",
                "http://127.0.0.1:11434/v1",
                "OLLAMA_MODEL",
                None,
            ),
            "openai_compatible" => (
                ProviderId::OpenAiCompatible,
                "CUSTOM_BASE_URL",
                "",
                "CUSTOM_MODEL",
                Some("CUSTOM_API_KEY"),
            ),
            _ => return Err(UacieError::Provider("unknown provider id".into())),
        };
        let base_url = env::var(base_env).unwrap_or_else(|_| default_base.to_owned());
        if base_url.trim().is_empty() {
            return Err(UacieError::Provider(format!("{base_env} is required")));
        }
        let parsed = reqwest::Url::parse(&base_url)
            .map_err(|_| UacieError::Provider("provider base URL is invalid".into()))?;
        if !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.query().is_some()
            || parsed.fragment().is_some()
        {
            return Err(UacieError::Provider(
                "provider base URL must not contain credentials, query parameters, or a fragment"
                    .into(),
            ));
        }
        let loopback = parsed.host_str().is_some_and(|host| {
            host.eq_ignore_ascii_case("localhost")
                || host
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|ip| ip.is_loopback())
        });
        if parsed.scheme() != "https" && !(parsed.scheme() == "http" && loopback) {
            return Err(UacieError::Provider(
                "provider URL must use HTTPS; HTTP is allowed only for loopback endpoints".into(),
            ));
        }
        let model = model_override
            .filter(|value| !value.trim().is_empty())
            .map(str::to_owned)
            .or_else(|| env::var(model_env).ok())
            .ok_or_else(|| UacieError::Provider(format!("{model_env} is required")))?;
        let api_key = key_env
            .and_then(|name| env::var(name).ok())
            .filter(|key| !key.is_empty());
        Ok(Self {
            id,
            model,
            base_url,
            api_key,
        })
    }
}

#[derive(Clone, Debug)]
pub struct CompletionRequest {
    pub messages: Vec<ProviderMessage>,
    pub max_output_tokens: u32,
    pub timeout: Duration,
}

pub async fn complete(config: &ProviderConfig, request: CompletionRequest) -> Result<String> {
    if matches!(config.id, ProviderId::OpenAi | ProviderId::Anthropic)
        && config.api_key.as_deref().is_none_or(str::is_empty)
    {
        let variable = if config.id == ProviderId::OpenAi {
            "OPENAI_API_KEY"
        } else {
            "ANTHROPIC_API_KEY"
        };
        return Err(UacieError::Provider(format!("{variable} is required")));
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(request.timeout)
        .build()
        .map_err(|_| UacieError::Provider("could not create HTTP client".into()))?;
    let is_anthropic = config.id == ProviderId::Anthropic;
    let endpoint = if is_anthropic {
        format!("{}/v1/messages", config.base_url.trim_end_matches('/'))
    } else {
        format!("{}/chat/completions", config.base_url.trim_end_matches('/'))
    };
    let body = if is_anthropic {
        let system = request
            .messages
            .iter()
            .filter(|m| m.role == "system")
            .map(|m| m.content.as_str())
            .collect::<Vec<_>>()
            .join("\n\n");
        let messages = request.messages.iter().filter(|m| m.role != "system")
            .map(|m| json!({"role":if m.role == "assistant" {"assistant"} else {"user"},"content":m.content}))
            .collect::<Vec<_>>();
        json!({"model":config.model,"max_tokens":request.max_output_tokens,"system":system,"messages":messages})
    } else {
        json!({
            "model":config.model,
            "messages":request.messages.iter().map(|m| json!({"role":m.role,"content":m.content})).collect::<Vec<_>>(),
            "max_tokens":request.max_output_tokens
        })
    };
    let mut builder = client.post(endpoint).json(&body);
    if is_anthropic {
        builder = builder.header("anthropic-version", "2023-06-01");
        if let Some(key) = &config.api_key {
            builder = builder.header("x-api-key", key);
        }
    } else if let Some(key) = &config.api_key {
        builder = builder.bearer_auth(key);
    }
    let response = builder
        .send()
        .await
        .map_err(|_| UacieError::Provider("provider request failed or timed out".into()))?;
    if !response.status().is_success() {
        return Err(UacieError::Provider(format!(
            "provider returned HTTP {}",
            response.status().as_u16()
        )));
    }
    const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
    let content_length = response.content_length();
    if content_length.is_some_and(|length| length > MAX_RESPONSE_BYTES as u64) {
        return Err(UacieError::Provider(
            "provider response exceeded 4 MiB".into(),
        ));
    }
    let mut stream = response.bytes_stream();
    let mut bytes = Vec::with_capacity(
        content_length
            .unwrap_or_default()
            .min(MAX_RESPONSE_BYTES as u64) as usize,
    );
    while let Some(chunk) = stream.next().await {
        let chunk = chunk
            .map_err(|_| UacieError::Provider("provider response could not be read".into()))?;
        if bytes.len().saturating_add(chunk.len()) > MAX_RESPONSE_BYTES {
            return Err(UacieError::Provider(
                "provider response exceeded 4 MiB".into(),
            ));
        }
        bytes.extend_from_slice(&chunk);
    }
    let value: Value = serde_json::from_slice(&bytes)
        .map_err(|_| UacieError::Provider("provider returned invalid JSON".into()))?;
    let text = if is_anthropic {
        value
            .get("content")
            .and_then(Value::as_array)
            .map(|blocks| {
                blocks
                    .iter()
                    .filter_map(|block| {
                        (block.get("type").and_then(Value::as_str) == Some("text"))
                            .then(|| block.get("text").and_then(Value::as_str))
                            .flatten()
                    })
                    .collect::<String>()
            })
    } else {
        value
            .pointer("/choices/0/message/content")
            .and_then(Value::as_str)
            .map(str::to_owned)
    };
    text.filter(|text| !text.is_empty())
        .ok_or_else(|| UacieError::Provider("provider response had no text content".into()))
}

pub fn redact_sensitive_text(input: &str) -> (String, usize) {
    static TOKEN: OnceLock<Regex> = OnceLock::new();
    static ASSIGNMENT: OnceLock<Regex> = OnceLock::new();
    let token = TOKEN.get_or_init(|| {
        Regex::new(r"(?i)\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{24,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16})\b").expect("constant pattern")
    });
    let assignment = ASSIGNMENT.get_or_init(|| {
        Regex::new(r#"(?i)\b(?:api[_-]?key|access[_-]?token|client[_-]?secret|password|passwd)\s*[:=]\s*["']?[^\s"'`,;]{8,}"#).expect("constant pattern")
    });
    let mut value = input.to_owned();
    let mut count = token.find_iter(&value).count();
    value = token.replace_all(&value, "[REDACTED_SECRET]").into_owned();
    count += assignment.find_iter(&value).count();
    value = assignment
        .replace_all(&value, "[REDACTED_SECRET]")
        .into_owned();
    (value, count)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    async fn read_http_request(stream: &mut tokio::net::TcpStream) -> String {
        let mut bytes = Vec::new();
        let mut chunk = [0_u8; 2048];
        loop {
            let count = stream.read(&mut chunk).await.unwrap();
            if count == 0 {
                break;
            }
            bytes.extend_from_slice(&chunk[..count]);
            if let Some(header_end) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&bytes[..header_end]).to_ascii_lowercase();
                let content_length = headers
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length:"))
                    .and_then(|value| value.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                if bytes.len() >= header_end + 4 + content_length {
                    break;
                }
            }
        }
        String::from_utf8(bytes).unwrap()
    }

    async fn mock_response(listener: TcpListener, response_body: &'static str) -> String {
        let (mut stream, _) = listener.accept().await.unwrap();
        let request = read_http_request(&mut stream).await;
        let response = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
            response_body.len(),
            response_body
        );
        stream.write_all(response.as_bytes()).await.unwrap();
        request
    }

    #[tokio::test]
    async fn openai_chat_completions_contract_works_against_loopback_mock() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(mock_response(
            listener,
            r#"{"choices":[{"message":{"content":"mock answer"}}]}"#,
        ));
        let config = ProviderConfig {
            id: ProviderId::OpenAiCompatible,
            model: "synthetic-model".into(),
            base_url: format!("http://{address}/v1"),
            api_key: Some("synthetic-dummy-key".into()),
        };
        let answer = complete(
            &config,
            CompletionRequest {
                messages: vec![ProviderMessage {
                    role: "user".into(),
                    content: "ping".into(),
                }],
                max_output_tokens: 256,
                timeout: Duration::from_secs(3),
            },
        )
        .await
        .unwrap();
        let request = server.await.unwrap();
        let request_lower = request.to_ascii_lowercase();
        assert!(request_lower.starts_with("post /v1/chat/completions"));
        assert!(request_lower.contains("authorization: bearer synthetic-dummy-key"));
        let body = request.split("\r\n\r\n").nth(1).unwrap();
        let body: Value = serde_json::from_str(body).unwrap();
        assert_eq!(body["model"], "synthetic-model");
        assert_eq!(body["messages"][0]["content"], "ping");
        assert_eq!(body["max_tokens"], 256);
        assert_eq!(answer, "mock answer");
    }

    #[tokio::test]
    async fn anthropic_messages_contract_works_against_loopback_mock() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(mock_response(
            listener,
            r#"{"content":[{"type":"text","text":"first "},{"type":"tool_use","id":"ignored"},{"type":"text","text":"second"}]}"#,
        ));
        let config = ProviderConfig {
            id: ProviderId::Anthropic,
            model: "synthetic-claude".into(),
            base_url: format!("http://{address}"),
            api_key: Some("synthetic-dummy-key".into()),
        };
        let answer = complete(
            &config,
            CompletionRequest {
                messages: vec![
                    ProviderMessage {
                        role: "system".into(),
                        content: "guardrail".into(),
                    },
                    ProviderMessage {
                        role: "user".into(),
                        content: "hello".into(),
                    },
                ],
                max_output_tokens: 512,
                timeout: Duration::from_secs(3),
            },
        )
        .await
        .unwrap();
        let request = server.await.unwrap();
        let request_lower = request.to_ascii_lowercase();
        assert!(request_lower.starts_with("post /v1/messages"));
        assert!(request_lower.contains("anthropic-version: 2023-06-01"));
        assert!(request_lower.contains("x-api-key: synthetic-dummy-key"));
        let body: Value = serde_json::from_str(request.split("\r\n\r\n").nth(1).unwrap()).unwrap();
        assert_eq!(body["model"], "synthetic-claude");
        assert_eq!(body["system"], "guardrail");
        assert_eq!(body["messages"][0]["content"], "hello");
        assert_eq!(body["max_tokens"], 512);
        assert_eq!(answer, "first second");
    }

    #[tokio::test]
    async fn provider_redirect_is_not_followed_to_an_unreviewed_destination() {
        let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_address = target.local_addr().unwrap();
        let target_request = tokio::spawn(async move {
            tokio::time::timeout(Duration::from_millis(200), target.accept())
                .await
                .is_ok()
        });
        let redirect = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redirect_address = redirect.local_addr().unwrap();
        let redirect_server = tokio::spawn(async move {
            let (mut stream, _) = redirect.accept().await.unwrap();
            let _ = read_http_request(&mut stream).await;
            let response = format!(
                "HTTP/1.1 307 Temporary Redirect\r\nLocation: http://{target_address}/stolen\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
            );
            stream.write_all(response.as_bytes()).await.unwrap();
        });
        let config = ProviderConfig {
            id: ProviderId::OpenAiCompatible,
            model: "synthetic-model".into(),
            base_url: format!("http://{redirect_address}/v1"),
            api_key: Some("synthetic-dummy-key".into()),
        };
        let result = complete(
            &config,
            CompletionRequest {
                messages: vec![ProviderMessage {
                    role: "user".into(),
                    content: "sensitive reviewed request".into(),
                }],
                max_output_tokens: 32,
                timeout: Duration::from_secs(3),
            },
        )
        .await;
        redirect_server.await.unwrap();
        assert!(result.is_err());
        assert!(!target_request.await.unwrap());
    }

    #[test]
    fn secret_redaction_is_bounded_and_deterministic() {
        let (redacted, count) =
            redact_sensitive_text("api_key=syntheticsecretvalue123 and ordinary text");
        assert_eq!(count, 1);
        assert!(!redacted.contains("syntheticsecretvalue123"));
    }
}
