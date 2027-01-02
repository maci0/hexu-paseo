# Upstream Paseo compatibility testing

## Summary

Use `./scripts/hexu/interop/run.sh` to verify that a `hexu-paseo` daemon remains wire- and browser-compatible with stock upstream `getpaseo/paseo` `v0.23.3` clients and web exports while simultaneously serving Hexu features such as TP3 binary transport and workspace boards.

Back to [docs/hexu/README.md](README.md) · [docs/README.md](../README.md).

## Run the suite

Run from the root of a `hexu-paseo` checkout with Git, Bash, Node.js 22.16 or newer, `npm`, and Chromium's system libraries installed:

```sh
./scripts/hexu/interop/run.sh
```

The runner builds the Node daemon from the current checkout and builds the stock upstream web export and client from `getpaseo/paseo` at `v0.23.3`. On first run, it installs locked dependencies and Playwright Chromium. On Linux CI, install Chromium system packages beforehand or set `PLAYWRIGHT_CHROMIUM_EXECUTABLE` to a preinstalled Chromium binary. The script exits non-zero on any failed check.

## Environment variables

| Environment variable             | Purpose                                                                                                                           |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `UPSTREAM_PASEO_REF`             | Upstream tag, branch, or full commit SHA to test against. The default tag resolves to `1fa35614e14b05f0b959873708618f52c7325dbe`. |
| `UPSTREAM_PASEO_CACHE`           | Override the external cache of upstream source and builds. Defaults to `${XDG_CACHE_HOME:-$HOME/.cache}/hexu-paseo/interop`.      |
| `PLAYWRIGHT_CHROMIUM_EXECUTABLE` | Path to an existing Chromium executable (skips Playwright browser download).                                                      |
| `HEXU_SERVER_BINARY`             | Path to a locally built `hexu-server` executable to run both protocol and browser layers through the gateway as well.             |

## What the suite verifies

- **Strict stock-client protocol checks (`scripts/hexu/interop/suite.mjs`):** Password admission, health and capabilities, workspace and agent lifecycle, streaming and permission approval, reconnect and history, terminal I/O and resize over binary channels, Git status and diff, file reads, schedules and client heartbeats, plugin listing, and workspace board RPC/subscriptions and pins. One client negotiates TP3 while a stock client uses standard JSON against the same daemon.
- **Browser end-to-end checks (`scripts/hexu/interop/web.mjs`):** Playwright opens the upstream `v0.23.3` web export, selects a workspace and agent, sends a prompt, approves a permission, opens a terminal and verifies output, and sends a follow-up prompt after a forced socket disconnect.
- **Isolation and cleanup:** Each daemon binds an OS-assigned loopback port using isolated temporary account, Paseo, and Hexu home directories and the built-in mock provider (no API keys required). On exit, the runner stops its daemon and terminal workers and deletes temporary fixtures while preserving the upstream build cache.
