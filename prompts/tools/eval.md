Run a cell of Python (`py`) or JavaScript/TypeScript on Bun (`js`, `ts`) in a retained kernel; returns ordered stdout, stderr and displays. THIS IS ARBITRARY CODE EXECUTION WITH THE EDITOR USER'S OS RIGHTS, NOT A SANDBOX: a cell can read/write any file, start programs and use the network. The complete code is shown for approval or the call is refused; subject to the permission mode, trusted workspace required.

Globals persist per `sessionId`, runtime and root, for you only. If the kernel dies the result says `died`/`stateLost` and the cell is NEVER re-run; later cells start empty. Cells can call CodeMCP tools (`tool.*`, `read`, `write`, `sh`), each approved separately and only while this call runs. For plain file or command work prefer `read_file`, `edit_file`, `run_command`.

Help: codemcp://help/eval/overview.
