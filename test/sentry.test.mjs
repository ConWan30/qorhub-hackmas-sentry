// Automated test suite for QorHub Receipt Sentry (pure Node.js built-ins)
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { checkSampleScenario, getSampleBundleData } from "../src/kernel.mjs";
import { auditZeroSecretEnv } from "../src/sprites-gateway.mjs";
import { createSentryServer } from "../src/server.mjs";

async function listenEphemeral(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}`;
}

async function runTests() {
  let passed = 0;
  async function test(name, fn) {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  }

  // 1. All 4 real Rust-to-Wasm cryptographic scenarios
  await test("Wasm scenario 1: Passing Receipt (PASS)", async () => {
    const res = checkSampleScenario("pass");
    assert.equal(res.pass, true);
    assert.equal(res.code, "CRYPTOGRAPHIC_CHAIN_VALID_UNANCHORED");
    assert.match(res.wasmSha256, /^[0-9a-f]{64}$/);
  });

  await test("Wasm scenario 2: Mutated Head SHA (FAIL_SOD_VIOLATION / HEAD_SHA_MISMATCH)", async () => {
    const res = checkSampleScenario("mutated_head");
    assert.equal(res.pass, false);
    assert.equal(res.code, "FAIL_SOD_VIOLATION");
    assert.ok(String(res.explanation).includes("HEAD_SHA_MISMATCH"));
  });

  await test("Wasm scenario 3: Missing Policy Pin (DUAL_PIN_REQUIRED)", async () => {
    const res = checkSampleScenario("missing_policy");
    assert.equal(res.pass, false);
    assert.equal(res.code, "DUAL_PIN_REQUIRED");
  });

  await test("Wasm scenario 4: 34-Vector Conformance Suite (34 / 34 PASS)", async () => {
    const res = checkSampleScenario("conformance");
    assert.equal(res.pass, true);
    assert.equal(res.passed, 34);
    assert.equal(res.failed, 0);
    assert.equal(res.total, 34);
  });

  // 2. Zero-secret environment audit
  await test("Zero-secret audit confirms 0 GitHub tokens on clean env and flags injected token", async () => {
    const clean = auditZeroSecretEnv({ PATH: "/usr/bin", PORT: "8080", GITHUB_CONNECTION_ID: "conn_test_123" });
    assert.equal(clean.zeroSecretBoundary, true);
    assert.equal(clean.githubSecretCount, 0);
    assert.equal(clean.gatewayMode, "sprites_connector_gateway");

    const dirty = auditZeroSecretEnv({ GITHUB_TOKEN: "ghp_should_never_be_here" });
    assert.equal(dirty.zeroSecretBoundary, false);
    assert.equal(dirty.githubSecretCount, 1);
  });

  // 3. Real HTTP Sprites Gateway proxy test (zero Authorization header sent from Sprite!)
  await test("Sprites Gateway proxy routes to /v1/gateway/github/<id>/... with zero Authorization header", async () => {
    const sample = getSampleBundleData();
    const observedRequests = [];
    const encode = (s) => Buffer.from(s, "utf8").toString("base64");

    const mockGateway = http.createServer((req, res) => {
      observedRequests.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization || null,
      });
      const send = (status, data) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      };

      if (req.url === "/v1/gateway/github/conn_hackmas_99/repos/acme/demo") {
        return send(200, { full_name: "acme/demo", default_branch: "main" });
      }
      if (req.url.startsWith("/v1/gateway/github/conn_hackmas_99/repos/acme/demo/commits")) {
        return send(200, [{ sha: sample.headSha, commit: { message: "feat: receipt", author: { date: "2026-12-26T00:00:00Z" } } }]);
      }
      if (req.url.startsWith("/v1/gateway/github/conn_hackmas_99/repos/acme/demo/pulls")) {
        return send(200, []);
      }
      if (req.url.startsWith("/v1/gateway/github/conn_hackmas_99/repos/acme/demo/contents/.qorhub/receipts?")) {
        return send(200, [
          { name: "ok.qor.bundle.v2.json", path: ".qorhub/receipts/ok.qor.bundle.v2.json", type: "file" },
          { name: "ok.pins.json", path: ".qorhub/receipts/ok.pins.json", type: "file" },
          { name: "unpinned.qor.bundle.v2.json", path: ".qorhub/receipts/unpinned.qor.bundle.v2.json", type: "file" },
        ]);
      }
      if (req.url.includes("ok.qor.bundle.v2.json") || req.url.includes("unpinned.qor.bundle.v2.json")) {
        return send(200, { encoding: "base64", content: encode(sample.bundleText) });
      }
      if (req.url.includes("ok.pins.json")) {
        return send(200, {
          encoding: "base64",
          content: encode(JSON.stringify({ head_sha: sample.headSha, tree_sha256: sample.treeSha256, policy_json: sample.policyJson })),
        });
      }
      return send(404, { message: "not found" });
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qorhub-sentry-test-"));
    const ledgerPath = path.join(tmpDir, "sentry-ledger.jsonl");

    const gatewayUrl = await listenEphemeral(mockGateway);
    const { server } = createSentryServer({
      ledgerPath,
      gatewayBase: gatewayUrl,
      connectionId: "conn_hackmas_99",
      demoMode: false,
      env: { PORT: "0", SPRITES_GATEWAY_BASE: gatewayUrl, GITHUB_CONNECTION_ID: "conn_hackmas_99" },
    });
    const sentryUrl = await listenEphemeral(server);

    try {
      const scanResp = await fetch(`${sentryUrl}/api/scan`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repo: "acme/demo" }),
      });
      assert.equal(scanResp.status, 200);
      const scanData = await scanResp.json();
      assert.equal(scanData.ok, true);
      assert.equal(scanData.receiptsFound, 2);
      assert.equal(scanData.passedCount, 1);
      assert.equal(scanData.failedCount, 1);

      // Assert EVERY outbound call hit /v1/gateway/github/conn_hackmas_99/... with ZERO Authorization header
      assert.ok(observedRequests.length >= 5);
      for (const req of observedRequests) {
        assert.ok(req.url.startsWith("/v1/gateway/github/conn_hackmas_99/"), `Unexpected URL: ${req.url}`);
        assert.equal(req.authorization, null, "Sprite must NEVER send an Authorization header");
      }
    } finally {
      server.close();
      mockGateway.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 4. Durable JSONL ledger persistence across server restarts
  await test("Durable JSONL ledger persists entries and SHA-256 chain across server restarts", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qorhub-ledger-test-"));
    const ledgerPath = path.join(tmpDir, "sentry-ledger.jsonl");

    const first = createSentryServer({ ledgerPath, demoMode: true });
    const url1 = await listenEphemeral(first.server);
    let chainAfterFirst = "";
    try {
      const r1 = await fetch(`${url1}/api/check-scenario`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scenario: "pass" }),
      });
      assert.equal(r1.status, 200);
      const r2 = await fetch(`${url1}/api/check-scenario`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scenario: "mutated_head" }),
      });
      assert.equal(r2.status, 200);
      const led1 = await (await fetch(`${url1}/api/ledger`)).json();
      assert.equal(led1.summary.totalEntries, 2);
      assert.equal(led1.summary.passedCount, 1);
      assert.equal(led1.summary.failedCount, 1);
      chainAfterFirst = led1.summary.chainHeadHash;
    } finally {
      first.server.close();
    }

    // Restart a brand new server pointing at the same ledgerPath
    const second = createSentryServer({ ledgerPath, demoMode: true });
    const url2 = await listenEphemeral(second.server);
    try {
      const led2 = await (await fetch(`${url2}/api/ledger`)).json();
      assert.equal(led2.summary.totalEntries, 2);
      assert.equal(led2.summary.chainHeadHash, chainAfterFirst);

      // Append a 3rd entry and confirm prevHash links to chainAfterFirst
      const r3 = await fetch(`${url2}/api/check-scenario`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scenario: "conformance" }),
      });
      const d3 = await r3.json();
      assert.equal(d3.ledgerEntry.seq, 3);
      assert.equal(d3.ledgerEntry.prevHash, chainAfterFirst);
    } finally {
      second.server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  console.log(`\nAll ${passed} tests passed.`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
