//! Pure network helpers ported from ``nexi/net.py`` (proxy/DNS/URL parsing and
//! plain-UDP DNS queries).

use std::net::{IpAddr, Ipv4Addr, SocketAddr, ToSocketAddrs, UdpSocket};
use std::time::{Duration, Instant};

fn split_url(url: &str) -> Option<(String, String, String, String, String, String, Option<u16>)> {
    // (scheme, netloc, path, query, fragment, host, port) following urllib.parse.urlsplit closely enough
    let text = url.trim_matches(|c: char| c <= ' ');
    let (scheme, rest) = match text.find(':') {
        Some(idx) if idx > 0 && {
            let s = &text[..idx];
            s.chars().next().map(|c| c.is_ascii_alphabetic()).unwrap_or(false)
                && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
        } => (text[..idx].to_ascii_lowercase(), text[idx + 1..].to_string()),
        _ => (String::new(), text.to_string()),
    };
    let rest = if scheme.is_empty() { text.to_string() } else { rest }.trim_start_matches('/').to_string();
    // fragment
    let (before_frag, fragment) = match rest.find('#') {
        Some(i) => (rest[..i].to_string(), rest[i + 1..].to_string()),
        None => (rest.clone(), String::new()),
    };
    let (before_query, query) = match before_frag.find('?') {
        Some(i) => (before_frag[..i].to_string(), before_frag[i + 1..].to_string()),
        None => (before_frag.clone(), String::new()),
    };
    // authority ends at first '/'
    let (netloc, path) = match before_query.find('/') {
        Some(i) => (before_query[..i].to_string(), before_query[i..].to_string()),
        None => (before_query.clone(), String::new()),
    };
    if scheme.is_empty() {
        // no scheme: urlsplit treats it as path unless it starts with //
        return Some((scheme, String::new(), before_query, query, fragment, String::new(), None));
    }
    let hostport = match netloc.rfind('@') {
        Some(i) => &netloc[i + 1..],
        None => &netloc[..],
    };
    let (host, port_text) = if hostport.starts_with('[') {
        match hostport.find(']') {
            Some(i) => {
                let host = hostport[1..i].to_string();
                let rest = &hostport[i + 1..];
                let port = if let Some(p) = rest.strip_prefix(':') { Some(p.to_string()) } else if rest.is_empty() { None } else { return None };
                (host, port)
            }
            None => return None,
        }
    } else if let Some((h, p)) = hostport.rsplit_once(':') {
        if h.contains(':') {
            (hostport.to_string(), None)
        } else {
            (h.to_string(), Some(p.to_string()))
        }
    } else {
        (hostport.to_string(), None)
    };
    let port = match port_text {
        None => None,
        Some(text) => {
            if text.is_empty() || !text.chars().all(|c| c.is_ascii_digit()) {
                return None;
            }
            let value: u32 = text.trim_start_matches('0').parse().unwrap_or(0);
            if text.trim_start_matches('0').is_empty() && text.chars().any(|c| c == '0') {
                Some(0)
            } else if value > 65535 {
                return None;
            } else {
                Some(value as u16)
            }
        }
    };
    let host_lower = host.to_lowercase();
    Some((scheme, netloc, path, query, fragment, host_lower, port))
}

pub fn normalize_proxy(value: &str) -> Result<String, String> {
    let text = value.trim().to_string();
    if text.is_empty() {
        return Ok(String::new());
    }
    let text = if !text.contains("://") { format!("http://{}", text) } else { text };
    let Some((scheme, netloc, path, query, fragment, host, port)) = split_url(&text) else {
        return Err("invalid proxy".to_string());
    };
    if scheme != "http" && scheme != "https" {
        return Err("invalid proxy".to_string());
    }
    if host.is_empty() || port.is_none() || !(path.is_empty() || path == "/") || !query.is_empty() || !fragment.is_empty() {
        return Err("invalid proxy".to_string());
    }
    if netloc.contains('@') {
        return Err("invalid proxy".to_string());
    }
    Ok(text.trim_end_matches('/').to_string())
}

fn parse_ip(host: &str) -> Option<IpAddr> {
    let trimmed = host.trim_matches(|c| c == '[' || c == ']');
    trimmed.parse::<IpAddr>().ok()
}

pub fn host_is_private(host: &str) -> bool {
    let host = host.trim().trim_matches(|c| c == '[' || c == ']').trim_end_matches('.').to_lowercase();
    if host.is_empty() || host == "localhost" {
        return true;
    }
    for suffix in [".local", ".lan", ".home", ".internal", ".localhost"] {
        if host.ends_with(suffix) {
            return true;
        }
    }
    if let Some(address) = parse_ip(&host) {
        return match address {
            IpAddr::V4(v4) => v4.is_loopback() || v4.is_private() || v4.is_link_local() || v4.is_unspecified(),
            IpAddr::V6(v6) => {
                let seg = v6.segments();
                v6.is_loopback() || v6.is_unspecified() || ((seg[0] & 0xfe00) == 0xfc00) || ((seg[0] & 0xffc0) == 0xfe80)
            }
        };
    }
    !host.contains('.')
}

pub fn url_host(url: &str) -> String {
    match split_url(url) {
        Some((_, _, _, _, _, host, _)) => host,
        None => String::new(),
    }
}

pub fn url_is_private(url: &str) -> bool {
    match split_url(url) {
        Some((_, _, _, _, _, host, _)) if !host.is_empty() => host_is_private(&host),
        Some((_, _, _, _, _, _, _)) => host_is_private(""),
        None => true,
    }
}

pub fn sanitize_url_for_log(url: &str) -> String {
    match split_url(url) {
        Some((scheme, netloc, path, query, fragment, _, _)) => {
            if !query.is_empty() || !fragment.is_empty() {
                format!("{}://{}{}", scheme, netloc, path)
            } else {
                url.to_string()
            }
        }
        None => "[invalid URL]".to_string(),
    }
}

pub fn parse_dns_servers(value: &str) -> Result<Vec<String>, String> {
    let mut servers: Vec<String> = Vec::new();
    for part in value.trim().split(|c: char| c == ',' || c == ';' || c.is_whitespace()) {
        if part.is_empty() {
            continue;
        }
        let address: IpAddr = part.parse().map_err(|_| "invalid DNS server".to_string())?;
        let text = address.to_string();
        if !servers.contains(&text) {
            servers.push(text);
        }
    }
    Ok(servers)
}

fn dns_skip_name(data: &[u8], mut offset: usize) -> usize {
    while offset < data.len() {
        let length = data[offset] as usize;
        if length == 0 {
            return offset + 1;
        }
        if length & 0xC0 == 0xC0 {
            return offset + 2;
        }
        offset += 1 + length;
    }
    offset
}

pub fn dns_answers(data: &[u8], query_id: u16) -> Vec<(String, i64)> {
    if data.len() < 12 || u16::from_be_bytes([data[0], data[1]]) != query_id {
        return Vec::new();
    }
    let questions = u16::from_be_bytes([data[4], data[5]]) as usize;
    let answers = u16::from_be_bytes([data[6], data[7]]) as usize;
    let mut offset = 12usize;
    for _ in 0..questions {
        offset = dns_skip_name(data, offset).saturating_add(4);
    }
    let mut found = Vec::new();
    for _ in 0..answers {
        offset = dns_skip_name(data, offset);
        if offset + 10 > data.len() {
            break;
        }
        let rtype = u16::from_be_bytes([data[offset], data[offset + 1]]);
        let ttl = u32::from_be_bytes([data[offset + 4], data[offset + 5], data[offset + 6], data[offset + 7]]) as i64;
        let length = u16::from_be_bytes([data[offset + 8], data[offset + 9]]) as usize;
        offset += 10;
        if offset + length > data.len() {
            break;
        }
        let rdata = &data[offset..offset + length];
        offset += length;
        if rtype == 1 && length == 4 {
            let addr = Ipv4Addr::new(rdata[0], rdata[1], rdata[2], rdata[3]);
            found.push((addr.to_string(), ttl));
        }
    }
    found
}

fn random_id() -> u16 {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0);
    let pid = std::process::id();
    ((nanos ^ (pid << 7)) & 0xFFFF) as u16
}

pub fn dns_query(server: &str, host: &str, timeout_ms: u64) -> Vec<(String, i64)> {
    let name = host.trim_end_matches('.').to_ascii_lowercase();
    let labels: Vec<&str> = name.split('.').filter(|l| !l.is_empty()).collect();
    if labels.is_empty() {
        return Vec::new();
    }
    let query_id = random_id();
    let mut packet: Vec<u8> = Vec::new();
    packet.extend_from_slice(&query_id.to_be_bytes());
    packet.extend_from_slice(&0x0100u16.to_be_bytes());
    packet.extend_from_slice(&1u16.to_be_bytes());
    packet.extend_from_slice(&0u16.to_be_bytes());
    packet.extend_from_slice(&0u16.to_be_bytes());
    packet.extend_from_slice(&0u16.to_be_bytes());
    for label in &labels {
        if label.len() > 63 {
            return Vec::new();
        }
        packet.push(label.len() as u8);
        packet.extend_from_slice(label.as_bytes());
    }
    packet.push(0);
    packet.extend_from_slice(&1u16.to_be_bytes());
    packet.extend_from_slice(&1u16.to_be_bytes());
    let ip: IpAddr = match server.trim().parse() {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    let bind: SocketAddr = match ip {
        IpAddr::V4(v4) => SocketAddr::from(([0, 0, 0, 0], 0)),
        IpAddr::V6(_) => SocketAddr::from(([0u16; 8], 0)),
    };
    let target = SocketAddr::new(ip, 53);
    let Ok(socket) = UdpSocket::bind(bind) else { return Vec::new() };
    let timeout = Duration::from_millis(timeout_ms.max(1));
    if socket.set_read_timeout(Some(timeout)).is_err() {
        return Vec::new();
    }
    if socket.send_to(&packet, target).is_err() {
        return Vec::new();
    }
    let deadline = Instant::now() + timeout;
    let mut buf = [0u8; 4096];
    loop {
        if Instant::now() > deadline {
            return Vec::new();
        }
        match socket.recv_from(&mut buf) {
            Ok((size, _)) => {
                let data = &buf[..size];
                if data.len() >= 12 && u16::from_be_bytes([data[0], data[1]]) == query_id {
                    return dns_answers(data, query_id);
                }
            }
            Err(_) => return Vec::new(),
        }
    }
}

#[allow(dead_code)]
fn _keep_unused(host: &str) {
    let _ = host.to_socket_addrs();
}
