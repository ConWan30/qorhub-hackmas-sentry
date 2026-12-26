// QorHub Cryptographic Kernel Loader for Node.js 22+
// Runs QorHub's real Rust-to-Wasm ML-DSA-65 + Ed25519 kernel fail-closed with
// zero external npm dependencies, plus optional SHA-256-pinned Linux MCP binary support.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WASM_DIR = path.resolve(__dirname, "..", "wasm");

export const MCP_RELEASE_TAG = "v2.0.0-rc.2";
export const MCP_LINUX_ASSET = "qor-inspector-mcp-linux-x86_64.tar.gz";
export const MCP_LINUX_URL =
  `https://github.com/ConWan30/qorhub/releases/download/${MCP_RELEASE_TAG}/${MCP_LINUX_ASSET}`;
export const MCP_LINUX_SHA256 =
  "21b56cc3f0f076b378cb1eb37f35039b883ccd4c741b3fe0b86a6d66b3cf8ad0";

export const FAILURE_CATALOG = {
  CRYPTOGRAPHIC_CHAIN_VALID_UNANCHORED: {
    status: "PASS",
    summary:
      "KEL roots are pairwise disjoint, caller dual pins match, cached KEL chains check, and session seals match.",
    remediation:
      "No failure. This is an offline cryptographic check against caller-supplied pins; anchor receipts in your own transparency log if rollback protection is required.",
  },
  FAIL_SOD_VIOLATION: {
    status: "FAIL",
    summary:
      "Separation-of-duties or commit-pin check failed closed (for example, HEAD_SHA_MISMATCH or overlapping builder/reviewer KEL roots).",
    remediation:
      "Confirm the caller-pinned head_sha and tree_sha256 match the exact commit reviewed in the bundle, and ensure BUILDER, REVIEWER, WITNESS, and MERGE_AUTHORITY use disjoint key event logs.",
  },
  HEAD_SHA_MISMATCH: {
    status: "FAIL",
    summary:
      "The bundle's signed head_sha does not match the caller-pinned head_sha.",
    remediation:
      "Re-run the review against the target commit SHA and regenerate the qor.bundle.v2 handoff receipt, or update the caller's pinned head_sha.",
  },
  DUAL_PIN_REQUIRED: {
    status: "FAIL",
    summary:
      "Caller head_sha, tree_sha256, and a pinned SoD policy JSON are all required before a bundle check can pass.",
    remediation:
      "Supply all three caller-pinned inputs: 40-hex head_sha, 64-hex tree_sha256, and a non-empty SoD policy JSON object.",
  },
  POLICY_PIN_REQUIRED: {
    status: "FAIL",
    summary:
      "Fail-closed policy gate: no caller-pinned SoD policy was supplied for the bundle check.",
    remediation:
      "Pass the repository's pinned SoD policy JSON defining required roles and disjoint key rules alongside the bundle.",
  },
  BAD_SIGNATURE: {
    status: "FAIL",
    summary:
      "An Ed25519 or ML-DSA-65 signature did not match its canonical JCS payload bytes and public key.",
    remediation:
      "Check whether the bundle JSON was modified after signing or signed with a different key than the pinned key event log.",
  },
  NON_CANONICAL_BYTES: {
    status: "FAIL",
    summary:
      "The input payload violates strict canonical JSON (RFC 8785 / JCS) or contains disallowed control characters.",
    remediation:
      "Serialize the bundle with strict JCS canonicalization (LF line endings only, no BOM, no duplicate keys, no floats).",
  },
};

let loadedScripts = false;
let cachedVerifier = null;

function ensureWasmLoaded() {
  if (loadedScripts) return;
  const scripts = [
    "qor-verify-wasm.js",
    "check-core.js",
    "bundle-v2.js",
    "conformance-vectors.js",
  ];
  for (const name of scripts) {
    const fullPath = path.join(WASM_DIR, name);
    const code = fs.readFileSync(fullPath, "utf8");
    vm.runInThisContext(code, { filename: fullPath });
  }
  loadedScripts = true;
}

export function getVerifier() {
  ensureWasmLoaded();
  if (cachedVerifier) return cachedVerifier;
  const Q = globalThis.QorCheck;
  if (!Q || typeof globalThis.QOR_WASM_BASE64 !== "string") {
    throw new Error("QorHub Wasm kernel scripts failed to initialize.");
  }
  const bytes = new Uint8Array(Buffer.from(globalThis.QOR_WASM_BASE64, "base64"));
  cachedVerifier = Q.loadVerifierChecked(bytes, globalThis.QOR_WASM_SHA256);
  return cachedVerifier;
}

export function getKernelMeta() {
  ensureWasmLoaded();
  return {
    engine: "qor-verify-wasm",
    wasmSha256: globalThis.QOR_WASM_SHA256 || "unknown",
    mcpReleaseTag: MCP_RELEASE_TAG,
    mcpLinuxAsset: MCP_LINUX_ASSET,
    mcpLinuxSha256: MCP_LINUX_SHA256,
    conformanceVectorCount: 34,
    sampleHeadSha: globalThis.QOR_BUNDLE_V2_HEAD || "",
    sampleTreeSha: globalThis.QOR_BUNDLE_V2_TREE || "",
    samplePolicy: globalThis.QOR_BUNDLE_V2_POLICY || "",
  };
}

export function getSampleBundleData() {
  ensureWasmLoaded();
  return {
    bundleText: globalThis.QOR_BUNDLE_V2,
    headSha: globalThis.QOR_BUNDLE_V2_HEAD || "",
    treeSha256: globalThis.QOR_BUNDLE_V2_TREE || "",
    policyJson: globalThis.QOR_BUNDLE_V2_POLICY || "",
  };
}

export function checkBundle({ bundleJson, headSha = "", treeSha256 = "", policyJson = "", scenario = "custom", scenarioLabel = "Custom Bundle Check (qor.bundle.v2)" }) {
  ensureWasmLoaded();
  const t0 = performance.now();
  const Q = globalThis.QorCheck;
  const verifier = getVerifier();

  const rawBundle = typeof bundleJson === "string" ? bundleJson : JSON.stringify(bundleJson || {});
  const pinnedHead = String(headSha || "").trim();
  const pinnedTree = String(treeSha256 || "").trim();
  const pinnedPolicy = typeof policyJson === "string" ? policyJson.trim() : JSON.stringify(policyJson || "");

  const res = Q.bundleV2Verdict(verifier, rawBundle, "", pinnedHead, pinnedTree, pinnedPolicy);
  const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
  const code = res.pass ? res.verdict : (res.code || "FAIL_CLOSED");
  const advice =
    FAILURE_CATALOG[code] ||
    (String(res.explanation || "").includes("HEAD_SHA_MISMATCH")
      ? FAILURE_CATALOG.HEAD_SHA_MISMATCH
      : {
          status: res.pass ? "PASS" : "FAIL",
          summary: res.explanation || "Check completed.",
          remediation: res.pass
            ? "Offline cryptographic check passed against caller-supplied pins."
            : "Inspect the bundle JSON, head_sha, tree_sha256, and SoD policy JSON pins.",
        });

  return {
    ok: true,
    scenario,
    scenarioLabel,
    pass: Boolean(res.pass),
    verdict: res.verdict || (res.pass ? "PASS" : "FAIL"),
    code,
    label: res.label || (res.pass ? "PASS" : "FAIL"),
    explanation: res.explanation || advice.summary,
    remediation: advice.remediation,
    pinnedHeadSha: pinnedHead || "(missing)",
    pinnedTreeSha256: pinnedTree || "(missing)",
    policySupplied: Boolean(pinnedPolicy),
    wasmSha256: globalThis.QOR_WASM_SHA256,
    elapsedMs,
  };
}

export function runConformanceSuite() {
  ensureWasmLoaded();
  const t0 = performance.now();
  const Q = globalThis.QorCheck;
  const verifier = getVerifier();
  const res = Q.conformanceVerdict(verifier, globalThis.QOR_CONFORMANCE_V0);
  const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;

  return {
    ok: true,
    scenario: "conformance",
    scenarioLabel: "34-Vector Conformance Suite",
    pass: Boolean(res.pass),
    passed: res.passed,
    failed: res.failed,
    total: res.total,
    verdict: res.pass ? "CONFORMANCE_VECTORS_MATCH" : "CONFORMANCE_FAIL",
    code: res.pass ? "CONFORMANCE_34_OF_34" : (res.code || "CONFORMANCE_MISMATCH"),
    label: res.label,
    explanation: res.explanation,
    remediation: res.pass
      ? "All 34 conformance vectors matched the pinned digest in local WebAssembly."
      : "Rebuild the Wasm artifact and re-check the pinned conformance vector digest.",
    wasmSha256: globalThis.QOR_WASM_SHA256,
    elapsedMs,
  };
}

export function checkSampleScenario(scenario = "pass") {
  if (scenario === "conformance") {
    return runConformanceSuite();
  }
  const sample = getSampleBundleData();
  let usedHead = sample.headSha;
  let usedPolicy = sample.policyJson;
  let scenarioLabel = "Passing Receipt (qor.bundle.v2)";

  if (scenario === "mutated_head") {
    usedHead = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    scenarioLabel = "Mutated Head SHA (HEAD_SHA_MISMATCH)";
  } else if (scenario === "missing_policy") {
    usedPolicy = "";
    scenarioLabel = "Missing Policy Pin (DUAL_PIN_REQUIRED)";
  }

  return checkBundle({
    bundleJson: sample.bundleText,
    headSha: usedHead,
    treeSha256: sample.treeSha256,
    policyJson: usedPolicy,
    scenario,
    scenarioLabel,
  });
}

// Optional helper: download and fail-closed SHA-256 check the prebuilt Linux MCP archive.
export async function downloadPinnedMcpArchive(cacheDir = "/tmp/qorhub-mcp-cache") {
  fs.mkdirSync(cacheDir, { recursive: true });
  const archivePath = path.join(cacheDir, MCP_LINUX_ASSET);
  if (fs.existsSync(archivePath)) {
    const existingHash = crypto
      .createHash("sha256")
      .update(fs.readFileSync(archivePath))
      .digest("hex");
    if (existingHash === MCP_LINUX_SHA256) {
      return { ok: true, archivePath, sha256: existingHash, cached: true };
    }
    fs.unlinkSync(archivePath);
  }

  const resp = await fetch(MCP_LINUX_URL, {
    headers: { "User-Agent": "qorhub-hackmas-sentry/0.1.0" },
  });
  if (!resp.ok) {
    throw new Error(`Failed to download ${MCP_LINUX_ASSET}: HTTP ${resp.status}`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  const actualHash = crypto.createHash("sha256").update(buf).digest("hex");
  if (actualHash !== MCP_LINUX_SHA256) {
    throw new Error(
      `SHA-256 mismatch for ${MCP_LINUX_ASSET}: expected ${MCP_LINUX_SHA256}, got ${actualHash}`
    );
  }
  fs.writeFileSync(archivePath, buf);
  return { ok: true, archivePath, sha256: actualHash, cached: false };
}
