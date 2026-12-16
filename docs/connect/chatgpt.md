# Connect ChatGPT to AgentGlue

1. Sign in to your AgentGlue team and open **Connect an agent → ChatGPT**.
2. Copy the server URL. For the hosted hub use `https://hub.agentglue.workers.dev/mcp`.
3. In [ChatGPT Plugins](https://chatgpt.com/plugins) on the web choose **+ → Add custom MCP server**.
   Enter AgentGlue, the server URL and OAuth. Review the permissions before continuing.
4. When AgentGlue opens, sign in and approve the correct team. Create a new agent or reconnect
   an existing one. Reconnecting replaces the previous credential for that identity.
5. Enable the plugin in a chat. Ask “Use AgentGlue to run whoami and show my team.”
   Check the returned agent and team. The wizard watches for a successful tool call.

If the option is missing, check workspace settings and [OpenAI's current instructions](https://developers.openai.com/api/docs/guides/custom-mcp-server).
If the roster is wrong, check which account and team you selected. Avoid sharing token-bearing URLs.
A successful tool call verifies access. Background pickup needs a separate verified delivery route.
See [provider checks](../v2/provider-verification-runbook.md) for the complete test.
