// QorHub Receipt Sentry — Editorial Dashboard Controller
// Communicates strictly with the Sprite's local HTTP API (/api/*).

let kernelMeta = null;
let lastScanResult = null;

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function setPipelineState(state) {
  const nodes = ["node-gateway", "node-kernel", "node-ledger"];
  const rails = ["rail-1", "rail-2"];
  const pulses = ["pulse-1", "pulse-2"];

  for (const id of nodes) {
    const el = $(id);
    if (!el) continue;
    el.classList.remove("is-active", "is-pass", "is-fail");
    if (state === "running") el.classList.add("is-active");
    else if (state === "pass") el.classList.add("is-pass");
    else if (state === "fail") el.classList.add("is-fail");
  }
  for (const id of rails) {
    const el = $(id);
    if (!el) continue;
    el.classList.remove("is-active", "is-pass", "is-fail");
    if (state === "running") el.classList.add("is-active");
    else if (state === "pass") el.classList.add("is-pass");
    else if (state === "fail") el.classList.add("is-fail");
  }
  for (const id of pulses) {
    const el = $(id);
    if (!el) continue;
    el.classList.toggle("is-running", state === "running" || state === "pass");
  }
}

async function apiFetch(url, options = {}) {
  const resp = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const data = await resp.json();
  if (!resp.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${resp.status}`);
  }
  return data;
}

function renderGatewayTrace(requests) {
  const tbody = $("gateway-trace-body");
  if (!requests || requests.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" class="mono-cell">No outbound gateway requests recorded yet.</td></tr>';
    return;
  }
  tbody.innerHTML = requests
    .slice(0, 8)
    .map(
      (r) => `
      <tr>
        <td class="mono-cell"><strong>${escapeHtml(r.method)}</strong></td>
        <td class="mono-cell">${escapeHtml(r.path)}</td>
        <td class="mono-cell">${escapeHtml(r.status)}</td>
        <td class="mono-cell"><span class="pill pill-pass">${r.authHeaderSentFromSprite ? "TRUE" : "FALSE"}</span></td>
      </tr>`
    )
    .join("");
}

async function refreshStatus() {
  const status = await apiFetch("/api/status");
  kernelMeta = status.kernel;

  const zs = status.zeroSecret;
  const topbarPill = $("topbar-zs-pill");
  const topbarText = $("topbar-zs-text");
  topbarPill.classList.toggle("is-fail", !zs.zeroSecretBoundary);
  topbarText.textContent = zs.zeroSecretBoundary
    ? "0 GitHub Tokens in VM"
    : `${zs.githubSecretCount} Token(s) Detected`;

  $("gateway-mode-badge").textContent =
    status.gateway.mode === "local_demo_gateway"
      ? "Local Demo Gateway"
      : "Sprites Connector Active";

  const zsEnv = $("zs-env-val");
  zsEnv.textContent = `${zs.githubSecretCount} tokens / ${zs.checkedEnvVarCount} env vars`;
  zsEnv.classList.toggle("is-pass", zs.zeroSecretBoundary);
  zsEnv.classList.toggle("is-fail", !zs.zeroSecretBoundary);

  $("zs-wasm-val").textContent = `${status.kernel.wasmSha256.slice(0, 18)}...`;
  $("zs-gateway-val").textContent = status.gateway.endpointBase;

  renderGatewayTrace(status.gateway.recentRequests);
}

async function refreshLedger() {
  const data = await apiFetch("/api/ledger?limit=25");
  const s = data.summary;
  $("stat-total").textContent = String(s.totalEntries);
  $("stat-passed").textContent = String(s.passedCount);
  $("stat-failed").textContent = String(s.failedCount);
  $("stat-chain").textContent = `${s.chainHeadHash.slice(0, 20)}...`;

  const tbody = $("ledger-body");
  if (!data.entries || data.entries.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="mono-cell">Ledger is empty. Run a scenario or repo scan to append entries.</td></tr>';
    return;
  }

  tbody.innerHTML = data.entries
    .map((e) => {
      const pillClass = e.pass === true ? "pill-pass" : e.pass === false ? "pill-fail" : "pill-violet";
      const statusText = e.pass === true ? "PASS" : e.pass === false ? "FAIL" : "INFO";
      const ts = String(e.timestamp || "").replace("T", " ").replace("Z", "");
      return `
        <tr>
          <td class="mono-cell">${escapeHtml(e.seq)}</td>
          <td class="mono-cell">${escapeHtml(ts.slice(0, 19))}</td>
          <td class="mono-cell">${escapeHtml(e.kind)}</td>
          <td>${escapeHtml(e.repo ? `${e.repo}: ${e.label}` : e.label)}</td>
          <td><span class="pill ${pillClass}">${statusText}</span></td>
          <td class="mono-cell">${escapeHtml(e.code)}</td>
          <td class="mono-cell">${escapeHtml(String(e.entryHash || "").slice(0, 14))}...</td>
        </tr>`;
    })
    .join("");
}

function renderVerdict(res) {
  $("verdict-title").textContent = res.scenarioLabel || "Check Result";
  const badge = $("verdict-badge");
  badge.className = `pill ${res.pass ? "pill-pass" : "pill-fail"}`;
  badge.textContent = res.pass ? "PASS" : "FAIL CLOSED";

  $("verdict-explanation").textContent = res.explanation || "";
  $("verdict-code").textContent = res.code || "-";
  $("verdict-time").textContent = `${res.elapsedMs} ms`;
  $("verdict-head").textContent = res.pinnedHeadSha ? `${String(res.pinnedHeadSha).slice(0, 18)}...` : "(conformance)";
  $("verdict-policy").textContent =
    res.scenario === "conformance"
      ? `${res.passed} / ${res.total} vectors`
      : res.policySupplied
      ? "Supplied"
      : "Missing (Fail-Closed)";
  $("verdict-remediation").textContent = res.remediation || "";

  const matrix = $("conformance-matrix");
  if (res.scenario === "conformance" && res.total > 0) {
    matrix.hidden = false;
    matrix.innerHTML = Array.from({ length: res.total }, (_, i) => `<div class="vec-dot">${i + 1}</div>`).join("");
  } else {
    matrix.hidden = true;
    matrix.innerHTML = "";
  }

  setPipelineState(res.pass ? "pass" : "fail");
}

async function runScenario(scenario) {
  document.querySelectorAll(".scenario-card").forEach((btn) => {
    btn.classList.toggle("is-selected", btn.dataset.scenario === scenario);
  });
  setPipelineState("running");
  const res = await apiFetch("/api/check-scenario", {
    method: "POST",
    body: JSON.stringify({ scenario }),
  });
  renderVerdict(res);
  await Promise.all([refreshLedger(), refreshStatus()]);
}

async function runRepoScan() {
  const repo = $("scan-repo").value.trim() || "ConWan30/qorhub-demo-target";
  const ref = $("scan-ref").value.trim();
  const btn = $("scan-btn");
  btn.disabled = true;
  btn.textContent = "Scanning...";
  setPipelineState("running");

  try {
    const scan = await apiFetch("/api/scan", {
      method: "POST",
      body: JSON.stringify({ repo, ref }),
    });
    lastScanResult = scan;

    const pill = $("scan-summary-pill");
    pill.className = `pill ${scan.failedCount === 0 && scan.receiptsFound > 0 ? "pill-pass" : "pill-violet"}`;
    pill.textContent = `${scan.receiptsFound} checked · ${scan.passedCount} PASS · ${scan.failedCount} FAIL`;

    const container = $("scan-results");
    if (scan.results.length === 0) {
      container.innerHTML = '<p class="verdict-text">No <code>*.qor.bundle.v2.json</code> files found in this repository.</p>';
    } else {
      container.innerHTML = scan.results
        .map(
          (r) => `
          <div class="receipt-row">
            <div class="receipt-row-top">
              <span class="receipt-name">${escapeHtml(r.filePath)}</span>
              <span class="pill ${r.pass ? "pill-pass" : "pill-fail"}" style="flex-shrink:0;white-space:nowrap;">${r.pass ? "PASS" : "FAIL CLOSED"}</span>
            </div>
            <div class="mono-cell" style="color: var(--ink); font-weight: 600;">${escapeHtml(r.code)}</div>
            <div class="receipt-sub">${escapeHtml(r.explanation)}</div>
            <div class="mono-cell" style="color: var(--ink-muted);">
              Sidecar pins: ${r.sidecarPinsFound ? "present" : "missing"} &middot; ${r.elapsedMs} ms
            </div>
          </div>`
        )
        .join("");
    }

    setPipelineState(scan.failedCount === 0 ? "pass" : "fail");
    await Promise.all([refreshLedger(), refreshStatus()]);
  } catch (err) {
    $("scan-results").innerHTML = `<p class="verdict-text" style="color: var(--fail);">Scan failed: ${escapeHtml(err.message)}</p>`;
    setPipelineState("fail");
  } finally {
    btn.disabled = false;
    btn.textContent = "Scan Repository";
  }
}

async function postScanReport() {
  const repo = $("scan-repo").value.trim() || "ConWan30/qorhub-demo-target";
  const btn = $("post-report-btn");
  btn.disabled = true;
  btn.textContent = "Posting...";
  try {
    const res = await apiFetch("/api/post-report", {
      method: "POST",
      body: JSON.stringify({ repo, issueNumber: 42, scanResult: lastScanResult }),
    });
    const pill = $("scan-summary-pill");
    pill.className = "pill pill-pass";
    pill.textContent = `Report posted (#${res.comment.id})`;
    await Promise.all([refreshLedger(), refreshStatus()]);
  } catch (err) {
    alert(`Failed to post report: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = "Post Report to #42";
  }
}

document.querySelectorAll(".scenario-card").forEach((btn) => {
  btn.addEventListener("click", () => {
    runScenario(btn.dataset.scenario).catch((e) => console.error(e));
  });
});

$("hero-scan-btn").addEventListener("click", () => {
  $("scanner").scrollIntoView({ behavior: "smooth" });
  runRepoScan();
});

$("hero-conf-btn").addEventListener("click", () => {
  $("workbench").scrollIntoView({ behavior: "smooth" });
  runScenario("conformance");
});

$("scan-btn").addEventListener("click", () => runRepoScan());
$("post-report-btn").addEventListener("click", () => postScanReport());
$("refresh-ledger-btn").addEventListener("click", () => refreshLedger());

$("load-sample-btn").addEventListener("click", () => {
  if (!kernelMeta) return;
  $("custom-head").value = kernelMeta.sampleHeadSha || "";
  $("custom-tree").value = kernelMeta.sampleTreeSha || "";
  $("custom-policy").value = kernelMeta.samplePolicy || "";
});

$("custom-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  setPipelineState("running");
  try {
    const res = await apiFetch("/api/check-custom", {
      method: "POST",
      body: JSON.stringify({
        bundleJson: $("custom-bundle").value,
        headSha: $("custom-head").value,
        treeSha256: $("custom-tree").value,
        policyJson: $("custom-policy").value,
      }),
    });
    renderVerdict(res);
    await Promise.all([refreshLedger(), refreshStatus()]);
  } catch (err) {
    $("verdict-explanation").textContent = `Error: ${err.message}`;
    setPipelineState("fail");
  }
});

// Boot: load status, ledger, and initial passing scenario + repo scan in demo mode
(async function init() {
  try {
    await refreshStatus();
    await runScenario("pass");
    await runRepoScan();
  } catch (err) {
    console.error("Initialization error:", err);
  }
})();
