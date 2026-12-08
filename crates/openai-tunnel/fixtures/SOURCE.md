# Vendored upstream contract

`openapi.json` is `docs/openapi.json` from <https://github.com/openai/tunnel-client> at commit
`91e5137351889b89c0c0d4d64cbdfb8f8d65bd5e` (Apache License 2.0, copyright OpenAI). The wire behaviour implemented here
follows that repository's `docs/protocol.md` at the same commit; tunnel wire protocol version `2026-08-25`.

The file is used only by contract tests (payloads we produce and consume are validated against its schemas). To move
to a newer revision, replace the file, update the commit above and `WIRE_PROTOCOL_VERSION`, and re-run the tests.
