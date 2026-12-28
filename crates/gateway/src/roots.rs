//! Which workspace folder a call targets. Decided once, at admission: a selector becomes the folder's current index in
//! `args.root`, and the folder list it was resolved against travels in the envelope for the host and the approval.

use codemcp_coordinator::{FolderUri, IdentityError, root_id, topology_token};
use codemcp_protocol::{Category, ErrorCode, ExecutionEnvelope, ProtocolError, RootBinding};
use serde_json::{Value, json};

/// The binding of a window's folder list; none when no folder is open.
pub(crate) fn binding(
    env_id: &str,
    folders: &[FolderUri],
) -> Result<Option<RootBinding>, IdentityError> {
    if folders.is_empty() {
        return Ok(None);
    }
    let ids = folders
        .iter()
        .map(|f| root_id(env_id, f))
        .collect::<Result<_, _>>()?;
    let names = folders.iter().map(|f| folder_name(&f.path)).collect();
    Ok(Some(RootBinding {
        topology: topology_token(folders),
        ids,
        names,
    }))
}

fn folder_name(path: &str) -> String {
    path.rsplit(['/', '\\'])
        .find(|s| !s.is_empty())
        .unwrap_or("/")
        .chars()
        .filter(|c| !c.is_control())
        .take(64)
        .collect()
}

/// Adds `rootId` and `rootTopology` to the schema of a tool that takes `root`, and says for a tool with effects what
/// [`resolve`] demands of it.
pub(crate) fn add_selectors(schema: &mut Value, category: Category) {
    let Some(props) = schema.get_mut("properties").and_then(Value::as_object_mut) else {
        return;
    };
    let Some(root) = props.get_mut("root") else {
        return;
    };
    if category.is_effectful() {
        root["description"] = json!(
            "Index of the workspace root. With several folders open, rootId is required, or this with rootTopology."
        );
    }
    props.insert("rootId".into(), json!({"type": "string", "pattern": "^r1:[0-9a-f]{32}$", "description": "Stable id of the workspace root, from workspace_info. Preferred over root."}));
    props.insert("rootTopology".into(), json!({"type": "string", "pattern": "^t1:[0-9a-f]{32}$", "description": "rootTopology from workspace_info; the call is refused when the workspace folders changed since."}));
}

/// Whether a native tool's schema takes a root selector.
pub(crate) fn takes_root(schema: &Value) -> bool {
    schema
        .get("properties")
        .and_then(|p| p.get("rootId"))
        .is_some()
}

/// The memory and plan tools, which keep data in a store: the workspace's, or with `project` one folder's own.
pub(crate) fn is_store_tool(name: &str) -> bool {
    name.starts_with("memory_") || (name.starts_with("plan_") && name != "plan_mode_enter")
}

/// Adds `project` to the schema of a memory or plan tool.
pub(crate) fn add_project(schema: &mut Value) {
    if let Some(props) = schema.get_mut("properties").and_then(Value::as_object_mut) {
        props.insert("project".into(), json!({"type": "string", "pattern": "^r1:[0-9a-f]{32}$", "description": "Optional rootId from workspace_info: use that folder's own store (what it holds when opened alone) instead of the workspace's."}));
    }
}

fn changed(m: &str) -> ProtocolError {
    ProtocolError::new(ErrorCode::WorkspaceChanged, m)
}

/// Refuses a `project` that is not a folder of the window the call is admitted to. The store is named from the matched
/// id, so a caller can never reach the data of a folder that is not open.
pub(crate) fn check_project(
    binding: Option<&RootBinding>,
    args: &Value,
) -> Result<(), ProtocolError> {
    match args.get("project") {
        None => Ok(()),
        Some(p) if binding.is_some_and(|b| b.ids.iter().any(|i| p.as_str() == Some(i))) => Ok(()),
        Some(_) => Err(changed(
            "no open workspace folder has this project id; call workspace_info",
        )),
    }
}

/// Resolves the selectors of a call against the folders of the window it is admitted to, rewriting them to `root`.
pub(crate) fn resolve(
    binding: Option<&RootBinding>,
    category: Category,
    args: &mut Value,
) -> Result<(), ProtocolError> {
    let bad = |m: String| ProtocolError::new(ErrorCode::InvalidRequest, m);
    let Some(o) = args.as_object_mut() else {
        return Ok(());
    };
    let id = o.remove("rootId");
    let topology = o.remove("rootTopology");
    let Some(b) = binding else {
        return if id.is_some() || topology.is_some() {
            Err(changed(
                "the workspace folders are not known; call workspace_info",
            ))
        } else {
            Ok(())
        };
    };
    if let Some(t) = &topology
        && t.as_str() != Some(&b.topology)
    {
        return Err(changed(
            "the workspace folders changed since rootTopology was read; call workspace_info",
        ));
    }
    if let Some(id) = &id {
        let index = id
            .as_str()
            .and_then(|s| b.ids.iter().position(|x| x == s))
            .ok_or_else(|| {
                changed("no open workspace folder has this rootId; call workspace_info")
            })?;
        if o.get("root")
            .is_some_and(|r| r.as_u64() != Some(index as u64))
        {
            return Err(bad(
                "root and rootId name different workspace folders; send only rootId".into(),
            ));
        }
        o.insert("root".to_owned(), json!(index));
        return Ok(());
    }
    // An index read from an older folder list may name another project: a call with effects must say which one it means.
    let fenced = o.contains_key("root") && topology.is_some();
    if b.ids.len() > 1 && category.is_effectful() && !fenced && !o.contains_key("jobId") {
        let list: Vec<String> = b
            .ids
            .iter()
            .zip(&b.names)
            .map(|(i, n)| format!("{n} = {i}"))
            .collect();
        return Err(bad(format!(
            "this workspace has several roots; pass rootId (or root with rootTopology). Roots: {}",
            list.join(", ")
        )));
    }
    Ok(())
}

/// The stable id of the folder a bound call targets.
pub(crate) fn selected_id(env: &ExecutionEnvelope) -> Option<&str> {
    let b = env.roots.as_ref()?;
    let index = env.args.get("root").and_then(Value::as_u64).unwrap_or(0);
    b.ids.get(usize::try_from(index).ok()?).map(String::as_str)
}

/// The approval line naming the targeted folder: the store a `project` call uses, else in a multi-root workspace the
/// folder the call runs in.
pub(crate) fn label(env: &ExecutionEnvelope) -> Option<String> {
    let b = env.roots.as_ref()?;
    if let Some(p) = env.args.get("project").and_then(Value::as_str) {
        let index = b.ids.iter().position(|i| i == p)?;
        return Some(format!(
            "Project: {} ({index}), that folder's own store",
            b.names.get(index)?
        ));
    }
    if b.ids.len() < 2 {
        return None;
    }
    let index = usize::try_from(env.args.get("root").and_then(Value::as_u64).unwrap_or(0)).ok()?;
    Some(format!("Root: {} ({})", b.names.get(index)?, index))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(path: &str) -> FolderUri {
        FolderUri {
            scheme: "file".into(),
            authority: String::new(),
            path: path.into(),
        }
    }

    fn bound(paths: &[&str]) -> RootBinding {
        let folders: Vec<_> = paths.iter().map(|p| folder(p)).collect();
        binding("local", &folders).unwrap().unwrap()
    }

    fn run(b: &RootBinding, category: Category, mut args: Value) -> Result<Value, ProtocolError> {
        resolve(Some(b), category, &mut args).map(|()| args)
    }

    #[test]
    fn a_project_must_be_an_open_folder() {
        let two = bound(&["/w/a", "/w/b"]);
        let only_b = bound(&["/w/b"]);
        let args = json!({"project": two.ids[0]});
        check_project(Some(&two), &args).unwrap();
        check_project(Some(&two), &json!({})).unwrap();
        for binding in [Some(&only_b), None] {
            let e = check_project(binding, &args).unwrap_err();
            assert_eq!(e.code, ErrorCode::WorkspaceChanged);
        }
    }

    #[test]
    fn a_root_id_follows_its_folder_through_a_reorder() {
        let before = bound(&["/w/app", "/w/front", "/w/back"]);
        let after = bound(&["/w/app", "/w/back", "/w/front"]);
        let back = before.ids[2].clone();
        let args = run(
            &after,
            Category::Write,
            json!({"path": "a", "rootId": back}),
        )
        .unwrap();
        assert_eq!(args, json!({"path": "a", "root": 1}));
        let stale = run(
            &after,
            Category::Write,
            json!({"root": 2, "rootTopology": before.topology}),
        );
        assert_eq!(stale.unwrap_err().code, ErrorCode::WorkspaceChanged);
        let gone = bound(&["/w/app", "/w/front"]);
        let removed = run(&gone, Category::Read, json!({"rootId": back}));
        assert_eq!(removed.unwrap_err().code, ErrorCode::WorkspaceChanged);
    }

    #[test]
    fn effects_in_a_multi_root_workspace_need_a_fenced_selector() {
        let two = bound(&["/w/a", "/w/b"]);
        for args in [json!({"path": "x"}), json!({"path": "x", "root": 1})] {
            let e = run(&two, Category::Write, args).unwrap_err();
            assert_eq!(e.code, ErrorCode::InvalidRequest);
        }
        run(
            &two,
            Category::Write,
            json!({"root": 1, "rootTopology": two.topology}),
        )
        .unwrap();
        run(&two, Category::Read, json!({"root": 1})).unwrap();
        run(&two, Category::Control, json!({"jobId": "j"})).unwrap();
        run(&bound(&["/w/a"]), Category::Write, json!({"path": "x"})).unwrap();
        let conflict = run(
            &two,
            Category::Read,
            json!({"root": 0, "rootId": two.ids[1]}),
        );
        assert_eq!(conflict.unwrap_err().code, ErrorCode::InvalidRequest);
        let mut args = json!({"rootId": two.ids[0]});
        assert_eq!(
            resolve(None, Category::Read, &mut args).unwrap_err().code,
            ErrorCode::WorkspaceChanged
        );
    }
}
