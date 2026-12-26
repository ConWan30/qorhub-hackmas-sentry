// Durable Append-Only JSONL Ledger on the Sprite's persistent root disk.
// Survives Sprite sleep/wake cycles and process restarts with SHA-256 chain continuity.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const GENESIS_HASH = "0".repeat(64);

function resolveDefaultLedgerPath() {
  if (process.env.LEDGER_PATH) {
    return path.resolve(process.env.LEDGER_PATH);
  }
  try {
    fs.accessSync("/data", fs.constants.W_OK);
    return "/data/sentry-ledger.jsonl";
  } catch {
    return path.resolve(process.cwd(), "data", "sentry-ledger.jsonl");
  }
}

export class DurableLedger {
  constructor(filePath = resolveDefaultLedgerPath()) {
    this.filePath = path.resolve(filePath);
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.entries = [];
    this.chainHeadHash = GENESIS_HASH;
    this.load();
  }

  load() {
    this.entries = [];
    this.chainHeadHash = GENESIS_HASH;
    if (!fs.existsSync(this.filePath)) {
      return;
    }
    const raw = fs.readFileSync(this.filePath, "utf8");
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        this.entries.push(parsed);
        if (typeof parsed.entryHash === "string" && parsed.entryHash.length === 64) {
          this.chainHeadHash = parsed.entryHash;
        }
      } catch {
        // Ignore partial trailing line on abrupt disk stop
      }
    }
  }

  append(record) {
    const seq = this.entries.length + 1;
    const prevHash = this.chainHeadHash;
    const core = {
      id: crypto.randomUUID(),
      seq,
      timestamp: new Date().toISOString(),
      kind: record.kind || "check",
      repo: record.repo || null,
      path: record.path || null,
      scenario: record.scenario || null,
      pass: typeof record.pass === "boolean" ? record.pass : null,
      verdict: record.verdict || "RECORDED",
      code: record.code || "OK",
      label: record.label || record.verdict || "RECORDED",
      explanation: record.explanation || "",
      elapsedMs: typeof record.elapsedMs === "number" ? record.elapsedMs : 0,
      wasmSha256: record.wasmSha256 || null,
      gatewayEndpoint: record.gatewayEndpoint || null,
      prevHash,
    };
    const entryHash = crypto
      .createHash("sha256")
      .update(JSON.stringify(core))
      .digest("hex");

    const entry = { ...core, entryHash };
    fs.appendFileSync(this.filePath, JSON.stringify(entry) + "\n", "utf8");
    this.entries.push(entry);
    this.chainHeadHash = entryHash;
    return entry;
  }

  list(limit = 50) {
    const n = Math.max(1, Math.min(200, Number(limit) || 50));
    return this.entries.slice(-n).reverse();
  }

  getSummary() {
    let passed = 0;
    let failed = 0;
    for (const e of this.entries) {
      if (e.pass === true) passed += 1;
      else if (e.pass === false) failed += 1;
    }
    const last = this.entries.length > 0 ? this.entries[this.entries.length - 1] : null;
    return {
      ledgerPath: this.filePath,
      totalEntries: this.entries.length,
      passedCount: passed,
      failedCount: failed,
      chainHeadHash: this.chainHeadHash,
      lastEntryAt: last ? last.timestamp : null,
    };
  }
}
