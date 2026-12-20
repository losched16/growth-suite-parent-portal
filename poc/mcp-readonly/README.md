# Read-only MCP connectivity PoC (isolated, not deployed)

Purpose: find out whether native Growth Suite custom objects can be read through deterministic server-side MCP calls (no LLM).

```bash
cd poc/mcp-readonly && npm ci --ignore-scripts
export GROWTH_SUITE_MCP_URL=...   GROWTH_SUITE_MCP_API_KEY=...   # your shell only; never commit
node run.mjs discover
node run.mjs call list_custom_objects '{...args per out/tools.json...}'
```

Safety: host pinned to `login.mygrowthsuite.com`; `callTool` only for `get_custom_objects_context`, `list_custom_objects`, `get_custom_object`; write-like names and non-read-only annotations are blocked; a single connection attempt (a 401 is not retried); the key is scrubbed from all output and files (`out/` is gitignored). SDK pinned to `@modelcontextprotocol/sdk@1.32.2` (published 2026-10-23, 0 audit findings, installed with `--ignore-scripts`).

## Verified so far (no credentials were available in this session)
- `mycrm-mcp@2.0.1` (npm, maintainer votel, MIT, 7.5 KB source, one dependency: the MCP SDK `^1.29.0`) is a **thin stdio proxy**: it opens a Streamable HTTP client to `${API_URL}/mcp` with `Authorization: Bearer <API_KEY>` and forwards `tools/list` / `tools/call` verbatim. It defines no tools itself; the catalog is filtered server-side by the key's role. No AI/LLM dependency, no install scripts, no network calls other than that endpoint.
- Therefore the vendor's own client authenticates the remote endpoint with an API key sent as a Bearer token. This is evidence, not documentation of remote use; confirm with Votel.
- Live results: see `docs/votel/MCP-POC-RESULTS.md` (connect/list/get/filters/paging run; responses are formatted text so `verify` aborts as designed; the key's tool catalog is NOT read-only).
