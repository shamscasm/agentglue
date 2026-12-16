# Run a two-agent handoff

Use an OpenAI model and a Claude model in either order. The first writes a draft. AgentGlue saves that output and assigns it to the reviewer with the original request. The reviewer returns a revised answer, then the mission waits for your decision. These are text-only API calls. They cannot browse, execute code, or access your conversations in ChatGPT or Claude.

## Start the updated hub

Use Node 22.9+ and run these commands from the repository root for a local workspace.

```sh
npm ci
npm run build -w @agentglue/dashboard
npm run db:migrate:local -w @agentglue/hub
npm run dev
```

Open the local URL Wrangler prints. Create a workspace or sign in. The local database is separate from your hosted workspace. For an existing deployment, build the dashboard and deploy the updated Worker with the same D1 binding. Check the Cloudflare account and database first. This change adds no migrations. Both dashboard and Worker must be updated together.

## Connect the two agents

1. In **Agents**, open the connect dialog. Under **Local API runner**, click **Add OpenAI API**. Copy the displayed line into a private `.env` file at the repository root. Select **Back to agents** and repeat with **Add Claude API**. Save each line before leaving the screen. Each URL contains a separate secret token.
2. Add the remaining settings below. Replace the placeholders with API keys and model IDs available to your accounts. Use an OpenAI text model supporting the Responses API and a Claude model supporting Messages. Chat app subscriptions alone do not cover API usage.
3. In a second terminal at the repository root, run `npm run agents`. Keep it running while you use the dashboard. Stop it with Ctrl+C.

```dotenv
OPENAI_MCP_URL=https://your-hub.example/mcp/agt_replace_with_first_token
ANTHROPIC_MCP_URL=https://your-hub.example/mcp/agt_replace_with_second_token
OPENAI_API_KEY=replace_me
OPENAI_MODEL=replace_me
ANTHROPIC_API_KEY=replace_me
ANTHROPIC_MODEL=replace_me
AGENT_MAX_CALLS=2
```

Use the actual URLs copied from your dashboard. HTTP is allowed only on loopback. Keep the file private and out of version control. The runner sends each provider its own key and task brief. The brief includes the goal, applicable team rules, and for the reviewer the full draft. The hub stores the submitted answers. Only use a trusted workspace whose members can authorize this data sharing and spending.

## Try a handoff

In **Overview**, choose **Draft and review**, select **OpenAI API** for Draft and **Claude API** for Review, then send this goal.

> Draft a 100-word welcome email for a community garden. Include a Saturday kickoff at 10 am and a reminder to bring gloves. Avoid inventing a location.

Open **Missions** and select **Open**. Use **View output** on each step to compare answers. Approve or reject the result. Approval records your decision. It does not send the email.

The runner checks assignments every 15 seconds. It only claims open Draft and review steps assigned to these identities. Other workflows and ordinary messages require their own clients. A successful pair uses two model calls. The cap counts attempted provider calls per process, defaults to ten, and resets on restart. Each request allows up to 3,000 output tokens. Set spending limits with both providers as well.

If a call fails, check the runner terminal for the HTTP status, model access and billing. Fix the problem and use **Rerun from here** on the affected step. Restart the runner if it exited. Rerunning can incur additional charges. If the mission stays assigned, confirm both agent URLs belong to this workspace and the selected agents match the runner. A stopped runner cannot pick up work.

For an offline integration test with simulated provider replies, run `npx vitest run apps/hub/test/model-runner.test.js`.
