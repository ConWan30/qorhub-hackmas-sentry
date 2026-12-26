// Zero-Secret Fly.io Sprites Connector Gateway Client
// Routes every GitHub REST API call exclusively through the Sprites Connector gateway
// (default Sprites 2: http://sprite.internal/v1/gateway/github/<connection-id>).
// Never reads, stores, or transmits GITHUB_TOKEN / GH_TOKEN inside the Sprite VM.

import { getSampleBundleData } from "./kernel.mjs";

const SECRET_ENV_PATTERN = /(github.*(token|secret|pat|key)|^gh_token$|^gh_pat$)/i;

export function auditZeroSecretEnv(env = process.env) {
  const keys = Object.keys(env || {});
  const flaggedKeys = keys.filter((k) => SECRET_ENV_PATTERN.test(k) && String(env[k] || "").trim().length > 0);
  const gatewayBase = String(env.SPRITES_GATEWAY_BASE || "http://sprite.internal").replace(/\/+$/, "");
  const connectionId = String(env.GITHUB_CONNECTION_ID || "").trim();
  const demoMode = String(env.DEMO_MODE || "").trim() === "1" || !connectionId;

  return {
    zeroSecretBoundary: flaggedKeys.length === 0,
    githubSecretCount: flaggedKeys.length,
    flaggedVarNames: flaggedKeys,
    checkedEnvVarCount: keys.length,
    gatewayMode: demoMode ? "local_demo_gateway" : "sprites_connector_gateway",
    gatewayBase,
    connectionIdConfigured: Boolean(connectionId),
    connectionIdPreview: connectionId
      ? connectionId.length > 10
        ? `${connectionId.slice(0, 6)}...${connectionId.slice(-4)}`
        : connectionId
      : "demo-github-conn",
    gatewayEndpoint: demoMode
      ? `${gatewayBase}/v1/gateway/github/demo-github-conn`
      : `${gatewayBase}/v1/gateway/github/${encodeURIComponent(connectionId)}`,
    authHeaderInjectedBy: "fly-sprites-gateway-outside-vm",
  };
}

export class SpritesGitHubGateway {
  constructor(options = {}) {
    this.gatewayBase = String(
      options.gatewayBase || process.env.SPRITES_GATEWAY_BASE || "http://sprite.internal"
    ).replace(/\/+$/, "");
    this.connectionId = String(
      options.connectionId !== undefined ? options.connectionId : (process.env.GITHUB_CONNECTION_ID || "")
    ).trim();
    this.demoMode =
      options.demoMode !== undefined
        ? Boolean(options.demoMode)
        : (String(process.env.DEMO_MODE || "").trim() === "1" || !this.connectionId);
    this.timeoutMs = Number(options.timeoutMs || 15000);
    this.requestLog = [];
    this.demoReports = [];
  }

  getEndpointBase() {
    const conn = this.connectionId || "demo-github-conn";
    return `${this.gatewayBase}/v1/gateway/github/${encodeURIComponent(conn)}`;
  }

  recordLog(entry) {
    this.requestLog.unshift(entry);
    if (this.requestLog.length > 30) {
      this.requestLog.length = 30;
    }
  }

  getRecentRequests() {
    return this.requestLog.slice(0, 20);
  }

  async request(method, apiPath, body = null) {
    const cleanPath = String(apiPath || "").replace(/^\/+/, "");
    const targetUrl = `${this.getEndpointBase()}/${cleanPath}`;
    const startedAt = performance.now();

    if (this.demoMode) {
      const result = this.handleDemoRequest(method, cleanPath, body);
      const elapsedMs = Math.round((performance.now() - startedAt) * 100) / 100;
      this.recordLog({
        timestamp: new Date().toISOString(),
        method,
        path: cleanPath,
        gatewayUrl: targetUrl,
        status: result.status,
        authHeaderSentFromSprite: false,
        mode: "demo",
        elapsedMs,
      });
      if (result.status >= 400) {
        const err = new Error(`Demo gateway HTTP ${result.status} for ${cleanPath}`);
        err.status = result.status;
        throw err;
      }
      return result.data;
    }

    // Strict zero-secret fetch: NO Authorization header is ever attached inside the Sprite.
    const headers = {
      Accept: "application/vnd.github+json",
      "User-Agent": "qorhub-hackmas-sentry/0.1.0",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    const fetchOpts = {
      method,
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    };
    if (body !== null && body !== undefined) {
      headers["Content-Type"] = "application/json";
      fetchOpts.body = JSON.stringify(body);
    }

    const resp = await fetch(targetUrl, fetchOpts);
    const elapsedMs = Math.round((performance.now() - startedAt) * 100) / 100;
    const rawText = await resp.text();
    let parsed = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = { raw: rawText };
    }

    this.recordLog({
      timestamp: new Date().toISOString(),
      method,
      path: cleanPath,
      gatewayUrl: targetUrl,
      status: resp.status,
      authHeaderSentFromSprite: false,
      mode: "sprites_gateway",
      elapsedMs,
    });

    if (!resp.ok) {
      const msg = parsed?.message || parsed?.error || `Sprites gateway returned HTTP ${resp.status}`;
      const err = new Error(`GitHub via Sprites Gateway (${method} ${cleanPath}): ${msg}`);
      err.status = resp.status;
      err.payload = parsed;
      throw err;
    }
    return parsed;
  }

  handleDemoRequest(method, cleanPath, body) {
    const sample = getSampleBundleData();
    const repoMatch = cleanPath.match(/^repos\/([^/]+)\/([^/]+)(?:\/(.*))?$/);
    if (!repoMatch) {
      return { status: 404, data: { message: "Not found in demo gateway" } };
    }
    const [, owner, repo, rest = ""] = repoMatch;
    const fullName = `${owner}/${repo}`;

    if (method === "GET" && rest === "") {
      return {
        status: 200,
        data: {
          full_name: fullName,
          default_branch: "main",
          private: false,
          html_url: `https://github.com/${fullName}`,
          description: "Simulated repository served through local Sprites Connector demo gateway",
        },
      };
    }

    if (method === "GET" && rest.startsWith("commits")) {
      return {
        status: 200,
        data: [
          {
            sha: sample.headSha,
            commit: {
              message: "feat(handoff): attach signed qor.bundle.v2 receipt for PR #42",
              author: { name: "Builder Seat", date: "2026-12-26T16:12:00Z" },
            },
          },
          {
            sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            commit: {
              message: "chore(ci): rebase branch head after review (drift test)",
              author: { name: "Builder Seat", date: "2026-12-26T15:40:00Z" },
            },
          },
        ],
      };
    }

    if (method === "GET" && rest.startsWith("pulls")) {
      return {
        status: 200,
        data: [
          {
            number: 42,
            title: "feat: post-quantum handoff receipt for release gate",
            state: "open",
            head: { sha: sample.headSha, ref: "feat/pq-receipt" },
            html_url: `https://github.com/${fullName}/pull/42`,
          },
        ],
      };
    }

    if (method === "GET" && rest.startsWith("contents/.qorhub/receipts")) {
      if (rest === "contents/.qorhub/receipts" || rest.startsWith("contents/.qorhub/receipts?")) {
        return {
          status: 200,
          data: [
            {
              name: "pr-42-handoff.qor.bundle.v2.json",
              path: ".qorhub/receipts/pr-42-handoff.qor.bundle.v2.json",
              type: "file",
              sha: "demo-file-sha-42",
            },
            {
              name: "pr-42-handoff.pins.json",
              path: ".qorhub/receipts/pr-42-handoff.pins.json",
              type: "file",
              sha: "demo-pins-sha-42",
            },
            {
              name: "pr-43-head-drift.qor.bundle.v2.json",
              path: ".qorhub/receipts/pr-43-head-drift.qor.bundle.v2.json",
              type: "file",
              sha: "demo-file-sha-43",
            },
            {
              name: "pr-43-head-drift.pins.json",
              path: ".qorhub/receipts/pr-43-head-drift.pins.json",
              type: "file",
              sha: "demo-pins-sha-43",
            },
            {
              name: "pr-44-unpinned-policy.qor.bundle.v2.json",
              path: ".qorhub/receipts/pr-44-unpinned-policy.qor.bundle.v2.json",
              type: "file",
              sha: "demo-file-sha-44",
            },
          ],
        };
      }

      const filePath = rest.split("?")[0].replace(/^contents\//, "");
      const encode = (str) => Buffer.from(str, "utf8").toString("base64");

      if (filePath.endsWith(".qor.bundle.v2.json")) {
        return {
          status: 200,
          data: {
            path: filePath,
            encoding: "base64",
            content: encode(sample.bundleText),
          },
        };
      }

      if (filePath.endsWith("pr-42-handoff.pins.json")) {
        return {
          status: 200,
          data: {
            path: filePath,
            encoding: "base64",
            content: encode(
              JSON.stringify({
                head_sha: sample.headSha,
                tree_sha256: sample.treeSha256,
                policy_json: sample.policyJson,
              })
            ),
          },
        };
      }

      if (filePath.endsWith("pr-43-head-drift.pins.json")) {
        return {
          status: 200,
          data: {
            path: filePath,
            encoding: "base64",
            content: encode(
              JSON.stringify({
                head_sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                tree_sha256: sample.treeSha256,
                policy_json: sample.policyJson,
              })
            ),
          },
        };
      }

      return { status: 404, data: { message: "Not Found" } };
    }

    if (method === "POST" && /^issues\/\d+\/comments$/.test(rest)) {
      const issueNumber = Number(rest.split("/")[1]);
      const report = {
        id: 9000 + this.demoReports.length + 1,
        issueNumber,
        repo: fullName,
        body: body?.body || "",
        html_url: `https://github.com/${fullName}/issues/${issueNumber}#issuecomment-${9000 + this.demoReports.length + 1}`,
        created_at: new Date().toISOString(),
        simulated: true,
      };
      this.demoReports.push(report);
      return { status: 201, data: report };
    }

    return { status: 404, data: { message: `Demo gateway route not found: ${cleanPath}` } };
  }

  async getRepo(owner, repo) {
    return this.request("GET", `repos/${owner}/${repo}`);
  }

  async listCommits(owner, repo, perPage = 5) {
    return this.request("GET", `repos/${owner}/${repo}/commits?per_page=${perPage}`);
  }

  async listPulls(owner, repo, perPage = 5) {
    return this.request("GET", `repos/${owner}/${repo}/pulls?state=open&per_page=${perPage}`);
  }

  async getContents(owner, repo, contentPath, ref = "") {
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    return this.request("GET", `repos/${owner}/${repo}/contents/${contentPath}${q}`);
  }

  async postIssueComment(owner, repo, issueNumber, markdownBody) {
    return this.request("POST", `repos/${owner}/${repo}/issues/${issueNumber}/comments`, {
      body: markdownBody,
    });
  }
}
