# Upstream Paseo compatibility

Run from the root of a `hexu-paseo` checkout with Git, Bash, Node 22.16 or newer, npm, and Chromium's system libraries installed.

```bash
./scripts/hexu/interop/run.sh
```

The runner builds the Node daemon from the current checkout and the stock upstream web export and client from `getpaseo/paseo` at `v0.23.2`. The first run installs locked dependencies and Playwright Chromium. On Linux CI, install the Chromium system packages before running, or set `PLAYWRIGHT_CHROMIUM_EXECUTABLE` to a CI-provided Chromium. The suite returns a failing exit status if a check fails.

| Environment variable             | Purpose                                                                                                                      |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `UPSTREAM_PASEO_REF`             | Test an upstream tag, branch, or full commit SHA. The default tag resolves to `c5fe6c9d1b3555a069217630cb24a47bd1f29877`.    |
| `UPSTREAM_PASEO_CACHE`           | Override the external cache of upstream source and builds. Defaults to `${XDG_CACHE_HOME:-$HOME/.cache}/hexu-paseo/interop`. |
| `PLAYWRIGHT_CHROMIUM_EXECUTABLE` | Use an existing Chromium executable. Without this override, the runner installs the Playwright-pinned browser.               |
| `HEXU_SERVER_BINARY`             | Also run both layers against a locally built, packaged `hexu-server` executable.                                             |

The protocol checks use the stock client with strict validation. They cover password admission, health and capabilities, workspace and agent lifecycle, streaming and permission approval, reconnect and history, terminal I/O and resize, Git status and diff, file reads, schedules and client heartbeats, plugin listing, and workspace board subscriptions and pins. One connection opts into TP3 while a stock client uses JSON on the same daemon. Terminals exercise the binary channel supported by the stock client.

Playwright opens the upstream web export, selects the workspace and agent, sends a prompt, answers a permission, opens a terminal and verifies output, and sends another prompt after a forced socket disconnect. The upstream tag has no workspace Board panel. The suite verifies the fork's Board through its plugin RPC and subscription with the stock client.

Each daemon binds a loopback port chosen by the OS. The runner creates separate temporary account, Paseo and Hexu homes, stops its own daemon and terminal workers, and removes the fixture directories. The built-in mock provider takes no API keys. Upstream dependencies and compiled web assets remain in the cache for reuse.
