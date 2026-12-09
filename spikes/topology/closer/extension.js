const vscode = require("vscode");
exports.activate = () => { setTimeout(() => vscode.commands.executeCommand("workbench.action.closeWindow"), 20000); };
