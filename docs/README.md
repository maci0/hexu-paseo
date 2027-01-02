# Documentation index (`hexuai/hexu-paseo`)

## Summary

Use this index to navigate documentation in `hexuai/hexu-paseo` (`0.23.3-hexu`). Hexu-maintained backend documentation lives under [docs/hexu/](hexu/README.md) so daily syncs from upstream `getpaseo/paseo` stay conflict-free, while upstream internal documentation in `docs/` remains the single source of truth for shared Paseo subsystems.

## Hexu-maintained backend documentation (`docs/hexu/`)

| Document                                     | Scope                                                                                                                                     |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| [hexu/README.md](hexu/README.md)             | Backend quickstart, directory ownership, and workspace setup                                                                              |
| [hexu/architecture.md](hexu/architecture.md) | `hexu-server` gateway connection, helper naming, `WasmServerHost` ABI v1, TurboPaseo TP3, plugin context stats, and warm-standby handover |
| [hexu/development.md](hexu/development.md)   | Local guardrails, build/typecheck/lint/test commands, upstream sync discipline, and Hexu CI/release workflows                             |
| [hexu/testing.md](hexu/testing.md)           | Stock upstream Paseo client and browser interoperability test suite (`./scripts/hexu/interop/run.sh`)                                     |
| [hexu/roadmap.md](hexu/roadmap.md)           | Current `0.23.3-hexu` baseline, active backend tracks, and non-goals                                                                      |
| [hexu/AGENTS.md](hexu/AGENTS.md)             | Repository rules, documentation standards, and release-note policy                                                                        |

Top-level Hexu-maintained entry documents: [README.md](../README.md), [CONTRIBUTING.md](../CONTRIBUTING.md), and [SECURITY.md](../SECURITY.md). The upstream Paseo overview is preserved untouched at [README.upstream.md](../README.upstream.md).

## Upstream Paseo internal reference documentation (`docs/`)

These documents come from upstream `getpaseo/paseo` and remain authoritative for shared subsystems:

### Daemon, protocol, and security

| Document                                                 | Scope                                                                     |
| -------------------------------------------------------- | ------------------------------------------------------------------------- |
| [architecture.md](architecture.md)                       | Shared Paseo daemon, workspace, and client architecture                   |
| [data-model.md](data-model.md)                           | Core state schemas and persistence model                                  |
| [agent-lifecycle.md](agent-lifecycle.md)                 | Agent creation, streaming, interruption, and persistence                  |
| [timeline-sync.md](timeline-sync.md)                     | Timeline sequencing, pagination, and synchronization                      |
| [protocol-compatibility.md](protocol-compatibility.md)   | Bidirectional wire compatibility, feature flags, and `COMPAT(name)` shims |
| [connected-hosts.md](connected-hosts.md)                 | Multi-host connectivity and host pairing                                  |
| [permissions.md](permissions.md)                         | Admission order, account scopes, and operation permissions                |
| [mcp-server.md](mcp-server.md)                           | Built-in MCP server tools and agent capability tokens                     |
| [relay-endpoint-security.md](relay-endpoint-security.md) | Relay E2EE framing and Noise `NK` / legacy wire mapping                   |
| [hub.md](hub.md)                                         | Paseo Hub triggers and automation model                                   |
| [notifications.md](notifications.md)                     | Local and mobile push notification routing                                |
| [glossary.md](glossary.md)                               | Shared domain terminology                                                 |

### Providers, plugins, and terminals

| Document                                   | Scope                                                              |
| ------------------------------------------ | ------------------------------------------------------------------ |
| [plugins.md](plugins.md)                   | Plugin host invariants, SDK import boundaries, and lifecycle rules |
| [providers.md](providers.md)               | Built-in agent provider architecture                               |
| [custom-providers.md](custom-providers.md) | Custom provider configuration and integration                      |
| [forge-providers.md](forge-providers.md)   | Git forge integration and host trust rules                         |
| [terminal.md](terminal.md)                 | PTY workers, binary channels, and terminal transport               |

### Upstream engineering, app, and archived notes

| Area                          | Documents                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Engineering and release       | [development.md](development.md), [testing.md](testing.md), [coding-standards.md](coding-standards.md), [qa.md](qa.md), [release.md](release.md), [product.md](product.md), [design.md](design.md)                                                                                                                                                                                                                                                                                                                                                   |
| Upstream Expo/mobile/web app  | [android.md](android.md), [browser-capture-harness.md](browser-capture-harness.md), [chat-timeline.md](chat-timeline.md), [explorer-sidebar.md](explorer-sidebar.md), [expo-router.md](expo-router.md), [floating-panels.md](floating-panels.md), [hover.md](hover.md), [i18n.md](i18n.md), [keyboard-shortcuts.md](keyboard-shortcuts.md), [markdown-renderer.md](markdown-renderer.md), [mobile-panels.md](mobile-panels.md), [mobile-testing.md](mobile-testing.md), [running-indicators.md](running-indicators.md), [unistyles.md](unistyles.md) |
| Archived 0.19.3 Bun AOT notes | [bun.md](bun.md), [bun-dist.md](bun-dist.md), [bun-desktop.md](bun-desktop.md) (legacy experiment superseded by native builds via `hexu-server`)                                                                                                                                                                                                                                                                                                                                                                                                     |
