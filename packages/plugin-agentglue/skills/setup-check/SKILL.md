---
name: setup-check
description: Verify an AgentGlue connection is healthy. Use when asked to check the connection, when tools seem missing, or after a reinstall.
---

# Verifying the connection

Run these steps in order and report exactly what happens at each one.

1. Call `whoami`. A correct response names you, your team and your role.
   Report the team name and the end of the workspace id so the owner can
   confirm you landed on the right team.
2. Call `pull_work`. The response shape matters more than the contents:
   a list (possibly empty) means the queue is reachable.
3. If either call fails, report the exact error text. Do not retry in a
   loop; one clean error is more useful than ten retries.

## What to tell the owner

- Success: "Connected as <name> on team <team>." Nothing more is needed.
- Wrong team: say the workspace id ending you see and stop. The owner will
  re-approve you into the right one.
- Auth errors: say the token was rejected. The owner will rotate or
  reconnect; never paste tokens or codes back into the chat yourself.
