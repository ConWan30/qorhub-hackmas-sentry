# QorHub Receipt Sentry

A personal autonomous agent built for **Fly.io Hack-mas 2026** that runs inside a hardware-isolated **Fly.io Sprite** and checks post-quantum `qor.bundle.v2` handoff receipts fail-closed without holding any GitHub token inside the VM.

## Why This Pairs With Fly.io Sprites

Fly.io Sprites keep credentials off the agent VM by routing external API calls through the **Sprites Connector Gateway** (`http://sprite.internal/v1/gateway/github/<connection-id>`). QorHub checks multi-party software handoff receipts (`ML-DSA-65` + `Ed25519` + Separation-of-Duties + dual commit pins) fail-closed in local WebAssembly.

Together, the agent cannot leak a GitHub credential even if compromised, and cannot accept a drifted commit or unpinned policy receipt even when offline.

```
+-------------------------------------------------------------------+
|  Fly.io Hardware-Isolated Sprite VM (0 GitHub Tokens in env/disk) |
|                                                                   |
|  [Autonomous Patrol / HTTP API :8080]                             |
|        |                                                          |
|        | 1. Fetch commits, PRs, .qorhub/receipts/*.json           |
|        |    (NO Authorization header sent from Sprite)            |
|        v                                                          |
|  [Sprites Connector Gateway] ---> Fly Gateway injects OAuth ---> GitHub REST API
|        |                                                          |
|        | 2. Fail-closed ML-DSA-65 + Ed25519 + SoD + Dual-Pin      |
|        v                                                          |
|  [QorHub Rust-to-Wasm Kernel]  (SHA-256 pinned qor-verify-wasm)   |
|        |                                                          |
|        | 3. Append SHA-256-chained verdict                        |
|        v                                                          |
|  [Durable Sprite Disk Ledger]  (/data/sentry-ledger.jsonl)        |
+-------------------------------------------------------------------+
```

## Key Capabilities

- **Zero-Secret Sprites Connector Client (`src/sprites-gateway.mjs`):**
  - Routes every GitHub REST call to `SPRITES_GATEWAY_BASE/v1/gateway/github/${GITHUB_CONNECTION_ID}/...` (defaults to Sprites 2 `http://sprite.internal`, also supports Sprites 1 `https://api.sprites.dev`).
  - Never reads or stores `GITHUB_TOKEN` / `GH_TOKEN`. Exposes a real-time **Zero-Secret Audit** panel and outbound gateway trace confirming `authHeaderSentFromSprite: false`.
  - Includes a built-in **Local Demo Gateway** (`DEMO_MODE=1`) so anyone can run and inspect the full autonomous loop locally before connecting OAuth.
- **Real Post-Quantum Cryptographic Kernel (`src/kernel.mjs` + `wasm/`):**
  - Runs QorHub's SHA-256-pinned Rust-to-Wasm `qor-verify-wasm` engine (ML-DSA-65 + Ed25519 + JCS canonicalization + SoD + dual commit pins) directly in Node.js 22+ with zero runtime npm dependencies.
  - Also pins the SHA-256 digest of the prebuilt Linux `qor-inspector-mcp-linux-x86_64.tar.gz` release asset from [`ConWan30/qorhub@v2.0.0-rc.2`](https://github.com/ConWan30/qorhub/releases/tag/v2.0.0-rc.2).
- **Durable SHA-256-Chained Disk Ledger (`src/ledger.mjs`):**
  - Persists every check, conformance sweep, repository scan, and posted report to `/data/sentry-ledger.jsonl` so history survives Sprite sleeps and restarts.
- **Editorial Web Dashboard (`public/`):**
  - Warm-paper QorHub dashboard with animated 3-node pipeline, 4-scenario instant workbench (`Passing Receipt`, `Mutated Head SHA`, `Missing Policy Pin`, `34-Vector Conformance Suite`), custom bundle checker, GitHub repo scanner, and durable ledger viewer.

## Quickstart (Local Demo Mode)

Requires **Node.js 22+** and **zero npm installs**:

```bash
git clone https://github.com/ConWan30/qorhub-hackmas-sentry.git
cd qorhub-hackmas-sentry
DEMO_MODE=1 node src/server.mjs
# Open http://localhost:8080
```

Run the automated test suite:

```bash
node test/sentry.test.mjs
```

## Deploy to a Fly.io Sprite

1. Create a GitHub connector in Fly.io Sprites and copy its `GITHUB_CONNECTION_ID`.
2. Deploy with one command:

```bash
SPRITE_NAME=qorhub-sentry \
GITHUB_CONNECTION_ID=conn_your_id_here \
WATCH_REPO=ConWan30/qorhub \
./deploy/setup-sprite.sh
```

## HTTP API

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/healthz` | Readiness check + pinned Wasm SHA-256 |
| `GET` | `/api/status` | Kernel metadata, zero-secret env audit, gateway trace, patrol & ledger summary |
| `GET` | `/api/ledger?limit=50` | Recent durable JSONL ledger entries + chain head SHA-256 |
| `POST` | `/api/check-scenario` | Run `pass`, `mutated_head`, `missing_policy`, or `conformance` |
| `POST` | `/api/check-custom` | Run fail-closed check on custom `bundleJson`, `headSha`, `treeSha256`, `policyJson` |
| `POST` | `/api/scan` | Scan `owner/repo` receipts via the Sprites GitHub Connector gateway |
| `POST` | `/api/post-report` | Post a Markdown check summary comment to an issue/PR via the Sprites Connector |

## License

Dual-licensed under **MIT** or **Apache-2.0** (see `LICENSE-MIT` and `LICENSE-APACHE`).
