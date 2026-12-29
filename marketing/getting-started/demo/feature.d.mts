interface Edit { path: string; edits: { oldText: string; newText: string }[]; save: true }
interface Command { command: string }
interface Read { path: string }
export declare const practice: { read: Read; denied: Edit; revised: Edit; command: Command; network: { language: string }; control: { path: string; line: number } };
export declare const feature: { read: Read; readFilter: Read; filter: Edit; board: Edit; tests: { path: string; content: string }; command: Command };
