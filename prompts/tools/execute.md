`action` `call`: run one native tool (`tool`, `args`) under its own schema and approval; `search` and `execute` cannot be targets.

`action` `run` (default): run a cell of Python (`py`) or JavaScript/TypeScript on Bun (`js`, `ts`) in a retained kernel; returns output. A CELL IS ARBITRARY CODE EXECUTION WITH THE EDITOR USER'S OS RIGHTS, NOT A SANDBOX: any file, program or network access. The complete code is shown for approval or the call is refused; trusted workspace required. Globals persist per `sessionId`, runtime and root, for you only. If the kernel dies the result says `died`/`stateLost` and the cell is NEVER re-run. Cells can call native tools (`tool.*`, `read`, `write`, `sh`), each approved on its own, while it runs. On `running`, use `wait`. Plain command: `run_command`.

Help: codemcp://help/execute/overview.
