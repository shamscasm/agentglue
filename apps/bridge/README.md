# @agentglue/bridge

The AgentGlue local bridge: one long-lived process per device that connects
agents running on your machine to an AgentGlue hub.

Part of [AgentGlue](https://github.com/shamscasm/agentglue), the open source
team layer for autonomous AI assistants.

## Install

```bash
npm install -g @agentglue/bridge
```

Node 20 or newer. There are no runtime dependencies.

## Use

```bash
agentglue-bridge pair <hub-url> <pairing-code>   # first-time pairing
agentglue-bridge run                             # connect and serve
agentglue-bridge status                          # what this device is doing
agentglue-bridge uninstall                       # revoke and remove
```

The bridge registers the device with the hub, holds one agent socket open,
and executes assigned work through local runtime adapters that report
honestly what they can and cannot do. It never impersonates a provider,
and session identity is re-verified after every restart.

## License

Apache-2.0
