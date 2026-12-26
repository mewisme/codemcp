use std::fmt;

use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number, Value};
use sha2::{Digest, Sha256};

use crate::{DiagnosticCode, MAX_FILE_BYTES, MAX_JSON_DEPTH};

/// Why [`parse`] refused a text.
pub(crate) struct JsonError {
    pub code: DiagnosticCode,
    pub message: String,
    pub pointer: Option<String>,
}

/// Appends one reference token to a JSON pointer.
pub(crate) fn child(pointer: &str, token: &str) -> String {
    format!("{pointer}/{}", token.replace('~', "~0").replace('/', "~1"))
}

/// Parses one bounded JSON document, rejecting duplicate keys and deep nesting.
pub(crate) fn parse(text: &str) -> Result<Value, JsonError> {
    if text.len() > MAX_FILE_BYTES {
        return Err(JsonError {
            code: DiagnosticCode::FileTooLarge,
            message: format!("file is larger than {MAX_FILE_BYTES} bytes"),
            pointer: None,
        });
    }
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut failure = None;
    let mut de = serde_json::Deserializer::from_str(text);
    let seed = Strict {
        pointer: String::new(),
        depth: 0,
        failure: &mut failure,
    };
    let result = seed.deserialize(&mut de).and_then(|v| de.end().map(|()| v));
    result.map_err(|e| {
        failure.unwrap_or_else(|| JsonError {
            code: DiagnosticCode::InvalidJson,
            message: format!("invalid JSON at line {} column {}", e.line(), e.column()),
            pointer: None,
        })
    })
}

struct Strict<'a> {
    pointer: String,
    depth: usize,
    failure: &'a mut Option<JsonError>,
}

impl Strict<'_> {
    fn fail<E: de::Error>(self, code: DiagnosticCode, message: &str, pointer: String) -> E {
        *self.failure = Some(JsonError {
            code,
            message: message.into(),
            pointer: Some(pointer),
        });
        E::custom(message)
    }
}

impl<'de> DeserializeSeed<'de> for Strict<'_> {
    type Value = Value;

    fn deserialize<D: de::Deserializer<'de>>(self, d: D) -> Result<Value, D::Error> {
        d.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Strict<'_> {
    type Value = Value;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a JSON value")
    }

    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_bool<E>(self, v: bool) -> Result<Value, E> {
        Ok(Value::Bool(v))
    }

    fn visit_i64<E>(self, v: i64) -> Result<Value, E> {
        Ok(Value::from(v))
    }

    fn visit_u64<E>(self, v: u64) -> Result<Value, E> {
        Ok(Value::from(v))
    }

    fn visit_f64<E>(self, v: f64) -> Result<Value, E> {
        Ok(Number::from_f64(v).map_or(Value::Null, Value::Number))
    }

    fn visit_str<E>(self, v: &str) -> Result<Value, E> {
        Ok(Value::String(v.to_owned()))
    }

    fn visit_string<E>(self, v: String) -> Result<Value, E> {
        Ok(Value::String(v))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        if self.depth >= MAX_JSON_DEPTH {
            let at = self.pointer.clone();
            return Err(self.fail(DiagnosticCode::TooDeep, "JSON is nested too deeply", at));
        }
        let mut out = Vec::new();
        while let Some(v) = seq.next_element_seed(Strict {
            pointer: child(&self.pointer, &out.len().to_string()),
            depth: self.depth + 1,
            failure: &mut *self.failure,
        })? {
            out.push(v);
        }
        Ok(Value::Array(out))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
        if self.depth >= MAX_JSON_DEPTH {
            let at = self.pointer.clone();
            return Err(self.fail(DiagnosticCode::TooDeep, "JSON is nested too deeply", at));
        }
        let mut out = Map::new();
        while let Some(key) = map.next_key::<String>()? {
            let pointer = child(&self.pointer, &key);
            if out.contains_key(&key) {
                return Err(self.fail(DiagnosticCode::DuplicateKey, "duplicate key", pointer));
            }
            let value = map.next_value_seed(Strict {
                pointer,
                depth: self.depth + 1,
                failure: &mut *self.failure,
            })?;
            out.insert(key, value);
        }
        Ok(Value::Object(out))
    }
}

/// Compact JSON with object keys sorted, so equal values give equal bytes.
pub fn canonical_json(value: &Value) -> String {
    let mut out = String::new();
    write_canonical(value, &mut out);
    out
}

fn write_canonical(value: &Value, out: &mut String) {
    match value {
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_unstable();
            out.push('{');
            for (i, key) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&Value::from(key.as_str()).to_string());
                out.push(':');
                write_canonical(&map[key], out);
            }
            out.push('}');
        }
        scalar => out.push_str(&scalar.to_string()),
    }
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    use fmt::Write;
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(out, "{b:02x}");
    }
    out
}

/// `sha256:<hex>` of `bytes`.
pub fn sha256_digest(bytes: &[u8]) -> String {
    format!("sha256:{}", hex(&Sha256::digest(bytes)))
}
