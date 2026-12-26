//! Client adapter for `@modelcontextprotocol/conformance`, driving [`codemcp_upstream::Connection`] exactly as the
//! gateway does. The runner sets `MCP_CONFORMANCE_SCENARIO` / `_CONTEXT` and appends the server URL:
//!
//! `conformance client --command target/debug/examples/conformance_client --suite all --spec-version 2026-07-28`

use codemcp_upstream::{CancellationToken, Connection, Limits, ToolDesc, TransportSpec};
use serde_json::{Map, Value, json};

type Failure = Box<dyn std::error::Error>;

/// Placeholder arguments of the advertised types.
fn arguments(tool: &ToolDesc) -> Map<String, Value> {
    let Some(properties) = tool.input_schema["properties"].as_object() else {
        return Map::new();
    };
    properties
        .iter()
        .map(|(name, schema)| {
            let value = match schema["type"].as_str() {
                Some("number" | "integer") => json!(1),
                Some("boolean") => json!(true),
                Some("array") => json!([]),
                Some("object") => json!({}),
                _ => json!("test"),
            };
            (name.clone(), value)
        })
        .collect()
}

async fn run(url: String, scenario: &str, context: &Value) -> Result<(), Failure> {
    let spec = TransportSpec::Http {
        url,
        headers: Vec::new(),
        allow_loopback_http: true,
        allow_private_network: false,
    };
    let connection = Connection::connect(spec, Limits::default()).await?;
    let tools = connection.list_tools().await?;
    let mut calls: Vec<(String, Map<String, Value>)> = Vec::new();
    match scenario {
        "json-schema-ref-no-deref" => {}
        "json-schema-2020-12-preservation" => {
            let tool = tools
                .iter()
                .find(|t| t.name == "json_schema_2020_12_tool")
                .ok_or("focal tool was not listed")?;
            let args = Map::from_iter([("schema".to_owned(), tool.input_schema.clone())]);
            calls.push(("json_schema_echo".to_owned(), args));
        }
        _ => match context["toolCalls"].as_array() {
            Some(list) if !list.is_empty() => {
                for call in list {
                    let name = call["name"].as_str().ok_or("tool call without a name")?;
                    let args = call["arguments"].as_object().cloned().unwrap_or_default();
                    calls.push((name.to_owned(), args));
                }
            }
            _ => calls.extend(tools.iter().map(|t| (t.name.clone(), arguments(t)))),
        },
    }
    let mut failed = None;
    for (name, args) in calls {
        if let Err(error) = connection
            .call_tool(&name, args, CancellationToken::new())
            .await
        {
            eprintln!("{name}: {error}");
            failed = Some(error);
        }
    }
    connection.close().await;
    failed.map_or(Ok(()), |error| Err(error.into()))
}

#[tokio::main]
async fn main() -> Result<(), Failure> {
    let url = std::env::args().next_back().ok_or("missing server URL")?;
    let scenario = std::env::var("MCP_CONFORMANCE_SCENARIO").unwrap_or_default();
    let context = std::env::var("MCP_CONFORMANCE_CONTEXT")
        .ok()
        .and_then(|c| serde_json::from_str(&c).ok())
        .unwrap_or(Value::Null);
    run(url, &scenario, &context).await
}
