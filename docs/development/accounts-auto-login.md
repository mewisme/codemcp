# Automatic sign-in of an account

**Language:** English · [Tiếng Việt](../vi/development/accounts-auto-login.md).

An account (`chatgpt-web`, `claude-web`, `gemini-web`) is normally signed in by you, in a visible window (**Sign in**). The gateway also has an
owner-only operation that signs an account in without you, for a provider that has been reviewed for it. This page is the contract between the
gateway and the extension. **No provider is reviewed today**, so `accounts.autoLogin` refuses every account; the machinery exists, is tested
against a scripted fake provider and is ready for the day a provider offers a credential form that may be filled.

## Why none of the three is offered

`accounts.list` shows, per account, `autoLogin: {supported: false, reason}`. The reasons are the limits of each provider, not an implementation gap:

| Account | Why CodeMCP does not automate it |
| --- | --- |
| `chatgpt-web` | the sign-in is protected by human-verification challenges and second-factor or passkey prompts, and the account's terms do not allow automated access |
| `claude-web` | Claude signs in with an emailed link or code or with a Google account: there is no credential form CodeMCP may fill |
| `gemini-web` | Google accounts block sign-in from automated browsers and can ask for a second factor or a passkey at any time |

A provider's terms and human-action gates (`unattendedGrade`, the managed backend's acknowledgement) are never overridden by this feature: a
browser that can type does not make an automated use allowed.

## The contract

All requests are owner-only (a window of the editor), never an MCP tool.

### `accounts.autoLogin` (editor → gateway)

Request `{provider}`. The extension sends it only for an account whose automatic sign-in the person turned on.

Reply: the account as `accounts.list` describes it, plus `autoLogin`:

| `autoLogin.state` | Meaning |
| --- | --- |
| `signed_in` | the form was filled and the site's own read-only sign-in script then proved a signed-in page (`status: connected_verified`) |
| `needs_user_action` with `action` = `mfa`, `passkey`, `captcha`, `challenge`, `credentials_rejected` or `unrecognized_page` | a person has to continue with **Sign in**; the account's `lastErrorCode` is `needs_user_action:<action>` |

Errors: `UnsupportedCapability` with a reason when the account has no reviewed flow, the Camoufox browser is not the backend, a sign-in tab is already open,
reading the page for verification is off, or the credentials were not available or declined.

### `accounts.credentials.get` (gateway → the window that asked)

Request `{provider}`. Reply one of:

```json
{"status": "provided", "username": "…", "password": "…"}
{"status": "unavailable"}
{"status": "declined"}
```

The extension answers from VS Code SecretStorage. It answers `unavailable` when nothing is stored or the feature is off for that account, and
`declined` when the person refuses this use. The gateway asks at each use and keeps nothing.

## Rules the gateway keeps

- **Credentials live only for one use.** They come from the window, are typed with real input events into the provider's form and are dropped
  (overwritten) when the flow ends. They are never in a script, an argument, an MCP payload, a model message, the trace, a log, an error text,
  `accounts.json`, a setting or the reply. `Credentials` and `Secret` print as `Secret(..)`.
- **Camoufox, the account's own profile.** It runs in the account's durable `managed-agent` profile and follows the profile's window preference, so it may run
  headless. When Camoufox is not the browser backend it refuses; nothing else is started.
- **A person is never bypassed.** A second factor, passkey, CAPTCHA or any other challenge, rejected credentials and an unrecognised page end the attempt
  with `needs_user_action` and the browser closed. Nothing is solved, retried with other data or worked around.
- **Verification is the manual one.** A form that "worked" counts only when the site adapter's sign-in script says so.

## Adding a provider

Review the provider's terms and its sign-in pages, write a `FormFlow` (selectors of the steps and the markers of challenge pages; see
`crates/gateway/src/accounts/auto.rs`), register it with `Accounts::register_login_flow` and change `unsupported_reason`. The flow is data: it has no
access to anything but the page and the credentials of this use.

## Tests

`crates/gateway/tests/accounts_auto_login.rs` runs the real gateway and the real Camoufox browser against a scripted fake provider with a window double
that answers `accounts.credentials.get`: success, second factor, CAPTCHA, rejected password, missing and declined credentials, no credential in any
file the gateway wrote, and no browser opened for a refused request. The fake proves the machinery; it proves nothing about a real provider.
