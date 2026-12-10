---
title: Workspace status
summary: What this workspace host can do right now (trust, native features, eval runtimes), rendered when read
template: true
tools:
  - workspace_info
  - eval_status
guides:
  - index
---
# Workspace status

Rendered at the moment you read it, from facts the workspace host reports about itself. It grants nothing: `tools/list` shows the tools your credential may call, and every call is still checked by the gateway. Use `workspace_info` for roots and versions and `eval_status` for runtime versions and limits.

- Location: {{ location }}
- Workspace trust: {% if trusted %}trusted{% else %}NOT trusted. Only `workspace_info` works until the person trusts the workspace.{% endif %}
- Native module: {% if nativeLoaded %}loaded{% else %}not loaded. Features that need it are listed as unavailable below.{% endif %}
- Stored long output (`artifact_read`): {% if artifacts %}available{% else %}unavailable. Long command output stays truncated.{% endif %}
- Python runtime for `eval` (`py`): {{ python }}{% if pythonReady %}{% else %}. `eval` with `py` fails with `UnsupportedCapability` until it is ready.{% endif %}
- Bun runtime for `eval` (`js`, `ts`): {{ bun }}{% if bunReady %}{% else %}. `eval` with `js` or `ts` fails with `UnsupportedCapability` until it is ready.{% endif %}

## Features of this host

{% for f in features %}- {{ f }}
{% endfor %}{% if problems %}
## Not fully available

{% for p in problems %}- {{ p }}
{% endfor %}
Calling a tool that needs an unavailable feature fails with `UnsupportedCapability` and a short reason; nothing is installed or downloaded by reading this page.
{% endif %}
