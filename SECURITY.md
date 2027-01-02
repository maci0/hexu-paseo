# Security policy

## Summary

This document defines the trust boundaries, cryptographic protections, sandbox limits, and vulnerability reporting process for `hexuai/hexu-paseo` (`0.23.3-hexu`). Your code stays on your machine: the daemon runs locally or on infrastructure you control, and clients (`hexu-ui`, `hexu` CLI, or compatible Paseo clients) connect over local IPC, direct WebSocket, or the optional end-to-end encrypted relay.

## Table of Contents

- [Connection architecture and gateway boundary](#connection-architecture-and-gateway-boundary)
- [Relay threat model](#relay-threat-model)
- [Local daemon trust boundary](#local-daemon-trust-boundary)
- [DNS rebinding protection](#dns-rebinding-protection)
- [Plugin and WebAssembly isolation](#plugin-and-webassembly-isolation)
- [HTML file preview](#html-file-preview)
- [Agent authentication, forge trust, and mobile push](#agent-authentication-forge-trust-and-mobile-push)
- [Reporting vulnerabilities](#reporting-vulnerabilities)

## Connection architecture and gateway boundary

In Hexu, `hexu-server` (the Tokio gateway) supervises `hexu-paseo-daemon` and `hexu-paseo-worker`, forwarding loopback TCP client connections (`127.0.0.1:6767` by default) to the worker over a private loopback port while the backend handles external, Unix socket, named pipe, and relay listeners directly (see [docs/hexu/architecture.md](docs/hexu/architecture.md)).

Clients connect to the daemon over WebSocket in two ways:

- **Relay connection:** The daemon connects outbound to the relay server and clients meet it there with no open inbound ports.
- **Direct connection:** The daemon listens on a configured network address or local socket and clients connect directly.

## Relay threat model

The relay is treated as untrusted. All application traffic between clients and the daemon is end-to-end encrypted so a compromised relay cannot read code, read messages, or modify traffic without detection.

### Handshake and encryption

1. On first run, the daemon generates a persistent Curve25519 keypair and stores it at `$PASEO_HOME/daemon-keypair.json` with mode `0600`.
2. The pairing URL (rendered as a QR code or opened directly) carries the daemon's public key in its URL fragment (`#offer=...`). URL fragments are not sent to web servers.
3. A relay client generates fresh ephemeral keys and sends an `e2ee_hello` message. The daemon processes no application messages until the handshake completes.
4. Updated peers run a Noise `NK` handshake (`Noise_NK_25519_ChaChaPoly_SHA256`) keyed to the daemon's static key: `e2ee_hello` carries the first Noise message and `e2ee_ready` carries the second. Every subsequent frame is a counter-nonced ChaCha20-Poly1305 record. When either side predates protected mode, the session can fall back to the legacy construction (Curve25519 ECDH with XSalsa20-Poly1305 and random 24-byte nonces) only if `daemon.relay.requireProtectedSecurity` is explicitly set to `false` (default is `true`). See [docs/relay-endpoint-security.md](docs/relay-endpoint-security.md) for the exact wire mapping.

When both peers negotiate a frame codec (`frame_codecs`), frames of 1,024 bytes or more are compressed statelessly per frame before encryption with a hard 100 MiB decompression cap. `hello` and `server_info` are never compressed. Clients do not advertise codecs on loopback connections. As with any compression before encryption, compressed frame lengths remain observable to the relay.

The relay observes IP addresses, timing, message sizes, session IDs, and plaintext `e2ee_hello` / `e2ee_ready` public-key handshake frames. It cannot decrypt traffic, forge messages, impersonate the daemon (without the static private key), open a password-protected session without credentials inside the encrypted channel, or replay sessions in protected mode (fresh daemon ephemeral key plus strictly increasing frame counters).

### Trust model

Treat the QR code or pairing link like a secret because it anchors the daemon's public key. When a daemon password is configured, relay clients send it inside the encrypted `hello` message, so a leaked pairing link alone cannot admit an unauthorized client without the password, an invitation, or a saved sign-in.

Clients bind each saved host to one daemon key and show a "Host identity changed" warning displaying both fingerprints if the key changes. Never approve an unexpected key change unless you intentionally reset the host.

## Local daemon trust boundary

By default, the daemon binds to `127.0.0.1`. Without a configured password, any local process or forwarding tool able to reach that loopback port can control the daemon.

- **Password admission:** Set `auth.password` in `config.json` or `PASEO_PASSWORD` (stored bcrypt-hashed). WebSocket clients authenticate in `hello` before receiving session data; HTTP routes use bearer headers. `GET /api/health` and `OPTIONS` preflight are exempt, `/api/files/download` uses download tokens, and `/_internal/mcp/agents` requires an agent capability token or owner credential even when no daemon password is set. See [docs/permissions.md](docs/permissions.md#admission-order).
- **Local owner IPC:** CLI and desktop clients use the owner endpoint published in `$PASEO_HOME/paseo.pid` (with mode `0600` fallback `$PASEO_HOME/worker-owner-endpoint.json` during legacy supervisor upgrades). On Unix, the socket uses mode `0600` inside a `0700` user-owned runtime directory (`$XDG_RUNTIME_DIR/paseo/` or `os.tmpdir()/paseo-<uid>/`). On Windows, a per-run 128-bit random named pipe uses a user-restricted DACL (`readableAll: false`, `writableAll: false`). Never forward the owner IPC endpoint.
- **File API and `$PASEO_HOME` protection:** Connected clients act with the daemon user's filesystem access outside `$PASEO_HOME`, but the file API blocks every client (including owners, after resolving `..` and symlinks) from reading, writing, listing, watching, or downloading secret files in `$PASEO_HOME`: legacy `local-credential` files, `daemon-keypair.json`, `hub-relationship.json`, `hub-credentials.json`, `hosts.json`, and `terminal-worker/`. Scoped clients without `daemon.manage` and `access.manage` are restricted within `$PASEO_HOME` to `worktrees/` (or `worktrees.root` if inside `$PASEO_HOME`), `uploads/`, `paseo-attachments/`, `desktop-attachments/`, and `plans/`. Coding agents and terminals still run as the daemon user.
- **Untrusted cross-repo change requests:** Checking out a change request from another repository skips `paseo.json` setup, automatic terminals, named scripts, and teardown until you explicitly approve setup for that workspace.
- **Non-loopback exposure and Docker:** If you bind beyond loopback (`0.0.0.0`), expose via reverse proxy, or run in Docker (which runs as non-root user `paseo`), configure a strong password and restrict network access.

## DNS rebinding protection

Every HTTP request and WebSocket upgrade validates the `Host` header against an allowlist. By default, only `localhost`, `*.localhost`, and literal IPv4/IPv6 addresses are permitted. Configure additional allowed hosts via `hostnames` in `config.json` or `PASEO_HOSTNAMES` (comma-separated; leading `.` matches a domain and its subdomains; `true` disables the allowlist). Unrecognized `Host` headers receive `403 Host not allowed`.

## Plugin and WebAssembly isolation

- **TypeScript plugins:** Server code runs unsandboxed with the daemon user's privileges, and client code runs inside connected apps. Never enable untrusted TypeScript plugins.
- **WebAssembly server plugins (`WasmServerHost` ABI v1):** `server.wasm` executes inside a disposable per-plugin child process (`wasm-server-process.ts`) or packaged `hexu-paseo-wasm` helper with `env: {}`. Modules are capped at `512 KiB`, start functions are forbidden, memory is bounded to one 32-bit memory (`<= 256` pages / 16 MiB), tables to at most one `funcref` table (`<= 4,096` entries), messages to `512 KiB`, and imports strictly to four `env` functions (`hexu_host_log`, `hexu_host_kv_get`, `hexu_host_kv_set`, `hexu_host_now_ms`, max 128 calls/eval) with zero WASI or raw socket/filesystem access. KV storage is capped at 64 keys / 64 KiB and written atomically with mode `0600`.
- **WASM loopback HTTP capability:** Opt-in `loopbackHttp` binds exclusively to `127.0.0.1`, verifies loopback remote addresses, caps request bodies at `256 KiB`, exposes only explicitly requested environment variable keys (max 4), and limits provider turns to 16 per request.

## HTML file preview

Previewing `.html` files or plugin HTML frames loads the document in an opaque-origin sandbox permitting inline script and style while refusing remote assets, `fetch`/XHR/WebSocket, form posts, plugins, nested frames, top-window navigation, popups, DOM access, persistent storage, and cookies. On web and desktop, browsers still allow self-navigation (for example via `<meta http-equiv="refresh">`), which could exfiltrate content visible inside the preview itself; native WebViews intercept subsequent navigations on a best-effort basis. Open untrusted HTML files in `Source` view to inspect without executing markup.

## Agent authentication, forge trust, and mobile push

- **Agent credentials:** Each provider CLI manages its own authentication. The daemon runs agents in your user context and does not transmit provider API keys to external services.
- **Forge host trust:** The daemon communicates only with known cloud forge hosts or hosts to which the local forge CLI is already authenticated.
- **Mobile push notifications:** Push payloads travel directly from the daemon to Expo (`exp.host`) and APNs/FCM outside the E2EE relay (F-Droid builds exclude push services). Enable **Settings -> Notifications -> Hide notification previews** on mobile to strip text snippets, paths, and tool details on the daemon before dispatch.

## Reporting vulnerabilities

- **For `hexuai/hexu-paseo` security issues:** Report privately through [GitHub Security Advisories](https://github.com/hexuai/hexu-paseo/security/advisories/new). Do not disclose vulnerabilities in public issues or pull requests.
- **For issues shared with upstream `getpaseo/paseo`:** Coordinate disclosure with upstream maintainers as well (`hello@moboudra.com`).
