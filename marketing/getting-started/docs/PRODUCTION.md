# Production notes

Verified on **2026-12-29** against **CodeMCP 0.6.0**. Provider facts come from official documentation read that day, not from a live
account. The full evidence with sources and quotes is in [`research/`](research/): [providers](research/providers.md),
[routes and authentication](research/routes-auth.md), [permissions and tools](research/permissions-tools.md), [captures](research/capture.md).
[Claims](research/claims.md) lists every sentence of the film with its evidence.

## Which client with which connection

| Client and plan | Connection | You supply | Sign-in | What it may do | Address | Limits |
|---|---|---|---|---|---|---|
| **Claude, web, any plan including Free** (main route) | OAuth over CodeMCP's OAuth Quick session | nothing | OAuth, approved in VS Code | what you tick, up to all five | new on every start | Free: one custom connector, usage limits. A new address means adding the connector again |
| ChatGPT, web: Business, Enterprise, Edu | OpenAI Secure MCP Tunnel | tunnel ID, restricted runtime API key | by OpenAI; no CodeMCP consent page | all five categories; the permission mode decides | no URL, stable tunnel ID | OpenAI's pages disagree about Plus and Pro. Free and Go are not listed. No tunnel price is published |
| ChatGPT (plans as above) or another hosted MCP client | OAuth over CodeMCP's OAuth Quick session, entered as the server URL | nothing | OAuth, approved in VS Code | what you tick, up to all five | new on every start | documented field by field in providers.md 9.1, not run live |
| Claude, ChatGPT (plans as above) or another hosted MCP client | Cloudflare Named, "Who may call" = OAuth | Cloudflare account, own domain, tunnel token | OAuth, approved in VS Code | what you tick, up to all five | stable | Cloudflare Access mode does not fit these clients |
| Client with an API key or header field | Cloudflare Quick, Bearer | CodeMCP Bearer token | Bearer | what the token is granted | new on every start | without a domain |
| Client on the same computer, for example an app with a local LLM | Local MCP | CodeMCP Bearer token | Bearer, as a key field or a JSON header | the token's permissions | this computer only; the port changes on every start | hosted chats cannot reach it; the model must support tools |

**Is there a free route?** On paper, yes: Claude Free with one custom connector and CodeMCP's OAuth Quick session needs no paid plan, domain
or Cloudflare account, and no source limits it to reading. Nobody has run the whole chain live for this film, so the film says only what the
documentation says ("Free plan: currently one custom connector") and never "free vibe coding".

## Choices

- **Main route: Claude with OAuth on the temporary address.** It is the only documented route that a viewer without a paid plan or a domain
  can follow, and it can write. The film says that the address changes and offers the permanent one.
- **First grant Read, then a second connection with Read, Write and Execute.** CodeMCP has no edit button on a grant.
- **The tour of the five permissions uses a separate practice client** with all five, because the feature needs only three. It runs in a second
  VS Code window on the folder `task-board-practice`. Claude's grant belongs to `task-board`: it rests meanwhile and works again after "Activate here" there.
- **The permanent address comes after the build.** A Named Tunnel in OAuth mode takes over from the temporary address and ends its grants.
- **No voice.** The owner asked for picture, on-screen type, music and effects only. Captions carry the same instructions.

## Real and redrawn

Every interface is drawn in code. The film contains no screenshot or recording.

| Evidence | On screen |
|---|---|
| **Verified live** with a provider account | nothing |
| **Demonstrated locally** | The task board, its edits and its tests. `demo/record.mjs` replays the requests against the real extension and writes the answers to `demo/recorded/transcript.json` |
| **Reconstructed from source** | VS Code and CodeMCP pages, approvals and consent: labels, order, defaults and rules of 0.6.0, simplified |
| **Reconstructed from documentation** | Claude, ChatGPT, OpenAI Platform, Cloudflare dashboard and other client windows |
| **Assumed** | "No authentication" as the choice for CodeMCP's tunnel in ChatGPT; what Claude asks for on the consent page; the assistant's sentences, written for the film |
| **Fixtures** | Addresses, tunnel ID, keys, tokens and codes |

## Not verified

- No live connection with a Claude, ChatGPT, OpenAI Platform or Cloudflare account. How those products word tool calls, refusals and their
  own confirmations is not known; some of them ask for a confirmation of their own before a tool runs.
- Which permissions Claude or ChatGPT request on the consent page. The film shows a client that asks for more, and
  a person who clears everything but Read.
- CodeMCP over SSH and in Dev Containers. The project supports both but has tested only WSL among the remote hosts.
- What the film leaves out: VS Code asks whether to trust the publisher when an extension is installed for the first time. Say so in the
  video description.
- ChatGPT plan limits: the film states none, on the owner's experience that every plan can add a custom MCP server. OpenAI's documentation
  names only Business, Enterprise and Edu for full MCP support.
- Provider labels and plans change. Check the sources in `research/providers.md` before publishing.
