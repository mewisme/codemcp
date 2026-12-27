//! The owner's requests about model APIs: endpoints, credentials, discovery, routing. Window-only; none of them
//! is an MCP tool, and none of them ever returns a credential.

use super::cache::CACHE_TTL;
use super::endpoints::{EndpointDef, FamilyId, PolicyDef, TemplateDef};
use super::secrets::{Destination, check_secret};
use super::state::{EndpointError, ModelEndpoints, Write, class_name};
use codemcp_llm_api::ApiError;
use codemcp_protocol::{ErrorCode, ProtocolError};
use serde_json::{Value, json};

/// The methods answered here.
pub(super) const METHODS: &[&str] = &[
    "model.endpoint.list",
    "model.endpoint.upsert",
    "model.endpoint.removePreview",
    "model.endpoint.remove",
    "model.template.upsert",
    "model.template.remove",
    "model.endpoint.setCredential",
    "model.endpoint.clearCredential",
    "model.endpoint.setHeader",
    "model.endpoint.clearHeader",
    "model.endpoint.test",
    "model.endpoint.discover",
    "model.routing.set",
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
        EndpointError::Conflict => ProtocolError::new(
            ErrorCode::Conflict,
            "the routing changed since it was loaded",
        ),
        EndpointError::Moved => ProtocolError::new(
            ErrorCode::Conflict,
            "the address or protocol of the profile changed since the secret was entered",
        ),
        EndpointError::Stale => ProtocolError::new(
            ErrorCode::Conflict,
            "the definition changed since it was loaded",
        ),
        EndpointError::Unavailable(f) => ProtocolError::new(
            ErrorCode::Conflict,
            format!("the model API settings are not used and cannot be changed: {f}"),
        ),
    }
}

fn expected_revision(p: &Value) -> Result<Option<&str>, ProtocolError> {
    match p.get("expectedRevision") {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_str()
            .map(Some)
            .ok_or_else(|| invalid("expectedRevision must be a string")),
    }
}

/// An upsert either creates, or replaces the definition with the revision it names.
fn write_of(p: &Value) -> Result<Write<'_>, ProtocolError> {
    let create = p.get("create").and_then(Value::as_bool).unwrap_or(false);
    match (create, expected_revision(p)?) {
        (true, None) => Ok(Write::Create),
        (false, Some(seen)) => Ok(Write::Replace(seen)),
        (true, Some(_)) => Err(invalid("a new definition has no expectedRevision")),
        (false, None) => Err(invalid(
            "expectedRevision is required to change an existing definition",
        )),
    }
}

/// Where the owner saw the profile send when they typed the secret.
fn typed_for(p: &Value) -> Result<Destination, ProtocolError> {
    let family: FamilyId = serde_json::from_value(Value::from(arg(p, "family")?))
        .map_err(|_| invalid("family is not a known protocol"))?;
    Ok(Destination {
        url: arg(p, "baseUrl")?.to_owned(),
        family,
    })
}

fn failure_json(e: &ApiError) -> Value {
    json!({"ok": false, "errorClass": class_name(&e.class), "message": e.message})
}

/// `model.endpoint.list`'s answer, also the answer of every change. Nobody is contacted: an open page asks for it again
/// and again.
fn list_view(e: &ModelEndpoints) -> Value {
    let doc = e.doc();
    json!({
        "endpoints": e.endpoints_view(),
        "templates": e.templates_view(),
        "policy": serde_json::to_value(&doc.policy).unwrap_or(Value::Null),
        "routing": e.routing_view(),
        "cacheTtlMs": u64::try_from(CACHE_TTL.as_millis()).unwrap_or(u64::MAX),
        "fault": e.fault().map(|f| f.code()),
    })
}

/// Runs one owner request.
pub(super) async fn owner(
    e: &ModelEndpoints,
    method: &str,
    p: &Value,
) -> Result<Value, ProtocolError> {
    match method {
        "model.endpoint.list" => {
            only(p, &[])?;
            Ok(list_view(e))
        }
        "model.endpoint.upsert" => {
            only(p, &["endpoint", "create", "templateId", "expectedRevision"])?;
            let write = write_of(p)?;
            let template = p.get("templateId").and_then(Value::as_str);
            let def: EndpointDef = serde_json::from_value(
                p.get("endpoint")
                    .cloned()
                    .ok_or_else(|| invalid("endpoint is required"))?,
            )
            .map_err(|err| invalid(format!("the endpoint is not valid: {err}")))?;
            e.upsert(def, write, template).map_err(changed)?;
            e.refresh_stale();
            Ok(list_view(e))
        }
        "model.endpoint.removePreview" => {
            only(p, &["id"])?;
            e.removal_preview(arg(p, "id")?).map_err(changed)
        }
        "model.template.upsert" => {
            only(p, &["template", "create", "expectedRevision"])?;
            let write = write_of(p)?;
            let template: TemplateDef = serde_json::from_value(
                p.get("template")
                    .cloned()
                    .ok_or_else(|| invalid("template is required"))?,
            )
            .map_err(|err| invalid(format!("the gateway is not valid: {err}")))?;
            e.upsert_template(template, write).map_err(changed)?;
            Ok(list_view(e))
        }
        "model.template.remove" => {
            only(p, &["id", "expectedRevision"])?;
            e.remove_template(arg(p, "id")?, expected_revision(p)?)
                .map_err(changed)?;
            Ok(list_view(e))
        }
        "model.endpoint.remove" => {
            only(p, &["id", "expectedRevision", "expectedRoutingRevision"])?;
            let routing = match p.get("expectedRoutingRevision") {
                None | Some(Value::Null) => None,
                Some(v) => Some(
                    v.as_u64()
                        .ok_or_else(|| invalid("expectedRoutingRevision must be a number"))?,
                ),
            };
            e.remove(arg(p, "id")?, expected_revision(p)?, routing)
                .map_err(changed)?;
            Ok(list_view(e))
        }
        "model.endpoint.setCredential" => {
            only(p, &["endpoint", "account", "secret", "family", "baseUrl"])?;
            let key = check_secret(arg(p, "secret")?).map_err(invalid)?;
            e.set_credential(arg(p, "endpoint")?, arg(p, "account")?, typed_for(p)?, key)
                .map_err(changed)?;
            Ok(list_view(e))
        }
        "model.endpoint.clearCredential" => {
            only(p, &["endpoint", "account"])?;
            e.clear_credential(arg(p, "endpoint")?, arg(p, "account")?)
                .map_err(changed)?;
            Ok(list_view(e))
        }
        "model.endpoint.setHeader" => {
            only(p, &["endpoint", "name", "value", "family", "baseUrl"])?;
            let value = check_secret(arg(p, "value")?).map_err(invalid)?;
            e.set_header(arg(p, "endpoint")?, arg(p, "name")?, typed_for(p)?, value)
                .map_err(changed)?;
            Ok(list_view(e))
        }
        "model.endpoint.clearHeader" => {
            only(p, &["endpoint", "name"])?;
            e.clear_header(arg(p, "endpoint")?, arg(p, "name")?)
                .map_err(changed)?;
            Ok(list_view(e))
        }
        "model.endpoint.test" => {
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
        "model.endpoint.discover" => {
            only(p, &["endpoint", "account"])?;
            let id = arg(p, "endpoint")?;
            let account = p.get("account").and_then(Value::as_str);
            let outcomes = e.discover(id, account).await.map_err(changed)?;
            let ok = outcomes.iter().any(|(_, o)| o.is_ok());
            let failed = outcomes.iter().find_map(|(_, o)| o.as_ref().err());
            let accounts: Vec<Value> = outcomes
                .iter()
                .map(|(label, outcome)| {
                    let mut v = match outcome {
                        Ok(n) => json!({"ok": true, "modelCount": n}),
                        Err(err) => failure_json(err),
                    };
                    v["label"] = json!(label);
                    v
                })
                .collect();
            let mut out = match failed {
                Some(err) if !ok => failure_json(err),
                _ => json!({"ok": ok}),
            };
            out["models"] = e
                .endpoints_view()
                .into_iter()
                .find(|v| v["id"] == id)
                .map_or(Value::Null, |v| v["models"].clone());
            out["accounts"] = accounts.into();
            Ok(out)
        }
        "model.routing.set" => {
            only(p, &["workloads", "defaultEffort", "revision"])?;
            let mut body = p.clone();
            let revision = match body.as_object_mut().and_then(|o| o.remove("revision")) {
                None | Some(Value::Null) => None,
                Some(v) => Some(
                    v.as_u64()
                        .ok_or_else(|| invalid("revision must be a number"))?,
                ),
            };
            let policy: PolicyDef = serde_json::from_value(body)
                .map_err(|err| invalid(format!("the routing is not valid: {err}")))?;
            e.set_policy(policy, revision).map_err(changed)?;
            Ok(list_view(e))
        }
        _ => Err(ProtocolError::new(
            ErrorCode::UnknownMethod,
            "unknown method",
        )),
    }
}
