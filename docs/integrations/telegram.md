# Telegram

<p align="center"><strong>Language:</strong> English · <a href="../vi/integrations/telegram.md">Tiếng Việt</a></p>

Telegram is a **private, one-to-one chat** with your own bot. It tells you what CodeMCP is doing and lets you read a few safe facts while you are away from the editor. It is managed entirely from **VS Code → CodeMCP Control Center → Integrations → Telegram**. It is off by default.

Telegram is not an MCP transport. It does not run tools, it cannot change any setting, and it has no public endpoint: the gateway only makes outbound HTTPS calls to the Telegram Bot API (long polling).

## What it is and is not

| It is | It is not |
| --- | --- |
| A private chat between one Telegram account and your bot | A group, channel, supergroup, business chat or inline bot (these are ignored without a reply) |
| Notifications built from real gateway events | A CI or release hook (CodeMCP has no such event source) |
| A button-driven control center: `/menu` opens one message that you navigate by tapping, with monitoring (`/status`, `/workspace`, `/subagents`, `/operations`, `/recent`, `/logs`, `/usage`, `/connections`, `/permissions`, `/browser`) and, for accounts you allow, decisions and controls (approve or deny tool calls, stop work, release or switch the workspace, test or close the browser) | A remote shell, a way to run a tool, a place to change the permission mode, settings, roles or the token, or a place to sign in |
| Paired by you, in VS Code, with one code | Paired by scanning a QR code alone |

Telegram bot chats are **not end-to-end encrypted**: Telegram's servers can read what the bot sends. By default CodeMCP sends short metadata summaries only (a tool name, a state, a count). Two opt-in capabilities send more, and only to accounts you give them to: **Decide approvals** sends the exact request being approved (the command, the path and the text that would be written, as the approval page shows it), and **Call history** sends the input, output and error of recorded calls with secrets masked when they were recorded. Nothing ever sends the pairing code, the bot token, a bearer token, an address or a cookie.

## Set up the bot

1. In Telegram open [@BotFather](https://t.me/BotFather), send `/newbot` and follow the prompts. Copy the token it gives you.
2. In VS Code open **CodeMCP → Integrations → Telegram → Overview** and choose **Configure token**. Paste the token. It is stored in VS Code's SecretStorage and held in memory by the gateway. It is never written to a setting, database, log or the trace.
3. Switch **Enable** on. The status goes `Starting` and then `Connected as @yourbot` once Telegram confirmed the token. A saved token alone never shows as connected.

If the bot already has a webhook (set by another tool) the page shows a conflict. Use **Remove webhook** only if you want CodeMCP to take the bot over; CodeMCP never removes a webhook by itself.

## Language of the bot

The bot answers and notifies in **English or Vietnamese**. The first time the extension links to the gateway it takes the language of CodeMCP itself (the `codemcp.language` setting, or the editor language when that is `auto`); after that the choice is yours. Change it in **Telegram → Overview → Bot language**. It applies to every account and to replies, button labels and notifications, and the editor never overrides it again. Until a language was set, the bot uses the language Telegram reports for the person.

## Pair an account

Pairing uses **one code**. There is no second PIN.

1. Open **Pairing** and choose **Generate code**. The page shows a QR code, the code, **Copy Code**, **Copy Link** and **Open Telegram**. The code is valid for five minutes and works once.
2. On the phone or desktop Telegram, open the link (or scan the QR code) and press **Start**. Or send `/start <code>` or `/code <code>` to the bot. Scanning alone sends nothing: Telegram requires you to press Start.
3. The request appears in VS Code as a **pending** request with the Telegram name, `@username`, numeric user id and private chat id, and a review page opens. Nothing is paired yet.
4. Press **Approve** or **Deny** in VS Code.
   * **Approve** pairs that account, consumes the code for everyone and invalidates every other waiting request. Every newly approved account starts with the `viewer` role.
   * **Deny** rejects only that Telegram user for that code. It is not a ban: other people may still use the code, and after you generate a new code the same person may ask again.
5. Closing the review page, letting the code expire, or having no VS Code window never approves anything. The request stays pending until it expires, and you can reopen it from the Pairing page.

What Telegram does not tell CodeMCP: the device model, operating system, IP address or which of the person's devices sent the message. The review page says **Not available from Telegram** rather than guessing. The same Telegram account on a phone and a desktop is one identity.

## Accounts, roles and permissions

**Accounts** lists paired accounts. You can change the role, switch an account off and on, or **Revoke** it. Disabling or revoking applies to the very next message and to anything already queued.

| Role | Highest it can reach |
| --- | --- |
| `viewer` | help, status, workspace, subagents, operations |
| `operator` | plus the opt-in approvals list, recent calls, usage, connection states, permission mode, browser, stop and cancel a subagent run |
| `owner` | plus diagnostics (`/health`), the paired-accounts list (`/accounts`), call history (`/logs`), deciding approvals, and releasing the workspace or switching to another open one |

A command runs only if **all** of these hold: Telegram is enabled and the bot is verified, the chat is private and the sender is the chat's user, the account is paired and enabled for this bot, the feature is switched on globally, the role allows it, and the account's own permission allows it. Nothing outside the list can be enabled: **Features** shows unsupported items (`/execute`, starting a subagent run) as unavailable with the reason.

| Command | What it shows | Default |
| --- | --- | --- |
| `/menu` (and `/start`) | The home screen: a one-line summary and a button for everything you may use | on |
| `/help`, `/help <command>` | The commands you may use, and how each one works | on |
| `/status` | Gateway version, whether a workspace is active, window count, running operations, subagent runs, waiting approvals | on |
| `/workspace` | Short, path-free workspace name, activation number and editor windows | on |
| `/subagents` | Subagent runs (paged); tap one for its state and age | on |
| `/operations` | Counts and one-line rows of running work | on |
| `/me` | Your role and exactly what this chat may do; a button copies your Telegram ID | on |
| `/notify`, `/mute` | What you are subscribed to; pause for 1 h or 8 h, or resume. A pause does not hold back security notices | on |
| `/ping` | Whether the gateway answers and how many editor windows are connected | on |
| `/approvals` | Which tool calls are waiting for a decision. With *Decide approvals*, each request is also sent as its own messages (see below) | off, operator |
| `/logs`, `/activity` | Call history, newest first. Open a call for its metadata, then read its input, output or error a page at a time, with secrets masked and colour codes removed | off, owner |
| `/permissions` | The permission mode and what it does per kind of work, plus the number of session grants. It is **never** changed from Telegram | off, operator |
| `/browser` | Browser backends, sessions, and with *Test and close browser*: test the backend, close every session (asks first) | off, operator |
| `/recent` | The latest tool calls: name, outcome, duration. Never arguments, paths or output | off, operator |
| `/usage` | Calls in the last hour and day, failures, top tools | off, operator |
| `/connections` | State of local HTTP, tunnels, OAuth and subagents. Never addresses or keys | off, operator |
| `/health` | Bot connection, message queue, pairing requests, tool-call failures | off, owner |
| `/accounts` | Who is paired and with which role (read only) | off, owner |
| `/stop` | Lists stoppable operations (and, with *Cancel a subagent run*, active subagent runs) behind single-use buttons; tapping one asks for confirmation, and only the confirmation stops it | off, operator, needs confirmation |

On `/workspace`, an owner with *Release the active workspace* also sees **Release** and **Stop work and release**; both ask first, and a workspace with work that cannot be stopped refuses the release.

An owner with *Switch to another open workspace* sees the open VS Code windows there, by workspace name, and can make one of them the active workspace. It asks first and shows when a client last made a call. It is refused, with the reason, while anything runs or waits for an approval. Only windows that are already open can be chosen. See [what connected clients notice](../guides/permissions-and-operations.md#waiting-for-an-approval).

An account that may decide approvals also gets the request to move a connection to the active workspace: client, permissions, from and to, with **Move it** and **Deny**.

Telegram commands never edit settings, roles, the permission mode, what you are subscribed to, or the token. What a person can change from the chat is their own **pause** of non-security notifications and the controls above, each behind its own capability that is read again when the button is tapped. `/settings` only explains that the rest lives in VS Code.

### Deciding approvals from Telegram

With the opt-in **Decide approvals** capability (owner only, off by default), an approval that is waiting also arrives in the chat: one message with the tool and who asked, the exact summary lines, the exact text the editor would show (a command, file content, code), its size and the first characters of its SHA-256, then a message with **Allow once**, **Allow for the session** (only when the editor offers it for that call) and **Deny**. The first answer wins, in Telegram or in VS Code; the other one is taken down.

* The request is shown **completely or not allowed here**. A request that carries a stored edit proposal or commit plan, a preview that is too big to send, or text that would take more than six messages can only be denied from Telegram and is allowed in VS Code. Control and bidirectional characters are written out as `\u{…}`.
* A button works only for an account the request was sent to, only while the request is waiting, and only while the account still holds the capability. A forged button is refused.
* A request is **not** sent to an account that has the event *approval is waiting* off, has notifications muted or paused, or is in its quiet hours when the request opens. It is not sent later either: answer it in VS Code.
* When Telegram limits how fast the bot may send, the request is sent after the wait Telegram asks for, as long as it is still open. If the message with the buttons cannot be sent at all, the chat gets the ordinary notice that an approval is waiting, and you decide in VS Code.
* If the gateway restarts while a request is waiting, its message is replaced once the bot is connected again: the request was not decided, and the buttons are gone. CodeMCP keeps only where that message is, never what the request contains.
* The decision goes through the same pipeline as one made in the window: the permission mode is checked again, a session grant is recorded the same way, and the call is audited.
* If no VS Code window is connected, there is no workspace and so no approval to decide.

### How the chat behaves

* **One message that you navigate.** `/menu` sends a home screen. Tapping a button *edits that same message* into the next screen, with **Refresh**, **Menu** and (on monitoring screens) **Live** underneath. Notifications are separate messages; their shortcut buttons open a screen as a new message so the notification stays.
* **Live view.** **Live** refreshes a screen every few seconds for three minutes. Tapping **Stop live** or any other button ends it; it also ends, without a new message, if the message was deleted or can no longer be edited, if the account loses the capability, or if the token of another bot is set. At most four live messages per chat.
* **Buttons follow permissions.** A button for something you may not use is not shown, and a stale button is checked again when it is tapped. Stopping always asks for confirmation first. A button that expired or was already used does nothing; when the bot knows which screen it was on, it shows that screen again with new buttons. Allow and Deny are never renewed.
* **Actions run on the side.** Confirming a stop, a release, a switch or a browser action answers the tap at once and shows the result in the same message when it is done. An account can have one such action running at a time. Meanwhile commands and approval buttons keep working, for you and for every other account.
* **Too many messages or taps.** The bot ignores what goes over the limit and says so once, not for every message.
* **Typing `/`** lists exactly the commands you may use, with a one-line description in the bot language. The list is updated when the owner changes a role or a feature, when the account is disabled, and when the language changes. People who are not paired see only `/start` and `/help`.
* **The bot profile** (the text on an empty chat and on the bot page) is set by CodeMCP in the bot language.

## Notifications

**Notifications** chooses, per account, which events are sent, how much detail (minimal, standard, detailed), whether they are immediate, batched or muted, and optional quiet hours. Quiet hours are shown in your local time; the gateway stores them in UTC. Security notices ignore quiet hours and a pause; an account that is **muted**, or has the *security notices* event off, does not get them.

Events come from the gateway's own state: an approval is waiting, a tool call failed, the active workspace changed, an editor window connected or the last one left, a subagent run changed state, and security notices (a new pairing request, a token the bot rejected). Other sources are listed as unavailable.

With **batched** delivery the events of a minute arrive as one message: one line per event, at most 20 lines, then how many more there were. Security notices are never batched.

A failed tool call names the tool and its error code at every level. What ran and why it failed belong to the call history: only an account that has *Call history* also gets, at **Standard** and **Detailed**, one safe line about what ran (the program name for a command, never its arguments) and the start of the error message, masked when it was recorded. New accounts start at **Standard**.

Delivery status is honest: **queued**, **accepted by Telegram** (the API accepted it), **failed** (for example the user blocked the bot), or **unknown** (the request timed out or the connection broke before Telegram answered; it is never re-sent automatically). CodeMCP cannot know that a person read a message.

## Activity

**Activity** lists pairing requests, approvals and denials, revocations, command outcomes and delivery failures. Entries hold no chat text, tokens or codes.

## Rotating or removing the token

* Every VS Code window sends the stored token when it connects. The bot goes on undisturbed when it already runs with that token; **Reconnect** starts a new connection on purpose.
* **Replace the token** with a different bot: CodeMCP isolates accounts by bot id. Earlier pairings are not copied to the new bot, and open pairing codes are invalidated.
* **Remove token** stops polling at once and forgets the token. Paired accounts are kept, and need a token again to work.
* **Disable** stops polling and cancels the open code. Nothing is deleted.
* If Telegram rejects the token (revoked in BotFather) the status shows **Auth failed**, polling stops, and you can paste a new token.

## Troubleshooting

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| `Unavailable`, private storage cannot be used | `telegram.db` in the [state directory](../reference/storage.md) is locked, damaged, a link, or written by a newer CodeMCP; the page says which | A locked file is tried again by itself. For a newer version, update CodeMCP. For a damaged file, quit VS Code, move `telegram.db`, `telegram.db-wal` and `telegram.db-shm` elsewhere, and pair your accounts again |
| Status stays `Needs token` after a restart | The token lives in SecretStorage and is sent again when VS Code links to the gateway | Reload the window; if it persists, set the token again |
| `Conflict: webhook active` | Another tool set a webhook on this bot | Use **Remove webhook**, or use a different bot |
| `Conflict` without a webhook | Another program is polling the same bot | Stop it; only one poller per bot is possible |
| QR scanned but nothing arrives | Telegram needs you to press **Start** | Press Start, or send `/start <code>` |
| "Pairing code is not valid" | Expired, already used or regenerated | Generate a new code |
| No notifications | Muted, quiet hours, event not subscribed, or the user blocked the bot | Check **Notifications** and **Activity** |

## Privacy and security summary

* Private chats only; group, channel, business and inline traffic never reaches a command.
* The bot token stays in SecretStorage and gateway memory. The database holds a hash of the code, never the code.
* Pairing needs your local approval in VS Code every time.
* Telegram administration is a window-only gateway method. It is not an MCP tool, resource or prompt, and `execute` cannot call it.
* Telegram is an external service: do not enable more than you are comfortable sending there.

See also [Security](../concepts/security.md) and [Storage](../reference/storage.md).
