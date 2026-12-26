// Autonomous QorHub Receipt Sentry Agent
// Discovers *.qor.bundle.v2.json receipts via the zero-secret Sprites GitHub Connector,
// runs QorHub's real Rust-to-Wasm ML-DSA-65 + Ed25519 kernel fail-closed, and records
// every outcome into the Sprite's durable JSONL ledger.

import { checkBundle, checkSampleScenario, getKernelMeta } from "./kernel.mjs";

function parseRepoSlug(slug) {
  const cleaned = String(slug || "").trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "");
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length !== 2) {
    throw new Error(`Invalid repository slug "${slug}". Expected "owner/repo".`);
  }
  return { owner: parts[0], repo: parts[1], fullName: `${parts[0]}/${parts[1]}` };
}

function decodeGitHubContent(fileObj) {
  if (!fileObj || typeof fileObj.content !== "string") {
    return "";
  }
  if (fileObj.encoding === "base64") {
    return Buffer.from(fileObj.content.replace(/\s+/g, ""), "base64").toString("utf8");
  }
  return fileObj.content;
}

export class ReceiptSentryAgent {
  constructor({ gateway, ledger, watchRepo = "", patrolIntervalMs = 0 }) {
    this.gateway = gateway;
    this.ledger = ledger;
    this.watchRepo = String(watchRepo || "").trim();
    this.patrolIntervalMs = Number(patrolIntervalMs || 0);
    this.patrolTimer = null;
    this.lastPatrolAt = null;
    this.lastPatrolResult = null;
    this.startedAt = new Date().toISOString();
  }

  startPatrol() {
    if (!this.watchRepo || this.patrolIntervalMs < 5000) return;
    if (this.patrolTimer) return;
    this.patrolTimer = setInterval(() => {
      this.runPatrolTick().catch((err) => {
        this.lastPatrolResult = { ok: false, error: err.message, at: new Date().toISOString() };
      });
    }, this.patrolIntervalMs);
    if (typeof this.patrolTimer.unref === "function") {
      this.patrolTimer.unref();
    }
  }

  stopPatrol() {
    if (this.patrolTimer) {
      clearInterval(this.patrolTimer);
      this.patrolTimer = null;
    }
  }

  async runPatrolTick() {
    if (!this.watchRepo) return null;
    const scan = await this.scanRepository({ repo: this.watchRepo });
    this.lastPatrolAt = new Date().toISOString();
    this.lastPatrolResult = {
      ok: true,
      repo: scan.repo,
      receiptsChecked: scan.results.length,
      passed: scan.passedCount,
      failed: scan.failedCount,
      at: this.lastPatrolAt,
    };
    return scan;
  }

  runScenario(scenario) {
    const result = checkSampleScenario(scenario);
    const ledgerEntry = this.ledger.append({
      kind: scenario === "conformance" ? "conformance" : "scenario",
      scenario: result.scenario,
      pass: result.pass,
      verdict: result.verdict,
      code: result.code,
      label: result.scenarioLabel,
      explanation: result.explanation,
      elapsedMs: result.elapsedMs,
      wasmSha256: result.wasmSha256,
      gatewayEndpoint: "local-wasm-kernel",
    });
    return { ...result, ledgerEntry };
  }

  runCustomCheck(input) {
    const result = checkBundle(input);
    const ledgerEntry = this.ledger.append({
      kind: "custom",
      scenario: "custom",
      pass: result.pass,
      verdict: result.verdict,
      code: result.code,
      label: result.scenarioLabel,
      explanation: result.explanation,
      elapsedMs: result.elapsedMs,
      wasmSha256: result.wasmSha256,
      gatewayEndpoint: "local-wasm-kernel",
    });
    return { ...result, ledgerEntry };
  }

  async scanRepository({ repo, ref = "" }) {
    const { owner, repo: repoName, fullName } = parseRepoSlug(repo);
    const t0 = performance.now();

    const [repoInfo, commits, pulls] = await Promise.all([
      this.gateway.getRepo(owner, repoName),
      this.gateway.listCommits(owner, repoName, 5).catch(() => []),
      this.gateway.listPulls(owner, repoName, 5).catch(() => []),
    ]);

    const targetRef = ref || repoInfo?.default_branch || "main";
    let receiptFiles = [];
    const sidecarMap = new Map();

    // Check .qorhub/receipts first, then repo root for *.qor.bundle.v2.json
    const candidateDirs = [".qorhub/receipts", ""];
    for (const dir of candidateDirs) {
      try {
        const listing = await this.gateway.getContents(owner, repoName, dir, targetRef);
        if (Array.isArray(listing)) {
          for (const item of listing) {
            if (item.type !== "file") continue;
            if (item.name.endsWith(".qor.bundle.v2.json") || item.name.endsWith(".receipt.json")) {
              receiptFiles.push(item);
            } else if (item.name.endsWith(".pins.json")) {
              const stem = item.name.replace(/\.pins\.json$/, "");
              sidecarMap.set(`${dir ? dir + "/" : ""}${stem}`, item.path);
            }
          }
        }
      } catch {
        // Directory absent in target repo; continue fail-closed
      }
      if (receiptFiles.length > 0) break;
    }

    const results = [];
    for (const file of receiptFiles) {
      const fileContentObj = await this.gateway.getContents(owner, repoName, file.path, targetRef);
      const bundleText = decodeGitHubContent(fileContentObj);

      // Look for sidecar .pins.json or inline _pins (missing pins -> fail-closed DUAL_PIN_REQUIRED)
      const stemPath = file.path
        .replace(/\.qor\.bundle\.v2\.json$/, "")
        .replace(/\.receipt\.json$/, "");
      let pins = { head_sha: "", tree_sha256: "", policy_json: "" };
      if (sidecarMap.has(stemPath)) {
        try {
          const pinObj = await this.gateway.getContents(owner, repoName, sidecarMap.get(stemPath), targetRef);
          const parsedPins = JSON.parse(decodeGitHubContent(pinObj));
          pins = {
            head_sha: parsedPins.head_sha || "",
            tree_sha256: parsedPins.tree_sha256 || "",
            policy_json:
              typeof parsedPins.policy_json === "string"
                ? parsedPins.policy_json
                : parsedPins.policy_json
                ? JSON.stringify(parsedPins.policy_json)
                : "",
          };
        } catch {
          // Malformed pin sidecar -> leave empty so kernel fails closed
        }
      }

      const verdict = checkBundle({
        bundleJson: bundleText,
        headSha: pins.head_sha,
        treeSha256: pins.tree_sha256,
        policyJson: pins.policy_json,
        scenario: "repo_scan",
        scenarioLabel: `${fullName}:${file.path}`,
      });

      const ledgerEntry = this.ledger.append({
        kind: "repo_scan",
        repo: fullName,
        path: file.path,
        scenario: "repo_scan",
        pass: verdict.pass,
        verdict: verdict.verdict,
        code: verdict.code,
        label: file.name,
        explanation: verdict.explanation,
        elapsedMs: verdict.elapsedMs,
        wasmSha256: verdict.wasmSha256,
        gatewayEndpoint: this.gateway.getEndpointBase(),
      });

      results.push({
        fileName: file.name,
        filePath: file.path,
        sidecarPinsFound: sidecarMap.has(stemPath),
        ...verdict,
        ledgerEntryId: ledgerEntry.id,
      });
    }

    const passedCount = results.filter((r) => r.pass).length;
    const failedCount = results.filter((r) => !r.pass).length;
    const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;

    return {
      ok: true,
      repo: fullName,
      ref: targetRef,
      gatewayMode: this.gateway.demoMode ? "local_demo_gateway" : "sprites_connector_gateway",
      gatewayEndpoint: this.gateway.getEndpointBase(),
      recentCommits: (commits || []).slice(0, 3).map((c) => ({
        sha: c.sha,
        message: (c.commit?.message || "").split("\n")[0],
        date: c.commit?.author?.date || null,
      })),
      openPulls: (pulls || []).slice(0, 3).map((p) => ({
        number: p.number,
        title: p.title,
        headSha: p.head?.sha || "",
        url: p.html_url || "",
      })),
      receiptsFound: results.length,
      passedCount,
      failedCount,
      results,
      elapsedMs,
      scannedAt: new Date().toISOString(),
    };
  }

  async postReport({ repo, issueNumber, scanResult }) {
    const { owner, repo: repoName, fullName } = parseRepoSlug(repo);
    const num = Number(issueNumber);
    if (!Number.isInteger(num) || num <= 0) {
      throw new Error("issueNumber must be a positive integer.");
    }
    const meta = getKernelMeta();
    const rows = (scanResult?.results || []).map(
      (r) => `| \`${r.fileName}\` | **${r.pass ? "PASS" : "FAIL"}** | \`${r.code}\` | ${r.elapsedMs} ms |`
    );
    const table =
      rows.length > 0
        ? [
            "| Receipt File | Status | Code | Time |",
            "| --- | --- | --- | --- |",
            ...rows,
          ].join("\n")
        : "_No `qor.bundle.v2` receipt files were found in this scan._";

    const markdown = [
      "### QorHub Receipt Sentry — Fail-Closed Check Report",
      "",
      `- **Repository:** \`${fullName}\``,
      `- **Wasm Kernel SHA-256:** \`${meta.wasmSha256}\``,
      `- **GitHub Transport:** Fly.io Sprites Connector Gateway (0 GitHub tokens inside Sprite VM)`,
      "",
      table,
      "",
      "_Checked offline inside a hardware-isolated Fly.io Sprite with QorHub ML-DSA-65 + Ed25519 WebAssembly._",
    ].join("\n");

    const posted = await this.gateway.postIssueComment(owner, repoName, num, markdown);
    const ledgerEntry = this.ledger.append({
      kind: "report_posted",
      repo: fullName,
      path: `issues/${num}/comments`,
      scenario: "post_report",
      pass: true,
      verdict: "REPORT_POSTED",
      code: "GITHUB_COMMENT_CREATED",
      label: `Posted report to ${fullName}#${num}`,
      explanation: posted.html_url || "Comment created through Sprites Connector gateway.",
      elapsedMs: 0,
      wasmSha256: meta.wasmSha256,
      gatewayEndpoint: this.gateway.getEndpointBase(),
    });

    return { ok: true, comment: posted, ledgerEntry };
  }

  getPatrolStatus() {
    return {
      startedAt: this.startedAt,
      watchRepo: this.watchRepo || null,
      patrolIntervalMs: this.patrolIntervalMs,
      patrolActive: Boolean(this.patrolTimer),
      lastPatrolAt: this.lastPatrolAt,
      lastPatrolResult: this.lastPatrolResult,
    };
  }
}
