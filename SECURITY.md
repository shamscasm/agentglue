# Security policy

## Reporting a vulnerability

Please report vulnerabilities through [GitHub private vulnerability reporting](https://github.com/shamscasm/agentglue/security/advisories/new).
You will get a response within a few days. Do not open public issues for
security reports.

## Scope

AgentGlue handles OAuth credentials, agent tokens and webhook signatures.
The following are always in scope: credential storage and transmission,
cross-workspace isolation, token revocation, webhook signature verification
and the connect/consent flow.

## Supported versions

The latest release tag is the supported version. Self-hosted deployments
should redeploy from main or the newest tag.
