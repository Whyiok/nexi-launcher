//! Text helpers for ``nexi/websearch.py``.

use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::OnceLock;

fn tags_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"<[^>]+>").unwrap())
}
fn spaces_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\s+").unwrap())
}

pub fn plain(value: &str) -> String {
    let text = tags_re().replace_all(value, " ");
    let text = html_escape::decode_html_entities(&text).into_owned();
    spaces_re().replace_all(&text, " ").trim().to_string()
}

pub fn short(value: &str, limit: usize) -> String {
    let text = plain(value);
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= limit {
        text
    } else {
        let head: String = chars[..limit.saturating_sub(1)].iter().collect();
        format!("{}…", head.trim_end())
    }
}

pub fn cut(text: &str, size: usize) -> String {
    let text = text.trim();
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= size {
        text.to_string()
    } else {
        let head: String = chars[..size.saturating_sub(1)].iter().collect();
        format!("{}…", head.trim_end())
    }
}

pub fn region_for(language: &str) -> String {
    let code = language.trim().to_lowercase().replace('_', "-");
    if code.is_empty() {
        return "us-en".to_string();
    }
    let map: &[(&str, &str)] = &[
        ("en", "us-en"), ("ru", "ru-ru"), ("uk", "uk-ua"), ("be", "by-be"),
        ("de", "de-de"), ("fr", "fr-fr"), ("es", "es-es"), ("it", "it-it"),
        ("pl", "pl-pl"), ("tr", "tr-tr"), ("pt", "br-pt"), ("nl", "nl-nl"),
        ("sv", "se-sv"), ("ja", "jp-jp"), ("ko", "kr-kr"), ("zh", "cn-zh"),
    ];
    for (key, value) in map {
        if *key == code {
            return (*value).to_string();
        }
    }
    let base = code.split('-').next().unwrap_or("");
    for (key, value) in map {
        if *key == base {
            return (*value).to_string();
        }
    }
    "us-en".to_string()
}

fn percent_decode(text: &str) -> Vec<u8> {
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hi, lo) {
                out.push((hi * 16 + lo) as u8);
                i += 3;
                continue;
            }
        }
        if bytes[i] == b'+' {
            out.push(b' ');
        } else {
            out.push(bytes[i]);
        }
        i += 1;
    }
    out
}

pub fn resolve_link(link: &str, backend: &str) -> String {
    let mut link = link.trim().to_string();
    if link.starts_with("//") {
        link = format!("https:{}", link);
    }
    if link.starts_with('/') {
        let base = match backend {
            "duckduckgo" => "https://duckduckgo.com",
            "brave" => "https://search.brave.com",
            "startpage" => "https://www.startpage.com",
            "yahoo" => "https://search.yahoo.com",
            "mojeek" => "https://www.mojeek.com",
            _ => "",
        };
        link = format!("{}{}", base, link);
    }
    if link.contains("duckduckgo.com/l/") {
        if let Some(query_start) = link.find('?') {
            let query = &link[query_start + 1..];
            for part in query.split('&') {
                if let Some(value) = part.strip_prefix("uddg=") {
                    let target = String::from_utf8_lossy(&percent_decode(value)).into_owned();
                    if target.starts_with("http://") || target.starts_with("https://") {
                        link = target;
                    }
                    break;
                }
            }
            // Python parse_qs drops empty values; if uddg= empty target stays "".rstrip? keep original
        }
    }
    link
}

fn str_or_null(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) | None => String::new(),
        Some(Value::Bool(true)) => "True".to_string(),
        Some(Value::Bool(false)) => "False".to_string(),
        Some(other) => other.to_string(),
    }
}

fn truthy_opt(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Null) | None => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64().map(|f| f != 0.0).unwrap_or(true),
        Some(Value::Array(a)) => !a.is_empty(),
        Some(Value::Object(o)) => !o.is_empty(),
    }
}

pub fn normalize(raw_json: &str, limit: usize, backend: &str) -> String {
    let parsed: Value = serde_json::from_str(raw_json).unwrap_or(Value::Null);
    let items = parsed.as_array().cloned().unwrap_or_default();
    let mut results: Vec<Value> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for item in &items {
        let Some(obj) = item.as_object() else { continue };
        let link_raw = if truthy_opt(obj.get("href")) || obj.get("href").is_none() {
            // Python `item.get("href") or item.get("url")`
            let href = str_or_null(obj.get("href"));
            if href.is_empty() { str_or_null(obj.get("url")) } else { href }
        } else {
            str_or_null(obj.get("url"))
        };
        let link = resolve_link(&link_raw, backend);
        let title = short(&str_or_null(obj.get("title")), 160);
        if title.is_empty() || !(link.starts_with("http://") || link.starts_with("https://")) {
            continue;
        }
        if seen.contains(&link) {
            continue;
        }
        seen.insert(link.clone());
        let snippet_raw = {
            let body = obj.get("body").filter(|v| truthy_opt(Some(v)));
            match body {
                Some(v) => str_or_null(Some(v)),
                None => str_or_null(obj.get("snippet")),
            }
        };
        results.push(json!({
            "title": title,
            "url": link,
            "snippet": short(&snippet_raw, 300),
        }));
        if results.len() >= limit {
            break;
        }
    }
    Value::Array(results).to_string()
}

pub fn is_redirect(link: &str) -> bool {
    for part in ["search.brave.com/go/", "r.search.yahoo.com/", "duckduckgo.com/l/", "/url?q="] {
        if link.contains(part) {
            return true;
        }
    }
    false
}

fn words_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[a-z0-9]{3,}").unwrap())
}

pub fn relevant(query: &str, results_json: &str) -> String {
    let stopwords: HashSet<&str> = ["the", "and", "for", "with", "mod", "mods", "minecraft", "download"]
        .into_iter().collect();
    let lower = query.to_lowercase();
    let words: Vec<String> = words_re()
        .find_iter(&lower)
        .map(|m| m.as_str().to_string())
        .filter(|w| !stopwords.contains(w.as_str()))
        .collect();
    let parsed: Value = serde_json::from_str(results_json).unwrap_or(Value::Null);
    let items = parsed.as_array().cloned().unwrap_or_default();
    if words.is_empty() {
        return Value::Array(items).to_string();
    }
    let mut kept = Vec::new();
    for item in items {
        let blob = format!(
            "{} {} {}",
            str_or_null(item.get("title")),
            str_or_null(item.get("url")),
            str_or_null(item.get("snippet")),
        ).to_lowercase();
        if words.iter().any(|w| blob.contains(w)) {
            kept.push(item);
        }
    }
    Value::Array(kept).to_string()
}

pub fn html_text(source: &str) -> String {
    let mut text = source.to_string();
    for pattern in [
        r"(?is)<script\b.*?</script>",
        r"(?is)<style\b.*?</style>",
        r"(?is)<noscript\b.*?</noscript>",
        r"(?is)<!--.*?-->",
    ] {
        let re = Regex::new(pattern).unwrap();
        text = re.replace_all(&text, " ").into_owned();
    }
    let br = Regex::new(r"(?i)<(?:br|/p|/div|/li|/tr|/h[1-6])\b[^>]*>").unwrap();
    text = br.replace_all(&text, "\n").into_owned();
    text = tags_re().replace_all(&text, " ").into_owned();
    text = html_escape::decode_html_entities(&text).into_owned();
    let ws = Regex::new(r"[ \t\r\f\u{0b}]+").unwrap();
    let mut lines = Vec::new();
    for line in text.split('\n') {
        let line = ws.replace_all(line, " ").trim().to_string();
        if !line.is_empty() {
            lines.push(line);
        }
    }
    lines.join("\n")
}
