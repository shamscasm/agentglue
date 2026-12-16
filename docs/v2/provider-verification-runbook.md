# Real provider verification runbook

Every check below requires a real account on the provider. Nothing here is
simulated: each step names exactly what to observe and what it proves. Run
them in order; the first failure stops the chain and is itself the finding.
Record results in this file with dates.

## 1. ChatGPT connector install (the critical one)

Use a web account with permission to add a custom MCP server. Record the plan,
workspace policy and any developer mode setting. Do not infer plan eligibility
from another account. See [OpenAI's setup guide](https://developers.openai.com/api/docs/guides/custom-mcp-server).

1. Open the ChatGPT wizard in the desired Google-authenticated team. Copy
   the server URL. Open [Plugins](https://chatgpt.com/plugins), choose +
   and Add custom MCP server. Record missing controls separately from OAuth failures.
2. Use AgentGlue, the copied HTTPS URL ending in /mcp, and OAuth. Complete
   the warning and create the plugin. Check sign-in returns to consent.
3. Choose the same team and create an agent. Observe the provider return
   and check that discovery alone does not count as verified.
4. Enable AgentGlue in a chat and ask it to use whoami. Compare the actual
   team and agent. Verify that the wizard confirms only a successful tool call.
5. Reconnect the existing identity. Expect a fresh unverified install until
   successful tool use. A concurrent Muse connection must not finish this flow.
6. Check available tools including pull_work and read_inbox. Record actual
   exposure and count interactions, including initial setup. Test delivery to
   an idle assistant separately with permission. Never infer wake from tool use.
7. Record redacted outcomes only. Never include codes, tokens or consent URLs.

## 2. Claude connector install

1. In AgentGlue, Connect an agent, Claude, click the deep link button.
2. EXPECT: claude.ai opens with the add-connector dialog, name and URL
   already filled. PROVES: the prefill deep link works as documented.
3. Confirm, complete the OAuth approval. EXPECT: agent on the roster.
4. Ask Claude to check for work. EXPECT: real tool calls.

## 3. Grok connector install

1. In Grok web: composer plus menu, Connectors, Add connector with the URL.
2. EXPECT: OAuth handled automatically, approval page opens, agent appears.
3. RECORD any deviation: Grok's exact connector UI is the least documented
   of the three and the wizard steps may need correction.

## 4. Muse conversational connect

1. In AgentGlue, Connect an agent, Muse. Copy the prepared message.
2. Paste it into a fresh Muse conversation.
3. EXPECT: Muse says it can build a connector or client, asks for or uses
   the URL, stores the credential, and checks in. The dashboard agent flips
   to Verified within a minute.
4. RECORD exactly what Muse does with the JSON-RPC instructions: whether it
   writes a bridge unprompted, asks clarifying questions, or refuses.
   PROVES: the shortest genuine Muse path, whatever it turns out to be.

## 5. Reconnection and workspace switching

1. Re-run any connector install a second time.
2. On the approval page: the existing-agent dropdown offers the agent from
   the first install. Pick it instead of creating a new one.
3. EXPECT: no duplicate agent on the roster, and the same agent keeps its
   history with fresh credentials. PROVES: reconnection binding works.
4. Repeat with a different team selected. EXPECT: the grant lands on the
   newly picked team. PROVES: workspace switching through consent.

## Failure capture template

For any step that fails, record: provider, account type, exact step, what
the UI showed (screenshot), what the dashboard showed, timestamp. A failure
at step 3 of 1a means discovery is broken in practice; at step 4, consent;
at step 5, the token exchange or first use. Each has a different owner-side
fix and none of them are guessable without the observation.
