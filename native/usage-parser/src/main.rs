use chrono::{DateTime, NaiveDate};
use serde_json::{json, Map, Value};
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read};

const PROTOCOL_VERSION: u64 = 2;

struct SessionParser {
    file: String,
    cwd: Option<Value>,
    session_name: Option<Value>,
    last_event_at: f64,
    timeline: Vec<(f64, Value, Value)>,
    thinking_timeline: Vec<(f64, Value)>,
    records: Vec<Value>,
}

impl SessionParser {
    fn new(file: &str) -> Self {
        Self {
            file: file.to_string(),
            cwd: None,
            session_name: None,
            last_event_at: 0.0,
            timeline: Vec::new(),
            thinking_timeline: Vec::new(),
            records: Vec::new(),
        }
    }

    fn infer_provider_model(
        &self,
        at: f64,
        explicit_provider: Option<&Value>,
        explicit_model: Option<&Value>,
    ) -> (Value, Value) {
        if is_truthy(explicit_provider) || is_truthy(explicit_model) {
            return (
                value_or_unknown(explicit_provider),
                value_or_unknown(explicit_model),
            );
        }

        let mut found = None;
        for (timestamp, provider, model) in &self.timeline {
            if *timestamp <= at {
                found = Some((provider.clone(), model.clone()));
            } else {
                break;
            }
        }
        found.unwrap_or_else(|| (unknown(), unknown()))
    }

    fn infer_thinking_level(&self, at: f64, explicit: Option<&Value>) -> Value {
        if let Some(level) = thinking_value(explicit) {
            return level;
        }
        let mut found = None;
        for (timestamp, level) in &self.thinking_timeline {
            if *timestamp <= at {
                found = Some(level.clone());
            } else {
                break;
            }
        }
        found.unwrap_or(Value::Null)
    }

    fn parse_line(&mut self, raw: &str) -> Result<(), String> {
        if raw.trim().is_empty() {
            return Ok(());
        }
        let entry: Value = match serde_json::from_str(raw) {
            Ok(value) => value,
            Err(_) => return Ok(()),
        };
        let object = match entry.as_object() {
            Some(value) => value,
            None => return Ok(()),
        };
        let entry_type = object.get("type").and_then(Value::as_str).unwrap_or("");

        if entry_type == "session" {
            if is_truthy(object.get("cwd")) {
                self.cwd = object.get("cwd").cloned();
            }
            return Ok(());
        }

        if entry_type == "session_info" {
            if is_truthy(object.get("name")) {
                self.session_name = object.get("name").cloned();
            }
            return Ok(());
        }

        let entry_at = match entry_type {
            "message" | "model_change" | "thinking_level_change" | "compaction" | "branch_summary" | "usage" => timestamp_ms(object.get("timestamp"))
                .map_err(|_| "会话记录包含无法解析的 timestamp".to_string())?,
            _ => 0.0,
        };
        let previous_event_at = self.last_event_at;

        if entry_type == "usage" && is_truthy(object.get("usage")) {
            let (provider, model) = self.infer_provider_model(entry_at, object.get("provider"), object.get("model"));
            self.records.push(raw_record(object.get("id"), entry_at, provider, model, object.get("usage"),
                "usage", true, json!("stop"), None, object.get("kind"), None, Value::Null));
            return Ok(());
        }

        if entry_type == "model_change" {
            let timeline_at = required_timestamp(object.get("timestamp"), "model_change")?;
            let provider = value_or_unknown(object.get("provider"));
            let model = first_truthy(object.get("modelId"), object.get("model"));
            self.timeline
                .push((timeline_at, provider, value_or_unknown(model)));
            return Ok(());
        }

        if entry_type == "thinking_level_change" {
            let timeline_at = required_timestamp(object.get("timestamp"), "thinking_level_change")?;
            if let Some(level) = thinking_value(object.get("thinkingLevel")) {
                self.thinking_timeline.push((timeline_at, level));
            }
            return Ok(());
        }

        if entry_type == "message" {
            let message = match object.get("message").and_then(Value::as_object) {
                Some(value) => value,
                None => return Ok(()),
            };
            let message_at = timestamp_ms(message.get("timestamp"))
                .map_err(|_| "会话消息包含无法解析的 timestamp".to_string())?;
            let at = first_nonzero(message_at, entry_at, self.last_event_at);
            let completed_at = if entry_at != 0.0 { entry_at } else { at };
            self.last_event_at = self.last_event_at.max(at).max(completed_at);
            let role = message.get("role").and_then(Value::as_str).unwrap_or("");
            if role == "user" {
                return Ok(());
            }

            if role == "assistant" && is_truthy(message.get("usage")) {
                require_record_timestamp(object, message, "assistant")?;
                let (provider, model) =
                    self.infer_provider_model(at, message.get("provider"), message.get("model"));
                let stop_reason = message.get("stopReason").cloned().unwrap_or(Value::Null);
                let stop_text = stop_reason.as_str().unwrap_or("");
                let success = stop_text != "error" && stop_text != "aborted";
                let total_duration = if entry_at != 0.0 && entry_at >= at {
                    Some(entry_at - at)
                } else {
                    None
                };
                self.records.push(raw_record(
                    object.get("id"),
                    at,
                    provider,
                    model,
                    message.get("usage"),
                    "assistant",
                    success,
                    stop_reason,
                    total_duration,
                    None,
                    None,
                    self.infer_thinking_level(at, message.get("thinkingLevel")),
                ));
                return Ok(());
            }

            if role == "toolResult" && is_truthy(message.get("usage")) {
                require_record_timestamp(object, message, "toolResult")?;
                let details = message.get("details").and_then(Value::as_object);
                let (provider, model) = if message.get("toolName").and_then(Value::as_str) == Some("codemode") && message.contains_key("nestedCalls") {
                    (json!("nested-models"), json!("mixed"))
                } else {
                    self.infer_provider_model(at, first_truthy(message.get("provider"), details.and_then(|value| value.get("providerId"))),
                        first_truthy(message.get("model"), details.and_then(|value| value.get("modelId"))))
                };
                let is_error = is_truthy(message.get("isError"));
                let total_duration =
                    if previous_event_at != 0.0 && completed_at >= previous_event_at {
                        Some(completed_at - previous_event_at)
                    } else {
                        None
                    };
                self.records.push(raw_record(
                    object.get("id"),
                    at,
                    provider,
                    model,
                    message.get("usage"),
                    "tool",
                    !is_error,
                    if is_error {
                        Value::String("error".to_string())
                    } else {
                        Value::String("stop".to_string())
                    },
                    total_duration,
                    None,
                    None,
                    self.infer_thinking_level(at, message.get("thinkingLevel")),
                ));
            }
            return Ok(());
        }

        if (entry_type == "compaction" || entry_type == "branch_summary")
            && is_truthy(object.get("usage"))
        {
            let record_at = required_timestamp(object.get("timestamp"), entry_type)?;
            let at = first_nonzero(record_at, self.last_event_at, 0.0);
            let model = first_truthy(object.get("model"), object.get("modelId"));
            let (provider, model) = self.infer_provider_model(at, object.get("provider"), model);
            self.records.push(raw_record(
                object.get("id"),
                at,
                provider,
                model,
                object.get("usage"),
                if entry_type == "compaction" {
                    "compaction"
                } else {
                    "branchSummary"
                },
                true,
                Value::String("stop".to_string()),
                None,
                object.get("summary"),
                object.get("tokensBefore"),
                self.infer_thinking_level(at, object.get("thinkingLevel")),
            ));
            self.last_event_at = self.last_event_at.max(at);
        }
        Ok(())
    }

    fn finish(self) -> Value {
        json!({
            "file": self.file,
            "cwd": self.cwd.unwrap_or(Value::Null),
            "sessionName": self.session_name.unwrap_or(Value::Null),
            "records": self.records,
        })
    }
}

fn raw_record(
    entry_id: Option<&Value>,
    timestamp: f64,
    provider: Value,
    model: Value,
    usage: Option<&Value>,
    source_type: &str,
    success: bool,
    stop_reason: Value,
    total_duration_ms: Option<f64>,
    summary: Option<&Value>,
    tokens_before: Option<&Value>,
    thinking_level: Value,
) -> Value {
    let mut record = Map::new();
    record.insert(
        "entryId".to_string(),
        entry_id.cloned().unwrap_or(Value::Null),
    );
    record.insert("timestamp".to_string(), json!(timestamp));
    record.insert("provider".to_string(), provider);
    record.insert("model".to_string(), model);
    record.insert("usage".to_string(), usage.cloned().unwrap_or(Value::Null));
    record.insert("sourceType".to_string(), json!(source_type));
    record.insert("success".to_string(), json!(success));
    record.insert("status".to_string(), json!(if success { 200 } else { 500 }));
    record.insert("stopReason".to_string(), stop_reason);
    record.insert("firstTokenMs".to_string(), Value::Null);
    record.insert(
        "totalDurationMs".to_string(),
        total_duration_ms.map_or(Value::Null, |value| json!(value)),
    );
    record.insert(
        "summary".to_string(),
        summary.cloned().unwrap_or(Value::Null),
    );
    record.insert(
        "tokensBefore".to_string(),
        tokens_before.cloned().unwrap_or(Value::Null),
    );
    record.insert("thinkingLevel".to_string(), thinking_level);
    Value::Object(record)
}

fn parse_file(file: &str) -> Result<Value, String> {
    let handle = File::open(file).map_err(|error| format!("打开会话文件失败：{error}"))?;
    let reader = BufReader::new(handle);
    let mut parser = SessionParser::new(file);
    for line in reader.lines() {
        let line = line.map_err(|error| format!("读取会话文件失败：{error}"))?;
        parser.parse_line(&line)?;
    }
    Ok(parser.finish())
}

fn is_truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(value)) => value.as_f64().map(|number| number != 0.0).unwrap_or(false),
        Some(Value::String(value)) => !value.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

fn unknown() -> Value {
    Value::String("unknown".to_string())
}

fn value_or_unknown(value: Option<&Value>) -> Value {
    if is_truthy(value) {
        value.cloned().unwrap_or_else(unknown)
    } else {
        unknown()
    }
}

fn first_truthy<'a>(first: Option<&'a Value>, second: Option<&'a Value>) -> Option<&'a Value> {
    if is_truthy(first) {
        first
    } else {
        second
    }
}

fn thinking_value(value: Option<&Value>) -> Option<Value> {
    match value {
        Some(Value::String(level)) if !level.is_empty() => Some(Value::String(level.clone())),
        _ => None,
    }
}

fn first_nonzero(first: f64, second: f64, third: f64) -> f64 {
    if first != 0.0 {
        first
    } else if second != 0.0 {
        second
    } else {
        third
    }
}

fn timestamp_ms(value: Option<&Value>) -> Result<f64, ()> {
    match value {
        None | Some(Value::Null) => Ok(0.0),
        Some(Value::Number(number)) => number.as_f64().filter(|value| value.is_finite()).ok_or(()),
        Some(Value::String(value)) => parse_date_ms(value).ok_or(()),
        _ => Err(()),
    }
}

fn required_timestamp(value: Option<&Value>, label: &str) -> Result<f64, String> {
    if value.is_none() || matches!(value, Some(Value::Null)) {
        return Err(format!("{label} 记录缺少 timestamp"));
    }
    timestamp_ms(value).map_err(|_| format!("{label} 记录包含无法解析的 timestamp"))
}

fn require_record_timestamp(
    entry: &Map<String, Value>,
    message: &Map<String, Value>,
    label: &str,
) -> Result<(), String> {
    let entry_timestamp = entry.get("timestamp").filter(|value| !value.is_null());
    let message_timestamp = message.get("timestamp").filter(|value| !value.is_null());
    if entry_timestamp.is_none() && message_timestamp.is_none() {
        return Err(format!("{label} 记录缺少 timestamp"));
    }
    Ok(())
}

fn parse_date_ms(value: &str) -> Option<f64> {
    // Only accept formats whose timezone semantics match Date.parse exactly.
    // Other valid JavaScript date strings make the whole file fall back to JS.
    if value.as_bytes().get(10) == Some(&b'T') {
        if let Ok(date) = DateTime::parse_from_rfc3339(value) {
            return Some(date.timestamp_millis() as f64);
        }
    }
    if value.len() == 10
        && value.as_bytes().get(4) == Some(&b'-')
        && value.as_bytes().get(7) == Some(&b'-')
    {
        return NaiveDate::parse_from_str(value, "%Y-%m-%d")
            .ok()
            .and_then(|date| date.and_hms_opt(0, 0, 0))
            .map(|date| date.and_utc().timestamp_millis() as f64);
    }
    None
}

fn read_request() -> Result<Value, String> {
    let mut input = String::new();
    io::stdin()
        .read_to_string(&mut input)
        .map_err(|error| format!("读取请求失败：{error}"))?;
    serde_json::from_str(&input).map_err(|error| format!("请求 JSON 无效：{error}"))
}

fn error_response(message: &str) -> Value {
    json!({
        "protocol": PROTOCOL_VERSION,
        "ok": false,
        "error": message,
    })
}

fn main() {
    let request = match read_request() {
        Ok(value) => value,
        Err(error) => {
            println!("{}", error_response(&error));
            std::process::exit(2);
        }
    };
    let files = match request.get("files").and_then(Value::as_array) {
        Some(value) => value,
        None => {
            println!("{}", error_response("请求缺少 files 数组"));
            std::process::exit(2);
        }
    };

    let mut sessions = Vec::with_capacity(files.len());
    let mut errors = Vec::new();
    for file in files.iter().filter_map(Value::as_str) {
        match parse_file(file) {
            Ok(session) => sessions.push(session),
            Err(error) => errors.push(json!({ "file": file, "error": error })),
        }
    }
    println!(
        "{}",
        json!({
            "protocol": PROTOCOL_VERSION,
            "ok": true,
            "sessions": sessions,
            "errors": errors,
        })
    );
}
