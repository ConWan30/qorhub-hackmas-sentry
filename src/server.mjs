// Zero-Dependency HTTP Server for QorHub Receipt Sentry (Node.js 22+)
// Listens on PORT (default 8080) and exposes both the editorial dashboard and JSON API.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getKernelMeta, getVerifier } from "./kernel.mjs";
import { DurableLedger } from "./ledger.mjs";
import { ReceiptSentryAgent } from "./sentry.mjs";
import { SpritesGitHubGateway, auditZeroSecretEnv } from "./sprites-gateway.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "..", "public");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body exceeds 2 MB limit."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("Invalid JSON request body."));
      }
    });
    req.on("error", reject);
  });
}

function serveStatic(res, reqPath) {
  const clean = reqPath === "/" ? "/index.html" : reqPath;
  const resolved = path.resolve(PUBLIC_DIR, "." + clean);
  if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== path.join(PUBLIC_DIR, "index.html")) {
    sendJson(res, 403, { ok: false, error: "Forbidden" });
    return;
  }
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    sendJson(res, 404, { ok: false, error: "Not found" });
    return;
  }
  const ext = path.extname(resolved).toLowerCase();
  const data = fs.readFileSync(resolved);
  res.writeHead(200, {
    "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
    "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=300",
    "Content-Length": data.length,
  });
  res.end(data);
}

export function createSentryServer(options = {}) {
  // Warm up real Rust-to-Wasm kernel immediately so SHA-256 check runs at boot.
  getVerifier();

  const ledger = new DurableLedger(options.ledgerPath);
  const gateway = new SpritesGitHubGateway({
    gatewayBase: options.gatewayBase,
    connectionId: options.connectionId,
    demoMode: options.demoMode,
  });
  const agent = new ReceiptSentryAgent({
    gateway,
    ledger,
    watchRepo: options.watchRepo !== undefined ? options.watchRepo : (process.env.WATCH_REPO || ""),
    patrolIntervalMs:
      options.patrolIntervalMs !== undefined
        ? options.patrolIntervalMs
        : Number(process.env.PATROL_INTERVAL_MS || 0),
  });
  agent.startPatrol();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://localhost");
      const pathname = url.pathname;

      if (req.method === "GET" && pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === "GET" && pathname === "/healthz") {
        sendJson(res, 200, { ok: true, status: "ready", wasmSha256: getKernelMeta().wasmSha256 });
        return;
      }

      if (req.method === "GET" && pathname === "/api/status") {
        sendJson(res, 200, {
          ok: true,
          service: "qorhub-hackmas-sentry",
          version: "0.1.0",
          kernel: getKernelMeta(),
          zeroSecret: auditZeroSecretEnv(options.env || process.env),
          gateway: {
            mode: gateway.demoMode ? "local_demo_gateway" : "sprites_connector_gateway",
            endpointBase: gateway.getEndpointBase(),
            recentRequests: gateway.getRecentRequests(),
          },
          patrol: agent.getPatrolStatus(),
          ledger: ledger.getSummary(),
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/ledger") {
        const limit = Number(url.searchParams.get("limit") || 50);
        sendJson(res, 200, {
          ok: true,
          summary: ledger.getSummary(),
          entries: ledger.list(limit),
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/check-scenario") {
        const body = await readJsonBody(req);
        const scenario = String(body.scenario || "pass");
        const allowed = new Set(["pass", "mutated_head", "missing_policy", "conformance"]);
        if (!allowed.has(scenario)) {
          sendJson(res, 400, { ok: false, error: `Unknown scenario: ${scenario}` });
          return;
        }
        const result = agent.runScenario(scenario);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/check-custom") {
        const body = await readJsonBody(req);
        if (!body.bundleJson) {
          sendJson(res, 400, { ok: false, error: "bundleJson is required." });
          return;
        }
        const result = agent.runCustomCheck({
          bundleJson: body.bundleJson,
          headSha: body.headSha || "",
          treeSha256: body.treeSha256 || "",
          policyJson: body.policyJson || "",
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/scan") {
        const body = await readJsonBody(req);
        const repo = String(body.repo || "ConWan30/qorhub-demo-target").trim();
        const ref = String(body.ref || "").trim();
        const result = await agent.scanRepository({ repo, ref });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/api/post-report") {
        const body = await readJsonBody(req);
        const repo = String(body.repo || "ConWan30/qorhub-demo-target").trim();
        const issueNumber = Number(body.issueNumber || 42);
        const scanResult = body.scanResult || (await agent.scanRepository({ repo }));
        const result = await agent.postReport({ repo, issueNumber, scanResult });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "GET") {
        serveStatic(res, pathname);
        return;
      }

      sendJson(res, 405, { ok: false, error: "Method not allowed" });
    } catch (err) {
      sendJson(res, err.status && err.status >= 400 && err.status < 600 ? err.status : 500, {
        ok: false,
        error: err.message || "Internal server error",
      });
    }
  });

  server.on("close", () => {
    agent.stopPatrol();
  });

  return { server, agent, gateway, ledger };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || 8080);
  const host = process.env.HOST || "0.0.0.0";
  const { server } = createSentryServer();
  server.listen(port, host, () => {
    const meta = getKernelMeta();
    const audit = auditZeroSecretEnv();
    console.log(`[qorhub-hackmas-sentry] listening on http://${host}:${port}`);
    console.log(`[qorhub-hackmas-sentry] wasm sha256: ${meta.wasmSha256}`);
    console.log(`[qorhub-hackmas-sentry] gateway: ${audit.gatewayMode} -> ${audit.gatewayEndpoint}`);
    console.log(`[qorhub-hackmas-sentry] zero-secret boundary: ${audit.zeroSecretBoundary ? "CLEAN (0 GitHub tokens in env)" : "WARNING"}`);
  });
}
