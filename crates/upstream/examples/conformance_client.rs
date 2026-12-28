//! Client adapter for `@modelcontextprotocol/conformance`, driving [`codemcp_upstream::Connection`] and
//! [`codemcp_upstream::oauth`] as the gateway does. The runner sets `MCP_CONFORMANCE_SCENARIO` / `_CONTEXT` and appends
//! the server URL:
//!
//! `conformance client --command target/debug/examples/conformance_client --suite all --spec-version 2026-07-28`

use std::sync::Arc;

use codemcp_upstream::oauth::{OAuthConfig, OAuthSession, Tokens, begin};
use codemcp_upstream::{
    CancellationToken, Connection, Limits, Secretish, ToolDesc, TransportSpec, UpstreamError,
};
use serde_json::{Map, Value, json};

type Failure = Box<dyn std::error::Error>;

const REDIRECT: &str = "http://localhost:3000/callback";
const CLIENT_METADATA: &str = "https://conformance-test.local/client-metadata.json";
/// Authorizations one scenario may ask the "user" for.
const AUTHORIZATIONS: usize = 3;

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

/// Plays the browser: the mock authorization endpoint redirects at once.
async fn consent(config: &OAuthConfig, url: &str) -> Result<Tokens, Failure> {
    let pending = begin(url, config, REDIRECT).await?;
    let browser = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let response = browser.get(pending.authorize_url()).send().await?;
    let location = response
        .headers()
        .get("location")
        .ok_or("authorization did not redirect")?
        .to_str()?;
    let location = reqwest::Url::parse(location)?;
    let get = |name: &str| {
        location
            .query_pairs()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.into_owned())
    };
    let state = get("state").ok_or("callback without state")?;
    let code = get("code").ok_or("callback without code")?;
    Ok(pending
        .complete(&state, &code, get("iss").as_deref())
        .await?)
}

fn calls(scenario: &str, context: &Value, tools: &[ToolDesc]) -> Result<Vec<Call>, Failure> {
    Ok(match scenario {
        "json-schema-ref-no-deref" => Vec::new(),
        "json-schema-2020-12-preservation" => {
            let tool = tools
                .iter()
                .find(|t| t.name == "json_schema_2020_12_tool")
                .ok_or("focal tool was not listed")?;
            let args = Map::from_iter([("schema".to_owned(), tool.input_schema.clone())]);
            vec![("json_schema_echo".to_owned(), args)]
        }
        _ => match context["toolCalls"].as_array() {
            Some(list) if !list.is_empty() => list
                .iter()
                .map(|call| {
                    let name = call["name"].as_str().ok_or("tool call without a name")?;
                    let args = call["arguments"].as_object().cloned().unwrap_or_default();
                    Ok::<_, Failure>((name.to_owned(), args))
                })
                .collect::<Result<_, _>>()?,
            _ => tools
                .iter()
                .map(|t| (t.name.clone(), arguments(t)))
                .collect(),
        },
    })
}

type Call = (String, Map<String, Value>);

/// One connection: list, then call. A refused call is not repeated here; the caller re-authorizes first.
async fn session(
    connection: Connection,
    scenario: &str,
    context: &Value,
) -> Result<(), UpstreamError> {
    let tools = connection.list_tools().await?;
    let mut result = Ok(());
    let calls =
        calls(scenario, context, &tools).map_err(|e| UpstreamError::Protocol(e.to_string()))?;
    for (name, args) in calls {
        if let Err(error) = connection
            .call_tool(&name, args, CancellationToken::new())
            .await
        {
            eprintln!("{name}: {error}");
            result = Err(error);
        }
    }
    connection.close().await;
    result
}

async fn run(url: String, scenario: &str, context: &Value) -> Result<(), Failure> {
    let spec = TransportSpec::Http {
        url: url.clone(),
        headers: Vec::new(),
        allow_loopback_http: true,
        allow_private_network: false,
    };
    let mut config = OAuthConfig {
        client_id: context["client_id"].as_str().map(str::to_owned),
        client_secret: context["client_secret"].as_str().map(Secretish::new),
        client_metadata_url: Some(CLIENT_METADATA.to_owned()),
        allow_loopback_http: true,
        ..OAuthConfig::default()
    };
    let mut held: Option<Tokens> = None;
    let mut authorizations = 0;
    loop {
        let connected = match &held {
            None => Connection::connect(spec.clone(), Limits::default()).await,
            Some(tokens) => {
                let source = OAuthSession::new(tokens.clone(), &url, config.clone())?;
                Connection::connect_with_tokens(spec.clone(), Limits::default(), Arc::new(source))
                    .await
            }
        };
        let outcome = match connected {
            Ok(connection) => session(connection, scenario, context).await,
            Err(error) => Err(error),
        };
        match outcome {
            Err(UpstreamError::AuthRequired {
                www_authenticate, ..
            }) if authorizations < AUTHORIZATIONS => {
                authorizations += 1;
                // Step-up keeps what was granted and adds what the challenge asks for.
                if let Some(tokens) = &held {
                    config.scopes = tokens.scopes().to_vec();
                }
                config.challenge = www_authenticate;
                held = Some(consent(&config, &url).await?);
            }
            other => return Ok(other?),
        }
    }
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
