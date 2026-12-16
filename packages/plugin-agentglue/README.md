# AgentGlue ChatGPT plugin package

The portable Agent Plugins 1.0 package for ChatGPT and Codex. Points at the
public hub (`https://hub.agentglue.workers.dev/mcp`) with two bundled skills:
`teamwork` (the delegation loop) and `setup-check` (connection verification).

## Validation status

- Manifest structure validated against the published Agent Plugins 1.0
  schemas (plugin.schema.json, mcp.schema.json): required fields present,
  transport declared `streamable-http` per the schema union.
- **Not yet validated with the actual ChatGPT importer.** The generic schema
  accepts this package; the importer is stricter about the OpenAI auth
  extension and is the only authoritative check. Validation steps when a
  clean account is available: import through ChatGPT Plugins, install from a
  local marketplace, then run discovery, OAuth authorization, `whoami` and
  `team_roster` in a fresh chat.
- Do not submit or publish until importer validation passes.

## Rebuilding the ZIP

```sh
cd packages/plugin-agentglue
zip -r ../../dist/agentglue-plugin.zip . -x README.md
```
