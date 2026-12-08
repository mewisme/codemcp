# ADR-0012 — No OS sandbox claim

Status: accepted.

**Decision.** Workspace Trust, URI containment and approvals are policy, **not isolation**. Terminal commands and
native code run with the user's OS permissions and can read/write outside the workspace; remote process termination
is best effort and never claimed. A future sandbox backend would need its own proof. UI, docs and errors state this.
