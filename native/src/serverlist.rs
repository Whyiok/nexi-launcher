//! Rust port of ``nexi/serverlist.py``: servers.dat NBT parsing/writing, server
//! icon normalization and the Java status ping.

use base64::Engine;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::path::Path;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

const ICON_MAX_BYTES: usize = 64 * 1024;
const MAX_NBT_BYTES: usize = 8 * 1024 * 1024;
const ICON_PREFIX: &str = "data:image/png;base64,";
const PNG_SIG: &[u8] = b"\x89PNG\r\n\x1a\n";

#[derive(Debug, Clone)]
enum Nbt {
    Byte(i8),
    Short(i16),
    Int(i32),
    Long(i64),
    Float(f32),
    Double(f64),
    ByteArray(Vec<u8>),
    String(String),
    List(Vec<Nbt>),
    Compound(HashMap<String, Nbt>),
    IntArray(Vec<i32>),
    LongArray(Vec<i64>),
}

struct Reader<'a> {
    data: &'a [u8],
    offset: usize,
}

impl<'a> Reader<'a> {
    fn need(&self, n: usize) -> Result<(), String> {
        if self.offset + n > self.data.len() {
            Err("truncated NBT".to_string())
        } else {
            Ok(())
        }
    }
    fn u8(&mut self) -> Result<u8, String> {
        self.need(1)?;
        let b = self.data[self.offset];
        self.offset += 1;
        Ok(b)
    }
    fn i8(&mut self) -> Result<i8, String> { Ok(self.u8()? as i8) }
    fn u16(&mut self) -> Result<u16, String> {
        self.need(2)?;
        let v = u16::from_be_bytes([self.data[self.offset], self.data[self.offset + 1]]);
        self.offset += 2;
        Ok(v)
    }
    fn i16(&mut self) -> Result<i16, String> { Ok(self.u16()? as i16) }
    fn i32(&mut self) -> Result<i32, String> {
        self.need(4)?;
        let v = i32::from_be_bytes([
            self.data[self.offset], self.data[self.offset + 1],
            self.data[self.offset + 2], self.data[self.offset + 3],
        ]);
        self.offset += 4;
        Ok(v)
    }
    fn i64(&mut self) -> Result<i64, String> {
        self.need(8)?;
        let mut buf = [0u8; 8];
        buf.copy_from_slice(&self.data[self.offset..self.offset + 8]);
        self.offset += 8;
        Ok(i64::from_be_bytes(buf))
    }
    fn f32(&mut self) -> Result<f32, String> { Ok(f32::from_bits(self.i32()? as u32)) }
    fn f64(&mut self) -> Result<f64, String> { Ok(f64::from_bits(self.i64()? as u64)) }
    fn read_string(&mut self) -> Result<String, String> {
        let size = self.u16()? as usize;
        if size > 32767 {
            return Err("Invalid NBT string".to_string());
        }
        self.need(size)?;
        let text = String::from_utf8(self.data[self.offset..self.offset + size].to_vec())
            .map_err(|_| "Invalid UTF-8".to_string())?;
        self.offset += size;
        Ok(text)
    }
    fn read_payload(&mut self, tag: i8, depth: usize) -> Result<Nbt, String> {
        if depth > 64 {
            return Err("NBT nesting too deep".to_string());
        }
        match tag {
            1 => Ok(Nbt::Byte(self.i8()?)),
            2 => Ok(Nbt::Short(self.i16()?)),
            3 => Ok(Nbt::Int(self.i32()?)),
            5 => Ok(Nbt::Float(self.f32()?)),
            4 => Ok(Nbt::Long(self.i64()?)),
            6 => Ok(Nbt::Double(self.f64()?)),
            7 => {
                let count = self.i32()?;
                if count < 0 || count > 4 * 1024 * 1024 {
                    return Err("Invalid NBT array".to_string());
                }
                let count = count as usize;
                self.need(count)?;
                let value = self.data[self.offset..self.offset + count].to_vec();
                self.offset += count;
                Ok(Nbt::ByteArray(value))
            }
            8 => Ok(Nbt::String(self.read_string()?)),
            9 => {
                let child = self.i8()?;
                let count = self.i32()?;
                if count < 0 || count > 100000 {
                    return Err("Invalid NBT list".to_string());
                }
                let mut values = Vec::with_capacity(count as usize);
                for _ in 0..count {
                    values.push(self.read_payload(child, depth + 1)?);
                }
                Ok(Nbt::List(values))
            }
            10 => {
                let mut compound = HashMap::new();
                loop {
                    let child = self.i8()?;
                    if child == 0 {
                        return Ok(Nbt::Compound(compound));
                    }
                    let name = self.read_string()?;
                    let value = self.read_payload(child, depth + 1)?;
                    compound.insert(name, value);
                }
            }
            11 => {
                let count = self.i32()?;
                if count < 0 || count > 4 * 1024 * 1024 {
                    return Err("Invalid NBT array".to_string());
                }
                let mut values = Vec::with_capacity(count as usize);
                for _ in 0..count {
                    values.push(self.i32()?);
                }
                Ok(Nbt::IntArray(values))
            }
            12 => {
                let count = self.i32()?;
                if count < 0 || count > 4 * 1024 * 1024 {
                    return Err("Invalid NBT array".to_string());
                }
                let mut values = Vec::with_capacity(count as usize);
                for _ in 0..count {
                    values.push(self.i64()?);
                }
                Ok(Nbt::LongArray(values))
            }
            _ => Err("Unknown NBT tag".to_string()),
        }
    }
}

fn nbt_text(value: &Nbt) -> String {
    match value {
        Nbt::String(s) => s.clone(),
        Nbt::Byte(v) => v.to_string(),
        Nbt::Short(v) => v.to_string(),
        Nbt::Int(v) => v.to_string(),
        Nbt::Long(v) => v.to_string(),
        Nbt::Float(v) => format!("{}", v),
        Nbt::Double(v) => format!("{}", v),
        Nbt::ByteArray(_) | Nbt::IntArray(_) | Nbt::LongArray(_) => String::new(),
        Nbt::List(values) => format!("[{}]", values.iter().map(nbt_text).collect::<Vec<_>>().join(", ")),
        Nbt::Compound(_) => "{}".to_string(),
    }
}

fn nbt_truthy(value: Option<&Nbt>) -> bool {
    match value {
        None => false,
        Some(Nbt::Byte(v)) => *v != 0,
        Some(Nbt::Short(v)) => *v != 0,
        Some(Nbt::Int(v)) => *v != 0,
        Some(Nbt::Long(v)) => *v != 0,
        Some(Nbt::Float(v)) => *v != 0.0,
        Some(Nbt::Double(v)) => *v != 0.0,
        Some(Nbt::String(s)) => !s.is_empty(),
        Some(Nbt::List(v)) => !v.is_empty(),
        Some(Nbt::Compound(v)) => !v.is_empty(),
        Some(Nbt::ByteArray(v)) => !v.is_empty(),
        Some(Nbt::IntArray(v)) => !v.is_empty(),
        Some(Nbt::LongArray(v)) => !v.is_empty(),
    }
}

fn collapse_ws(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn decompress(data: &[u8]) -> Result<Vec<u8>, String> {
    if data.len() >= 2 && data[0] == 0x1f && data[1] == 0x8b {
        let mut decoder = GzDecoder::new(data);
        let mut raw = Vec::new();
        let mut limited = decoder.by_ref().take((MAX_NBT_BYTES + 1) as u64);
        limited.read_to_end(&mut raw).map_err(|e| e.to_string())?;
        if raw.len() > MAX_NBT_BYTES {
            return Err("servers.dat is too large".to_string());
        }
        return Ok(raw);
    }
    Ok(data.to_vec())
}

pub fn read_servers(path: &str) -> String {
    let Ok(data) = fs::read(path) else { return "[]".to_string() };
    if data.len() > 2 * 1024 * 1024 {
        return "[]".to_string();
    }
    let Ok(raw) = decompress(&data) else { return "[]".to_string() };
    let mut reader = Reader { data: &raw, offset: 0 };
    let parsed = (|| -> Result<Vec<Value>, String> {
        let root_tag = reader.i8()?;
        if root_tag != 10 {
            return Ok(Vec::new());
        }
        let _name = reader.read_string()?;
        let root = reader.read_payload(root_tag, 0)?;
        let entries = match root {
            Nbt::Compound(ref map) => match map.get("servers") {
                Some(Nbt::List(list)) => list.clone(),
                _ => Vec::new(),
            },
            _ => Vec::new(),
        };
        let mut out = Vec::new();
        for entry in entries {
            let Nbt::Compound(map) = entry else { continue };
            let ip = collapse_ws(&map.get("ip").map(nbt_text).unwrap_or_default());
            let ip: String = ip.chars().take(200).collect();
            if ip.is_empty() {
                continue;
            }
            let name: String = collapse_ws(&map.get("name").map(nbt_text).unwrap_or_default())
                .chars().take(120).collect();
            let icon = normalize_icon(&map.get("icon").map(nbt_text).unwrap_or_default());
            out.push(json!({
                "name": name,
                "ip": ip,
                "icon": icon,
                "acceptTextures": nbt_truthy(map.get("acceptTextures")),
            }));
        }
        Ok(out)
    })();
    match parsed {
        Ok(entries) => Value::Array(entries).to_string(),
        Err(_) => "[]".to_string(),
    }
}

pub fn normalize_icon(encoded: &str) -> String {
    let mut value = encoded.to_string();
    if let Some(rest) = value.strip_prefix(ICON_PREFIX) {
        value = rest.to_string();
    }
    if value.is_empty() || value.len() > ICON_MAX_BYTES * 2 {
        return String::new();
    }
    let engine = base64::engine::general_purpose::STANDARD;
    let Ok(raw) = engine.decode(value.as_bytes()) else {
        return String::new();
    };
    if raw.len() > ICON_MAX_BYTES || !raw.starts_with(PNG_SIG) {
        return String::new();
    }
    format!("{}{}", ICON_PREFIX, engine.encode(raw))
}

fn push_tag_string(out: &mut Vec<u8>, name: &str, value: &str) {
    out.push(8);
    let name_bytes = name.as_bytes();
    out.extend_from_slice(&(name_bytes.len() as u16).to_be_bytes());
    out.extend_from_slice(name_bytes);
    let encoded = value.as_bytes();
    let encoded = &encoded[..encoded.len().min(65535)];
    out.extend_from_slice(&(encoded.len() as u16).to_be_bytes());
    out.extend_from_slice(encoded);
}

fn push_tag_byte(out: &mut Vec<u8>, name: &str, value: bool) {
    out.push(1);
    let name_bytes = name.as_bytes();
    out.extend_from_slice(&(name_bytes.len() as u16).to_be_bytes());
    out.extend_from_slice(name_bytes);
    out.push(if value { 1 } else { 0 });
}

pub fn dumps(entries_json: &str) -> Vec<u8> {
    let parsed: Value = serde_json::from_str(entries_json).unwrap_or(Value::Null);
    let entries = parsed.as_array().cloned().unwrap_or_default();
    let servers: Vec<&Value> = entries.iter().filter(|entry| {
        entry.get("ip").map(|v| match v {
            Value::String(s) => !s.is_empty(),
            Value::Null => false,
            other => crate::misc::truthy(other),
        }).unwrap_or(false)
    }).collect();
    let mut body = Vec::new();
    for entry in &servers {
        let text = |key: &str| -> String {
            match entry.get(key) {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Null) | None => String::new(),
                Some(other) => other.to_string(),
            }
        };
        push_tag_string(&mut body, "name", &text("name"));
        push_tag_string(&mut body, "ip", &text("ip"));
        let icon = normalize_icon(&text("icon"));
        if !icon.is_empty() {
            push_tag_string(&mut body, "icon", &icon);
        }
        let accept = entry.get("acceptTextures").map(crate::misc::truthy).unwrap_or(false);
        push_tag_byte(&mut body, "acceptTextures", accept);
        body.push(0);
    }
    let mut root = Vec::new();
    root.push(10);
    root.extend_from_slice(&0u16.to_be_bytes());
    let name = b"servers";
    root.push(9);
    root.extend_from_slice(&(name.len() as u16).to_be_bytes());
    root.extend_from_slice(name);
    root.push(10);
    root.extend_from_slice(&(servers.len() as i32).to_be_bytes());
    root.extend_from_slice(&body);
    root.push(0);
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    if encoder.write_all(&root).is_err() {
        return Vec::new();
    }
    encoder.finish().unwrap_or_default()
}

pub fn write_servers(path: &str, entries_json: &str) -> Result<bool, String> {
    let path = Path::new(path);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let part = path.with_file_name(format!("{}.tmp", path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()));
    fs::write(&part, dumps(entries_json)).map_err(|e| e.to_string())?;
    fs::rename(&part, path).map_err(|e| e.to_string())?;
    Ok(true)
}

fn write_varint(value: i32, out: &mut Vec<u8>) {
    let mut value = value as u32;
    loop {
        let byte = (value & 0x7F) as u8;
        value >>= 7;
        if value != 0 {
            out.push(byte | 0x80);
        } else {
            out.push(byte);
            break;
        }
    }
}

fn read_varint(buffer: &[u8], mut offset: usize) -> Result<(i32, usize), String> {
    let mut result: i32 = 0;
    let mut shift = 0u32;
    while shift < 35 {
        if offset >= buffer.len() {
            return Err("Truncated varint".to_string());
        }
        let byte = buffer[offset];
        offset += 1;
        result |= ((byte & 0x7F) as i32) << shift;
        if byte & 0x80 == 0 {
            return Ok((result, offset));
        }
        shift += 7;
    }
    Err("Invalid varint".to_string())
}

fn motd_text(description: Option<&Value>) -> String {
    match description {
        Some(Value::Object(map)) => {
            let mut text = map.get("text").map(str_value).unwrap_or_default();
            if let Some(Value::Array(extra)) = map.get("extra") {
                for child in extra {
                    if let Some(obj) = child.as_object() {
                        text.push_str(&obj.get("text").map(str_value).unwrap_or_default());
                    }
                }
            }
            text
        }
        Some(Value::Array(items)) => {
            let mut text = String::new();
            for part in items {
                match part {
                    Value::Object(obj) => text.push_str(&obj.get("text").map(str_value).unwrap_or_default()),
                    other => text.push_str(&json_text(other)),
                }
            }
            text
        }
        Some(Value::Null) | None => String::new(),
        Some(other) => json_text(other),
    }
}

fn str_value(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => json_text(other),
    }
}

fn json_text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => "None".to_string(),
        Value::Bool(true) => "True".to_string(),
        Value::Bool(false) => "False".to_string(),
        other => other.to_string(),
    }
}

fn offline() -> Value {
    json!({"online": false, "motd": "", "latency": 0, "players_online": 0,
           "players_max": 0, "version": ""})
}

pub fn ping(host: &str, port: i64, timeout_ms: u64) -> String {
    let host = host.trim().trim_matches(|c| c == '[' || c == ']').to_string();
    let port = if port == 0 { 25565 } else { port };
    if host.is_empty() || !(1..=65535).contains(&port) {
        return offline().to_string();
    }
    let timeout = Duration::from_millis(timeout_ms.max(1));
    let addr: SocketAddr = match (host.as_str(), port as u16).to_socket_addrs().ok().and_then(|mut it| it.next()) {
        Some(a) => a,
        None => return offline().to_string(),
    };
    let started = Instant::now();
    let Ok(mut conn) = TcpStream::connect_timeout(&addr, timeout) else {
        return offline().to_string();
    };
    let result = (|| -> Result<Value, String> {
        conn.set_read_timeout(Some(timeout)).map_err(|e| e.to_string())?;
        conn.set_write_timeout(Some(timeout)).map_err(|e| e.to_string())?;
        let mut handshake = Vec::new();
        handshake.push(0);
        write_varint(765, &mut handshake);
        let host_bytes = host.as_bytes();
        write_varint(host_bytes.len() as i32, &mut handshake);
        handshake.extend_from_slice(host_bytes);
        handshake.extend_from_slice(&(port as u16).to_be_bytes());
        handshake.push(1);
        let mut packet = Vec::new();
        write_varint(handshake.len() as i32, &mut packet);
        packet.extend_from_slice(&handshake);
        packet.extend_from_slice(&[0x01, 0x00]);
        conn.write_all(&packet).map_err(|e| e.to_string())?;
        let mut length: i32 = 0;
        let mut shift = 0u32;
        while shift < 35 {
            let mut byte = [0u8; 1];
            let read = conn.read(&mut byte).map_err(|e| e.to_string())?;
            if read == 0 {
                return Err("Server closed status connection".to_string());
            }
            let value = byte[0];
            length |= ((value & 0x7F) as i32) << shift;
            if value & 0x80 == 0 {
                break;
            }
            shift += 7;
        }
        if !(length > 0 && length <= 1024 * 1024) {
            return Err("Invalid status packet size".to_string());
        }
        let mut payload = vec![0u8; length as usize];
        let mut filled = 0usize;
        while filled < payload.len() {
            let chunk = conn.read(&mut payload[filled..]).map_err(|e| e.to_string())?;
            if chunk == 0 {
                return Err("Incomplete status packet".to_string());
            }
            filled += chunk;
        }
        let (packet_id, offset) = read_varint(&payload, 0)?;
        if packet_id != 0 {
            return Err("unexpected packet".to_string());
        }
        let (json_length, offset) = read_varint(&payload, offset)?;
        if json_length < 0 || json_length as usize > payload.len() - offset {
            return Err("bad json length".to_string());
        }
        let text = std::str::from_utf8(&payload[offset..offset + json_length as usize]).map_err(|e| e.to_string())?;
        let status: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
        let Some(obj) = status.as_object() else { return Err("bad status".to_string()) };
        static RE: OnceLock<Regex> = OnceLock::new();
        let re = RE.get_or_init(|| Regex::new(r"\u{a7}.").unwrap());
        let motd = re.replace_all(&motd_text(obj.get("description")), "").into_owned();
        let motd: String = collapse_ws(&motd).chars().take(200).collect();
        let players = obj.get("players").and_then(Value::as_object);
        let version = obj.get("version").and_then(Value::as_object);
        let int_field = |map: Option<&serde_json::Map<String, Value>>, key: &str| -> i64 {
            map.and_then(|m| m.get(key)).map(|v| match v {
                Value::Number(n) => n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)).unwrap_or(0),
                Value::String(s) => s.trim().parse::<i64>().unwrap_or(0),
                Value::Bool(b) => i64::from(*b),
                _ => 0,
            }).unwrap_or(0)
        };
        let latency = started.elapsed().as_millis() as i64;
        Ok(json!({
            "online": true,
            "latency": latency,
            "motd": motd,
            "players_online": int_field(players, "online"),
            "players_max": int_field(players, "max"),
            "version": version.and_then(|m| m.get("name")).map(str_value).unwrap_or_default().chars().take(80).collect::<String>(),
            "icon": normalize_icon(&obj.get("favicon").map(str_value).unwrap_or_default()),
        }))
    })();
    match result {
        Ok(value) => value.to_string(),
        Err(_) => offline().to_string(),
    }
}
