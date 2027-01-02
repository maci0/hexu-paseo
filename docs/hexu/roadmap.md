# hexu-paseo roadmap

## Summary

Engineering tracks and non-goals for `hexuai/hexu-paseo` (`0.23.3-hexu`) as one supported backend for [hexu](https://github.com/hexuai/hexu).

Back to [docs/hexu/README.md](README.md) · [docs/README.md](../README.md).

## Current baseline (`0.23.3-hexu`)

- Tracks upstream [Paseo](https://github.com/getpaseo/paseo) `v0.23.3` with standalone CI ([hexu-paseo-ci.yml](../../.github/workflows/hexu-paseo-ci.yml)), stock interop checks ([stock-interop.yml](../../.github/workflows/stock-interop.yml)), and release automation ([hexu-paseo-release.yml](../../.github/workflows/hexu-paseo-release.yml)).
- Ships server-scoped JavaScript packages (`hexu-paseo-js-<version>.tar.gz`) and feeds native binary builds via `HEXU_PASEO_DIR`.
- Provides Hexu backend capabilities documented in [architecture.md](architecture.md), including `WasmServerHost` ABI v1 (with `loopbackHttp` and versioned `stringMap` settings), plugin `contextStats` and `pluginStorage`, TurboPaseo TP3 binary transport, warm-standby handover (`warmHandover`), workspace boards, `detach_agent` MCP, eager agent tools, live dictation, terminal byte-offset resume, and reverse loopback port forwarding.

## Active tracks

### 1. `hexu-server` integration and `hexu-paseo-*` helper alignment

- Prefer `hexu-paseo-*` and `libhexu-paseo-pty` helper names (`hexu-paseo-daemon`, `hexu-paseo-worker`, `hexu-paseo-terminal-worker`, `hexu-paseo-speech-worker`, `hexu-paseo-plugin-compiler`, `hexu-paseo-wasm`) across sibling binary resolvers while retaining automatic fallback to upstream `paseo-*` names.
- Preserve upstream interop flags and marker filenames (`--paseo-terminal-worker`, `paseo-terminal-worker-runtime.json`, `PASEO_HOME`) so standard Paseo tooling continues to work without migration.
- Align release packaging with `hexuai/hexu-server` (`hexu-server-<os>-<arch>` artifacts).

### 2. Conflict-free daily upstream sync

- Keep Hexu backend documentation isolated under `docs/hexu/` (with entry docs in root `README.md`, `CONTRIBUTING.md`, `SECURITY.md`, and `docs/README.md`) and Hexu workflows in `.github/workflows/hexu-paseo-*.yml` and `.github/workflows/stock-interop.yml`.
- Maintain localized diff surfaces in `packages/server`, `packages/protocol`, `packages/client`, and `packages/cli` so merges from `getpaseo/paseo` stay predictable.
- Upstream general reliability and protocol fixes where they fit upstream Paseo's scope.

### 3. Protocol compatibility and wire efficiency

- Preserve bidirectional wire compatibility and feature-flag gating per [../protocol-compatibility.md](../protocol-compatibility.md) so `hexu-ui` connects cleanly to both `hexu-paseo` and stock Paseo daemons.
- Keep TP3 binary transport and future backend adapter seams aligned with `hexu-server` and `hexu-ui`.

### 4. Retire legacy Bun AOT documentation

- [../bun.md](../bun.md), [../bun-dist.md](../bun-dist.md), and [../bun-desktop.md](../bun-desktop.md) document the archived `0.19.3` Bun AOT experiment and remain referenced by `scripts/build-bun.ts` and `scripts/build-desktop-bun.ts`.
- Remove the archived Bun AOT scripts and docs once those legacy build paths are retired.

## Non-goals

- Replacing upstream Paseo's desktop, web, or mobile apps in this repository (`hexu-ui` owns Hexu's native client).
- Breaking wire compatibility with stock Paseo daemons or clients.
- Treating `hexu-paseo` as the sole Hexu backend; `hexu-server` and `hexu-ui` treat `hexu-paseo` as one backend behind a shared backend interface.
