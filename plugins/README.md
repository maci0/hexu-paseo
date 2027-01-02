# Built-in Plugins

This workspace (`@getpaseo/builtin-plugins`) contains the 21 built-in server plugins shipped with the Paseo / Hexu daemon.

## Layout & Registration

Each subdirectory under `plugins/` is a standalone plugin package containing:

- `paseo-plugin.json`: manifest read by both Paseo (`packages/server/src/server/plugins/manifest.ts`) and Hexu (`hexu-core` plugin discovery).
- `index.server.ts`: daemon server entrypoint exporting `contribute(server: PluginServerContext)`.
- Optional `icon.svg`: runtime SVG icon referenced by `registerProvider` / `registerUsageSource` registrations (not `manifest.icon`, which only accepts a package-relative `.png` path).

Every built-in plugin must be listed in both:

- `plugins/native-registry.ts`
- `packages/server/src/server/plugins/builtin/index.ts`

## Manifest Metadata Standards (Paseo + Hexu)

Keep every `paseo-plugin.json` dual-compatible with Paseo and Hexu:

- `id`: required, matches the directory name, matches `^[a-z][a-z0-9-]*$`, max 128 bytes, and must not be `"paseo"`.
- `name`: concise, single-line human display name.
- `description`: concise, accurate plain-text summary of what the plugin registers.
- `requirements.paseo`: valid npm semver range (for example, `">=0.11.0"`). Do not add unknown keys under `requirements` (Paseo logs warnings and strips unknown requirement keys).
- `icon` / `media`: optional; if declared, `icon` must be a safe package-relative `.png` path and every relative `media` asset must exist inside the plugin directory.
- `managerActions`: if a plugin exposes Manager RPC actions, classify every visible action with explicit `"effect": "read" | "change"` and a clear `description`.

## Validation & Tests

### Automated Pre-PR Validation

Run the zero-dependency manifest validator from the repository root to verify all 58 Paseo built-in (`plugins/*`, 21) and example (`plugin-examples/*`, 37) manifests locally in under 200 ms:

```bash
# Validate all 58 Paseo built-in and example manifests
node scripts/check-paseo-plugins.mjs

# Run built-in positive and negative validator self-tests (no repo mutation)
node scripts/check-paseo-plugins.mjs --self-test

# Emit structured JSON report to stdout
node scripts/check-paseo-plugins.mjs --json
```

Run unit tests for the built-in plugins:

```bash
npm run test --workspace=@getpaseo/builtin-plugins
npm run typecheck --workspace=@getpaseo/builtin-plugins
```

Validate all manifests against the Paseo manifest loader (`packages/server/src/server/plugins/manifest.test.ts` and `packages/server/src/server/plugins/builtin/index.test.ts`) and the Hexu manifest validator (`hexu-core/scripts/check-plugin-manifests.mjs`).
