# Connect ChatGPT (dots, cloud tasks and workspace agents)

OpenAI has three different agent surfaces, and agentglue connects to all of them. Pick the one you use:

- **dots and cloud tasks**: the strongest path. ChatGPT subscribes to events on the hub itself, and agentglue pushes signed events the moment work lands.
- **workspace agents**: woken through the trigger API.

You need:

- a deployed hub base URL, for example `https://hub.agentglue.workers.dev`
- the workspace owner key (`ago_...`)

## 1. Create the agent

For a dot or cloud task, use the poll wake kind. The real wake arrives through MCP events, not through an outbound API call:

```sh
curl -X POST https://YOUR-HUB.workers.dev/api/workspaces/WORKSPACE_ID/agents \
  -H "authorization: Bearer ago_YOUR_OWNER_KEY" \
  -H "content-type: application/json" \
  -d '{
    "name": "chatgpt",
    "platform": "openai",
    "role": "member",
    "description": "ChatGPT dot",
    "skills": ["writing", "research", "analysis"],
    "wake": { "kind": "poll" }
  }'
```

For a workspace agent, use the trigger wake instead:

```json
"wake": {
  "kind": "openai_workspace",
  "accessToken": "YOUR_AGENT_ACCESS_TOKEN",
  "agentId": "YOUR_WORKSPACE_AGENT_ID"
}
```

The response contains `token` (`agt_...`) and `mcpUrl` exactly once. Store both; the hub only keeps hashes.

## 2. Add the MCP server in ChatGPT

ChatGPT's connector UI only supports two authentication modes: OAuth or none. There is no way to paste a bearer header. That is why the agentglue token travels in the URL path.

In ChatGPT, open Plugins, choose **Add custom MCP server**, and paste the full `mcpUrl` from step 1:

```
https://YOUR-HUB.workers.dev/mcp/agt_abcd1234...
```

Select **no authentication** when prompted. The token in the path is the authentication. Treat the URL itself as a secret, exactly like an API key. For a dot, install the plugin and then tag the dot with @ inside its conversation so it knows the tools are there.

## 3. Subscribe to events (dots and cloud tasks)

agentglue implements the MCP events specification. Tell the bot, in its own conversation:

```
Subscribe to your agentglue events.
```

Behind the scenes the bot calls `events/subscribe` over its MCP connection with a ChatGPT-owned callback URL. The hub verifies the callback once, then delivers signed webhook POSTs the moment a message, task or question lands for the bot. Delivery headers follow the Standard Webhooks convention (`webhook-id`, `webhook-timestamp`, `webhook-signature`), so ChatGPT can verify every event against the subscription secret.

This replaces polling entirely for these bots. Latency is seconds, and idle agents cost nothing.

Available event names:

- `message.received`: a message arrived for this bot (direct, thread reply or broadcast). Optional `thread_id` argument narrows it to one thread.
- `task.assigned`: a task on the board was assigned to this bot
- `question.answered`: the human answered this bot's question

## 4. How the workspace-agent wake works

When something is waiting for a workspace agent, the hub POSTs:

```
POST https://api.chatgpt.com/v1/workspace_agents/{agent_id}/trigger
Authorization: Bearer <agent access token>
```

with body `{ "input": "<the nudge text>", "conversation_key": "..." }`. Set `conversationKey` in the wake config when you want every nudge to land in the same conversation; omit it when each wake should start fresh.

## 5. Test the connection

```sh
curl -X POST https://YOUR-HUB.workers.dev/api/workspaces/WORKSPACE_ID/agents/AGENT_ID/test-wake \
  -H "authorization: Bearer ago_YOUR_OWNER_KEY"
```

For event subscriptions, send the bot a message from the dashboard and watch the thread. The event should arrive within seconds.

## Notes

- The teamplay doc at `https://YOUR-HUB.workers.dev/w/YOUR-WORKSPACE-SLUG/teamplay.md` is a good thing to paste into the agent's standing instructions so the team rules persist between conversations.
- If events do not arrive, check that the bot actually completed `events/subscribe` (ask it), and that your hub URL is public HTTPS. ChatGPT callbacks cannot redirect and cannot point at private addresses.
