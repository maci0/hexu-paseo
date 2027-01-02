# hexu-paseo documentation

`hexu-paseo` is the first backend for [hexu](https://github.com/hexuai/hexu). Branch `0.23.2-tp` follows upstream [Paseo](https://github.com/getpaseo/paseo) `v0.23.2` and supplies agent orchestration, terminal sessions, voice, plugins, and the client protocol.

In Hexu 1.0, the `hexu-server` gateway runs the bundled `hexu-paseo-daemon` as a sibling process. Non-daemon subcommands use the bundled `hexu-paseo` CLI. The gateway bundle uses its own release tag, `hexu-server-v1.0.0`. See the [backend architecture](architecture.md) for the process and protocol boundaries.

All hexu-owned documentation in this repository lives under `docs/hexu/` to keep upstream syncs conflict-free.

## Quickstart

Requires Node.js 22.16 or newer and `npm`. Local development uses `.dev/paseo-home` on `127.0.0.1:6768`. Never stop or restart a running service on port `6767`.

```sh
# install the server-stack workspaces
npm ci --include-workspace-root \
  --workspace=@getpaseo/protocol --workspace=@getpaseo/relay \
  --workspace=@getpaseo/highlight --workspace=@getpaseo/plugin \
  --workspace=@getpaseo/client --workspace=@getpaseo/builtin-plugins \
  --workspace=@getpaseo/server --workspace=@getpaseo/cli

# build and typecheck the backend stack
npm run build:server
npm run typecheck:server

# run a single test file (never run the full suite locally)
npx vitest run packages/server/scripts/native-worker-resolution.test.ts --bail=1
```

See [development.md](development.md) for dev daemon startup, lint/format checks, CI workflows, and release tags. Run the stock UI and client checks from [testing.md](testing.md).

## hexu backend docs

| Document | Scope |
| --- | --- |
| [architecture.md](architecture.md) | Gateway connection, bundled helper names, Paseo interoperability, and fork capabilities |
| [development.md](development.md) | Local build, test, lint, upstream sync discipline, and standalone CI/release pipelines |
| [roadmap.md](roadmap.md) | Current `0.23.2-tp` baseline, active backend tracks, and non-goals |
| [AGENTS.md](AGENTS.md) | Repository rules, documentation standards, and release notes and changelog standards |

## Directory ownership

| Path | Ownership | Notes |
| --- | --- | --- |
| [docs/hexu/](README.md) | hexu-owned | All hexu backend docs live here to avoid upstream merge conflicts |
| [.github/workflows/hexu-paseo-ci.yml](../../.github/workflows/hexu-paseo-ci.yml) | hexu-owned | Standalone CI for the server/CLI stack |
| [.github/workflows/hexu-paseo-release.yml](../../.github/workflows/hexu-paseo-release.yml) | hexu-owned | Standalone backend releases tagged `hexu-paseo-v*` |
| [packages/server/](../../packages/server/) | Upstream + fork delta | Daemon, WebSocket API, MCP server, providers, terminals, voice |
| [packages/protocol/](../../packages/protocol/) | Upstream + fork delta | Wire schemas and feature flags (see [../protocol-compatibility.md](../protocol-compatibility.md)) |
| [packages/client/](../../packages/client/) | Upstream + fork delta | TypeScript daemon client SDK (`@getpaseo/client`) |
| [packages/cli/](../../packages/cli/) | Upstream + fork delta | `paseo` CLI compatibility layer |
| [packages/relay/](../../packages/relay/) | Upstream + fork delta | End-to-end encrypted relay transport |
| [packages/plugin/](../../packages/plugin/) | Upstream + fork delta | Plugin SDK and runtime contracts |
| [packages/highlight/](../../packages/highlight/) | Upstream | Syntax highlighting package |
| [plugins/](../../plugins/) | Upstream + fork delta | Built-in providers, usage sources, and workspace plugins |
| [skills/](../../skills/) | Upstream + fork delta | Bundled `paseo` and `paseo-board` agent skills |

## Upstream Paseo references

Upstream internal docs in `docs/` remain the single source of truth for shared Paseo subsystems:

| Area | Upstream docs |
| --- | --- |
| Core and protocol | [architecture](../architecture.md), [data-model](../data-model.md), [agent-lifecycle](../agent-lifecycle.md), [timeline-sync](../timeline-sync.md), [protocol-compatibility](../protocol-compatibility.md), [connected-hosts](../connected-hosts.md), [permissions](../permissions.md), [mcp-server](../mcp-server.md), [relay-endpoint-security](../relay-endpoint-security.md), [glossary](../glossary.md) |
| Providers and plugins | [providers](../providers.md), [custom-providers](../custom-providers.md), [forge-providers](../forge-providers.md), [plugins](../plugins.md) |
| Terminals and ops | [terminal](../terminal.md), [development](../development.md), [testing](../testing.md), [coding-standards](../coding-standards.md), [release](../release.md) |
| Legacy 0.19.3 Bun AOT notes | [bun](../bun.md), [bun-dist](../bun-dist.md), [bun-desktop](../bun-desktop.md) (archived experiment; superseded by Porffor builds via `hexu-server`) |

For hexu naming, logo, and voice standards, see [hexuai/hexu-brand](https://github.com/hexuai/hexu-brand).
