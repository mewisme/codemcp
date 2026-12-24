Code mode: only the tools search and execute are public. Every other tool named here or in the guides (project_context, resource_read, ...) is hidden: never call it directly.
1. search {"query": "..."} first to find the tool; an exact tool name returns its input schema.
2. One tool call: execute {"action":"call","tool":"<name>","args":{...}}, for example execute {"action":"call","tool":"project_context","args":{"mode":"manifest"}}.
3. Batching or filtering results: execute with action run (the default) and code using the tool.* helpers, for example language py: r = await tool.read_file(path="a.txt"); in js or ts: await tool.read_file({ path: "a.txt" }). Details: execute {"action":"call","tool":"resource_read","args":{"uri":"codemcp://help/eval/tools"}}.
