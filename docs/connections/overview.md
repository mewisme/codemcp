# Connections

**Language:** English · [Tiếng Việt](../vi/connections/overview.md).

CodeMCP has no always-on listener. Each transport below is off until you enable it, and all of them reach the same gateway
dispatcher, so the same binding, permission mode, approval and audit rules apply to every call.

| Transport | Direction | Authentication | Intended use | Details |
| --- | --- | --- | --- | --- |
| Local HTTP | loopback only | per-run system token or a [managed token](local-http.md#bearer-tokens) (can be [turned off](oauth.md#authentication-methods)) | MCP clients on the same machine | [Local HTTP](local-http.md) |
| OpenAI Secure MCP Tunnel | outbound only | your OpenAI API key (secret storage) and tunnel ID | OpenAI clients | [OpenAI tunnel](openai-tunnel.md) |
| Cloudflare Named Tunnel | public hostname | Cloudflare Access JWT checked by the gateway plus a caller allow-list, or (`authMode: oauth`) OAuth and Bearer tokens granted to it | your own hosted clients | [Cloudflare](cloudflare.md) |
| Cloudflare Quick Tunnel | random public URL | Bearer token, with the permissions it is granted | temporary address (use a Named Tunnel for a fixed one); a separate Quick Tunnel also carries OAuth when no Named Tunnel does | [Cloudflare](cloudflare.md), [OAuth](oauth.md) |

**Copy URL** on the Connections page (its Overview list and each transport's tab) copies the `/mcp` URL of Local MCP, Named, Quick or the OAuth Quick
session (the OpenAI tunnel has no URL to copy). When nothing usable can be copied, the button says why. The Local MCP tab
also has **Copy connection**, which copies the client configuration including its bearer token and asks first.

OAuth 2.1 for hosted clients such as ChatGPT or Claude is described in [OAuth](oauth.md): consent happens in the editor, grants are
scoped by tool category and can be revoked at any time.

Secrets are entered through native prompts and stored in the editor's secret storage, never in settings, logs or diagnostics
([storage](../reference/storage.md)). Settings and environment variables are listed in the
[configuration reference](../reference/configuration.md). Calls through any tunnel are limited to the tool categories you expose
for it; see [tools](../reference/tools.md) and [security](../concepts/security.md).
