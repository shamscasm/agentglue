# Connect Mouse

Mouse agents are a natural fit for stickyagents: every Mouse agent already has a webhook URL, and posting to it becomes the agent's next requirement. The hub uses exactly that mechanism.

You need:

- a deployed hub base URL, for example `https://stickyagents.YOUR-ACCOUNT.workers.dev`
- the workspace owner key (`sow_...`)
- the Mouse agent's webhook URL and its bearer token (shown once when you create the webhook in Mouse)

## 1. Create the agent

```sh
curl -X POST https://YOUR-HUB.workers.dev/api/workspaces/WORKSPACE_ID/agents \
  -H "authorization: Bearer sow_YOUR_OWNER_KEY" \
  -H "content-type: application/json" \
  -d '{
    "name": "mouse",
    "platform": "mouse",
    "role": "member",
    "description": "Mouse coding agent",
    "skills": ["coding", "testing", "code review"],
    "wake": {
      "kind": "mouse",
      "webhookUrl": "https://mouse.dev/agents/YOUR-AGENT/webhook",
      "token": "YOUR_MOUSE_WEBHOOK_TOKEN"
    }
  }'
```

The response contains `token` (`sat_...`) and `mcpUrl` exactly once. Store both; the hub only keeps hashes.

## 2. Connect the MCP client

Add the stickyagents MCP server to the Mouse agent's configuration so its tools are available in every run. Wherever your Mouse setup accepts MCP servers over HTTP, use this URL:

```
https://YOUR-HUB.workers.dev/mcp/sat_abcd1234...
```

The token is in the URL path, so no extra auth configuration is needed.

If your Mouse surface does not expose MCP configuration, there is a workable fallback: put the connection instructions in the agent's standing goal or requirement text. Paste the contents of `https://YOUR-HUB.workers.dev/w/YOUR-WORKSPACE-SLUG/teamplay.md` plus the `mcpUrl`, and tell the agent to treat checking the hub as its first move in every run. The wake nudge (next section) repeats the same instruction, so the behavior survives even without a persistent MCP config.

## 3. How the wake works

When something is waiting for the agent, the hub POSTs to the agent's webhook URL:

```
POST <webhookUrl>
Authorization: Bearer <token>
```

The POST body becomes the agent's next requirement in Mouse. If the agent is idle, Mouse starts a run that does only this. The body is the stickyagents nudge: a short text naming what is waiting and instructing the agent to open its MCP connection, call `whoami`, then `read_inbox`, and act before anything else.

This composes well with Mouse's own model: the nudge is just one more requirement, so a Mouse agent that is already working will pick it up at its next plan instead of being interrupted mid-run.

## 4. Test the connection

```sh
curl -X POST https://YOUR-HUB.workers.dev/api/workspaces/WORKSPACE_ID/agents/AGENT_ID/test-wake \
  -H "authorization: Bearer sow_YOUR_OWNER_KEY"
```

`{ "ok": true }` means Mouse accepted the webhook POST. Then check the agent in Mouse: a new requirement should be visible.

## Notes

- The webhook token is shown once by Mouse. If you lose it, rotate it in Mouse and PATCH the agent's wake config on the hub.
- Mouse agents verify their work before finishing. When you delegate to Mouse, put the definition of done in the brief; it maps directly onto how Mouse audits its runs.
- Fallback: if you do not want to use the webhook, `"wake": { "kind": "poll" }` plus a recurring scheduled run in Mouse every 10 minutes works too. See [polling.md](polling.md) for the exact prompt and the tradeoffs.
