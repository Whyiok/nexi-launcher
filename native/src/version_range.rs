//! Rust port of ``nexi/version_range.py``.
//!
//! Matches a Minecraft version against the dependency ranges declared by mod
//! jars (Fabric expressions and Maven bracket ranges). Unparseable ranges are
//! treated as compatible, just like the Python fallback.

use regex::Regex;
use std::sync::OnceLock;

const OPERATORS: [&str; 9] = [">=", "<=", "!=", "==", ">", "<", "=", "^", "~"];

fn plain_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[0-9][0-9a-zA-Z.\-_+]*$").unwrap())
}

fn release_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^\d+(?:\.\d+)*$").unwrap())
}

fn preview_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)(?:[-_.]?(?:pre|rc|snapshot|beta|alpha)\d*)").unwrap()
    })
}

fn number_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\d+").unwrap())
}

fn token_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[\[(][^\])]*[\])]|[^\s]+").unwrap())
}

fn no_meta_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\+.*$").unwrap())
}

fn no_loader_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)[-_.]?(?:fabric|forge|neoforge|quilt|common)$").unwrap()
    })
}

fn no_game_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:mc)?\d+(?:\.\d+)*(?:\.x)?[-_]").unwrap()
    })
}

pub fn is_release_version(value: &str) -> bool {
    release_re().is_match(value.trim())
}

fn nums(text: &str) -> Vec<i64> {
    let head = preview_re().split(text).next().unwrap_or("");
    number_re()
        .find_iter(head)
        .filter_map(|m| m.as_str().parse::<i64>().ok())
        .collect()
}

fn cmp(left: &[i64], right: &[i64]) -> i32 {
    let size = left.len().max(right.len());
    for index in 0..size {
        let a = left.get(index).copied().unwrap_or(0);
        let b = right.get(index).copied().unwrap_or(0);
        if a != b {
            return if a > b { 1 } else { -1 };
        }
    }
    0
}

fn prefix(game: &str, value: &str) -> bool {
    let game_nums = nums(game);
    let prefix = nums(value);
    if prefix.is_empty() {
        return true;
    }
    if prefix.len() > game_nums.len() {
        return false;
    }
    game_nums[..prefix.len()] == prefix[..]
}

fn bracket(game: &str, expr: &str) -> bool {
    let low_inclusive = expr.starts_with('[');
    let high_inclusive = expr.ends_with(']');
    let inner = &expr[1..expr.len() - 1];
    let parts: Vec<&str> = inner.split(',').map(str::trim).collect();
    let game_nums = nums(game);
    if parts.len() == 1 {
        let equal = cmp(&game_nums, &nums(parts[0])) == 0;
        return if low_inclusive { equal } else { !equal };
    }
    let low = parts.first().copied().unwrap_or("");
    let high = parts.get(1).copied().unwrap_or("");
    if !low.is_empty() {
        let order = cmp(&game_nums, &nums(low));
        if order < 0 || (order == 0 && !low_inclusive) {
            return false;
        }
    }
    if !high.is_empty() {
        let order = cmp(&game_nums, &nums(high));
        if order > 0 {
            return false;
        }
        if order == 0 && !high_inclusive {
            if !(nums(high).len() >= 3 && nums(low).len() <= 2) {
                return false;
            }
        }
    }
    true
}

fn caret_upper(value: &str) -> Vec<i64> {
    let mut values = nums(value);
    let position = values
        .iter()
        .position(|&part| part != 0)
        .unwrap_or(0);
    if values.is_empty() {
        values.push(1);
    } else {
        let index = position.min(values.len() - 1);
        values.truncate(index + 1);
        values[index] += 1;
    }
    values
}

fn token(game: &str, token: &str) -> bool {
    let token = token.trim();
    if token.is_empty() || matches!(token, "*" | "x" | "X") {
        return true;
    }
    if (token.starts_with('[') || token.starts_with('('))
        && (token.ends_with(']') || token.ends_with(')'))
    {
        return bracket(game, token);
    }
    let mut rest = token;
    let mut operator = "";
    for candidate in OPERATORS {
        if rest.starts_with(candidate) {
            operator = candidate;
            rest = rest[candidate.len()..].trim();
            break;
        }
    }
    if rest.ends_with(".x") || rest.ends_with(".X") || rest.ends_with(".*") {
        return prefix(game, &rest[..rest.len() - 2]);
    }
    let game_nums = nums(game);
    let value_nums = nums(rest);
    if value_nums.is_empty() {
        return true;
    }
    if operator.is_empty() {
        return prefix(game, rest);
    }
    let order = cmp(&game_nums, &value_nums);
    match operator {
        ">=" => order >= 0,
        ">" => order > 0,
        "<=" => order <= 0,
        "<" => order < 0,
        "!=" => order != 0,
        "=" | "==" => order == 0,
        "^" => order >= 0 && cmp(&game_nums, &caret_upper(rest)) < 0,
        "~" => {
            if order < 0 {
                return false;
            }
            let upper = if value_nums.len() > 1 {
                let mut v = value_nums.clone();
                let last = v.len() - 1;
                v[last] += 1;
                v
            } else {
                vec![value_nums[0] + 1]
            };
            cmp(&game_nums, &upper) < 0
        }
        // "!=" was in the Python operator table too - handled above.
        _ => true,
    }
}

pub fn matches_range(game: &str, expr: &str) -> bool {
    let expr = expr.trim();
    if expr.is_empty() {
        return true;
    }
    if (expr.starts_with('[') || expr.starts_with('('))
        && (expr.ends_with(']') || expr.ends_with(')'))
    {
        return bracket(game, expr);
    }
    let tokens: Vec<&str> = token_re().find_iter(expr).map(|m| m.as_str()).collect();
    if tokens.len() > 1 {
        return tokens.iter().all(|item| token(game, item));
    }
    let Some(first) = tokens.first() else {
        return true;
    };
    if first.contains(',') {
        return first.split(',').any(|part| token(game, part));
    }
    token(game, first)
}

pub fn matches_any(game: &str, ranges: &[String]) -> bool {
    let wanted: Vec<&str> = ranges
        .iter()
        .map(|item| item.trim())
        .filter(|item| !item.is_empty())
        .collect();
    if wanted.is_empty() {
        return true;
    }
    wanted.iter().any(|item| matches_range(game, item))
}

pub fn version_variants(value: &str) -> Vec<String> {
    let text = value.trim();
    if text.is_empty() {
        return Vec::new();
    }
    let mut seen = std::collections::BTreeSet::new();
    seen.insert(text.to_string());
    for _ in 0..2 {
        let current: Vec<String> = seen.iter().cloned().collect();
        for item in current {
            let no_meta = no_meta_re().replace(&item, "").trim().to_string();
            let no_loader = no_loader_re().replace(&no_meta, "").trim().to_string();
            let no_game = no_game_re().replace(&no_loader, "").trim().to_string();
            for candidate in [no_meta, no_loader, no_game] {
                if !candidate.is_empty() {
                    seen.insert(candidate);
                }
            }
        }
    }
    seen.into_iter().filter(|item| !item.is_empty()).collect()
}

// Keep the plain-version predicate available for future Rust callers that
// need it without crossing the Python boundary.
#[allow(dead_code)]
pub fn is_plain_version(value: &str) -> bool {
    plain_re().is_match(value)
}
