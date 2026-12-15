//! The owner's requests of the model-API backend: endpoints, credentials, discovery, routing. Window-only; none of them
//! is an MCP tool, and none of them ever returns a credential.

use super::NativeBackend;
use super::endpoints::{EndpointDef, PolicyDef};
use super::secrets::check_secret;
use super::state::{EndpointError, class_name};
use codemcp_llm_api::ApiError;
use codemcp_protocol::{ErrorCode, ProtocolError};
use serde_json::{Value, json};

/// The methods this backend answers.
pub(super) const METHODS: &[&str] = &[
    "managed.endpoint.list",
    "managed.endpoint.upsert",
    "managed.endpoint.remove",
    "managed.endpoint.setCredential",
    "managed.endpoint.clearCredential",
    "managed.endpoint.setHeader",
    "managed.endpoint.clearHeader",
    "managed.endpoint.test",
    "managed.endpoint.discover",
    "managed.routing.set",
];

fn invalid(m: impl Into<String>) -> ProtocolError {
    ProtocolError::new(ErrorCode::InvalidRequest, m)
}

fn arg<'a>(p: &'a Value, key: &str) -> Result<&'a str, ProtocolError> {
    p.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(format!("{key} is required")))
}

fn only(p: &Value, keys: &[&str]) -> Result<(), ProtocolError> {
    let obj = p
        .as_object()
        .ok_or_else(|| invalid("the request must be an object"))?;
    if obj.keys().any(|k| !keys.contains(&k.as_str())) {
        return Err(invalid("unknown field"));
    }
    Ok(())
}

fn changed(e: EndpointError) -> ProtocolError {
    match e {
        EndpointError::Invalid(m) => invalid(m),
        EndpointError::Storage => ProtocolError::new(
            ErrorCode::Internal,
            "the endpoint settings could not be saved",
        ),
    }
}

fn failure_json(e: &ApiError) -> Value {
    json!({"ok": false, "errorClass": class_name(&e.class), "message": e.message})
}

impl NativeBackend {
    /// `managed.endpoint.list`'s answer, also the answer of every change.
    pub(super) fn list_view(&self) -> Value {
        let cfg = self.settings();
        let doc = self.endpoints.doc();
        json!({
            "endpoints": self.endpoints.endpoints_view(),
            "policy": serde_json::to_value(&doc.policy).unwrap_or(Value::Null),
            "scopeCeiling": cfg.scope_ceiling.iter().map(|c| c.as_str()).collect::<Vec<_>>(),
            "enabled": cfg.enabled,
            "budget": cfg.budget.to_json(),
        })
    }

    /// Runs one owner request.
    pub(super) async fn owner(&self, method: &str, p: &Value) -> Result<Value, ProtocolError> {
        let e = &self.endpoints;
        match method {
            "managed.endpoint.list" => {
                only(p, &[])?;
                Ok(self.list_view())
            }
            "managed.endpoint.upsert" => {
                only(p, &["endpoint"])?;
                let def: EndpointDef = serde_json::from_value(
                    p.get("endpoint")
                        .cloned()
                        .ok_or_else(|| invalid("endpoint is required"))?,
                )
                .map_err(|err| invalid(format!("the endpoint is not valid: {err}")))?;
                e.upsert(def).map_err(changed)?;
                Ok(self.list_view())
            }
            "managed.endpoint.remove" => {
                only(p, &["id"])?;
                e.remove(arg(p, "id")?).map_err(changed)?;
                Ok(self.list_view())
            }
            "managed.endpoint.setCredential" => {
                only(p, &["endpoint", "account", "secret"])?;
                let key = check_secret(arg(p, "secret")?).map_err(invalid)?;
                e.set_credential(arg(p, "endpoint")?, arg(p, "account")?, key)
                    .map_err(changed)?;
                Ok(self.list_view())
            }
            "managed.endpoint.clearCredential" => {
                only(p, &["endpoint", "account"])?;
                e.clear_credential(arg(p, "endpoint")?, arg(p, "account")?)
                    .map_err(changed)?;
                Ok(self.list_view())
            }
            "managed.endpoint.setHeader" => {
                only(p, &["endpoint", "name", "value"])?;
                let value = check_secret(arg(p, "value")?).map_err(invalid)?;
                e.set_header(arg(p, "endpoint")?, arg(p, "name")?, value)
                    .map_err(changed)?;
                Ok(self.list_view())
            }
            "managed.endpoint.clearHeader" => {
                only(p, &["endpoint", "name"])?;
                e.clear_header(arg(p, "endpoint")?, arg(p, "name")?)
                    .map_err(changed)?;
                Ok(self.list_view())
            }
            "managed.endpoint.test" => {
                only(p, &["endpoint", "account"])?;
                let account = p.get("account").and_then(Value::as_str);
                Ok(
                    match e
                        .test(arg(p, "endpoint")?, account)
                        .await
                        .map_err(changed)?
                    {
                        Ok(n) => json!({"ok": true, "modelCount": n}),
                        Err(err) => failure_json(&err),
                    },
                )
            }
            "managed.endpoint.discover" => {
                only(p, &["endpoint"])?;
                let id = arg(p, "endpoint")?;
                match e.discover(id).await.map_err(changed)? {
                    Ok(()) => {
                        let models = self
                            .endpoints
                            .endpoints_view()
                            .into_iter()
                            .find(|v| v["id"] == id)
                            .map_or(Value::Null, |v| v["models"].clone());
                        Ok(json!({"ok": true, "models": models}))
                    }
                    Err(err) => Ok(failure_json(&err)),
                }
            }
            "managed.routing.set" => {
                only(p, &["workloads", "defaultEffort"])?;
                let policy: PolicyDef = serde_json::from_value(p.clone())
                    .map_err(|err| invalid(format!("the routing is not valid: {err}")))?;
                e.set_policy(policy).map_err(changed)?;
                Ok(self.list_view())
            }
            _ => Err(ProtocolError::new(
                ErrorCode::UnknownMethod,
                "unknown method",
            )),
        }
    }
}
