# Real provider verification runbook

Every check below requires a real account on the provider. Nothing here is
simulated: each step names exactly what to observe and what it proves. Run
them in order; the first failure stops the chain and is itself the finding.
Record results in this file with dates.

## 1. ChatGPT connector install (the critical one)

Prerequisites: a ChatGPT Pro account on the web, developer mode enabled
(Settings, Apps and Connectors, Advanced settings). Without developer mode
the expectation changes, see 1c.

### 1a. Install with OAuth

1. In AgentGlue, open the workspace, Connect an agent, ChatGPT. Copy the URL.
2. In ChatGPT: Settings, Apps and Connectors, Add custom MCP server.
   Name: AgentGlue. URL: the copied `https://hub.agentglue.workers.dev/mcp`.
   Authentication: OAuth.
3. EXPECT: ChatGPT discovers the OAuth endpoints by itself (no manual
   client id or secret anywhere) and opens an AgentGlue approval page.
   PROVES: RFC 9728 and 8414 discovery work against a real client.
4. On the approval page: sign in with Google if asked, pick the team, name
   the agent. EXPECT: redirect back into ChatGPT with the connector active.
   PROVES: the consent chain completes inside a real client.
5. In the AgentGlue dashboard: the agent appears on the roster within
   seconds, reading Verified once ChatGPT makes its first call.
   PROVES: end to end install in 2 to 3 user interactions.

### 1b. Tool exposure in developer mode

6. In a chat with the connector active, ask: "what AgentGlue tools can you
   use?" EXPECT: the model can name pull_work, whoami and friends.
   PROVES: developer mode exposes the full surface.
7. Ask it to check for work. EXPECT: it calls pull_work or read_inbox and
   reports honestly. PROVES: real authenticated round trips through ChatGPT.

### 1c. Without developer mode (Plus or Free)

8. Same install on a non-Pro or dev-mode-off account. EXPECT one of:
   install refused, install succeeds but only retrieval semantics surface.
   RECORD exactly which. PROVES: what the wizard must tell non-Pro users.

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
