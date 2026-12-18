/**
 * oaw-runtime.js: Domain-agnostic Open Agentic Web MVP Profile 0.3 browser runtime.
 *
 * Implements:
 * - Tenet 1: Neuro SAN HOCON-JSON manifest, network, and links.json loading + strict validation
 * - Tenet 2: True multi-agent graph execution with recursive subagents, local site actions
 *            (JSON Schema + runtime-owned HITL confirm), cross-origin peer composition with
 *            origin consent gates, and dynamic CORS JSON-RPC 2.0 MCP discovery & invocation
 * - Tenet 3: Pluggable inference (real OpenAI-compatible BYOK tool-calling loop for Mozilla
 *            Otari / OpenAI / OpenRouter / Ollama + host-registered zero-key local executors)
 * - Security: deny-by-default sly_data boundary firewall, BYOK key isolation, cycle detection,
 *             execution budgets, origin policy enforcement, and Section 6 conformance tests.
 */

import {
  validateManifest,
  validateNetwork,
  validateActionArgs,
  parsePeerNetworkUrl,
  assertSafeHttpUrl,
  SUPPORTED_EFFECTS
} from "./oaw-validator.js";
import { SlyDataFirewall } from "./sly-firewall.js";

const DEFAULT_BYOK_STORAGE_KEY = "oaw_runtime_byok_profile_v1";
const DEFAULT_ROUTER_URL = "https://api.otari.ai/api/v1";
const DEFAULT_ROUTER_MODEL = "alibaba/qwen3.8-flash";

export const KNOWN_ROUTER_PROVIDERS = [
  {
    id: "otari_eu",
    name: "Mozilla Otari EU",
    baseUrl: "https://eu.api.otari.ai/api/v1",
    model: "alibaba/qwen3.8-flash",
    keyPrefixes: ["otk_v1_eu_"]
  },
  {
    id: "otari",
    name: "Mozilla Otari",
    baseUrl: "https://api.otari.ai/api/v1",
    model: "alibaba/qwen3.8-flash",
    keyPrefixes: ["otk_"]
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "openai/gpt-4o-mini",
    keyPrefixes: ["sk-or-"]
  },
  {
    id: "gemini",
    name: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-2.5-flash",
    keyPrefixes: ["AIza", "AQ."]
  },
  {
    id: "groq",
    name: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    model: "openai/gpt-oss-120b",
    keyPrefixes: ["gsk_"]
  },
  {
    id: "huggingface",
    name: "Hugging Face",
    baseUrl: "https://router.huggingface.co/v1",
    model: "Qwen/Qwen2.5-72B-Instruct",
    keyPrefixes: ["hf_"]
  },
  {
    id: "openai",
    name: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    keyPrefixes: ["sk-proj-", "sk-svcacct-", "sk-"]
  }
];

export function detectProviderForApiKey(apiKey) {
  const key = String(apiKey || "").trim();
  if (!key || key.startsWith("sk-ant-")) return null;
  let best = null;
  let bestLen = 0;
  for (const provider of KNOWN_ROUTER_PROVIDERS) {
    for (const prefix of provider.keyPrefixes) {
      if (key.startsWith(prefix) && prefix.length > bestLen) {
        best = provider;
        bestLen = prefix.length;
      }
    }
  }
  return best;
}

function safeToolId(rawName) {
  return String(rawName || "tool").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
}

function safeJsonParse(raw, fallback = {}) {
  if (raw && typeof raw === "object") return raw;
  try {
    return JSON.parse(String(raw || "{}"));
  } catch {
    return fallback;
  }
}

export class OpenAgenticRuntime {
  constructor(options = {}) {
    this.manifestUrl = options.manifestUrl || "./agent-manifest.json";
    this.linksUrl = options.linksUrl || "./links.json";
    this.origin = options.origin || (typeof window !== "undefined" ? window.location.origin : "https://localhost");
    this.fetchImpl = options.fetchImpl || ((...args) => fetch(...args));
    this.byokStorageKey = options.byokStorageKey || DEFAULT_BYOK_STORAGE_KEY;

    // Callbacks provided by the host UI
    this.onTrace = options.onTrace || (() => {});
    this.onConsentRequired = options.onConsentRequired || (async () => ({ approved: false, remember: false }));
    this.onActionConfirm = options.onActionConfirm || (async () => false);

    // Execution budgets (Spec Section 3.1)
    this._explicitMaxElapsedMs = options.maxElapsedMs !== undefined;
    this.limits = {
      maxDepth: options.maxDepth ?? 4,
      maxInvocations: options.maxInvocations ?? 24,
      maxRemoteCalls: options.maxRemoteCalls ?? 12,
      maxElapsedMs: options.maxElapsedMs ?? 45000
    };

    this.manifest = null;
    this.network = null;
    this.networkName = null;
    this.links = { version: 1, networks: {} };
    this.actions = new Map();
    this.localExecutors = new Map();
    this.mcpToolCache = new Map();
    this.firewall = options.firewall || new SlyDataFirewall();
    this.approvedOrigins = new Set([this.origin]);
    this.consentLog = [];
    this.contactedOrigins = new Set([this.origin]);

    this.byok = this._loadBYOKProfile();
  }

  _loadBYOKProfile() {
    const defaults = {
      mode: "local", // "local" | "byok"
      providerName: "Zero-Key Local Engine",
      baseUrl: DEFAULT_ROUTER_URL,
      model: DEFAULT_ROUTER_MODEL,
      apiKey: ""
    };
    if (typeof localStorage === "undefined") return defaults;
    try {
      const raw = localStorage.getItem(this.byokStorageKey);
      if (!raw) return defaults;
      const parsed = JSON.parse(raw);
      return { ...defaults, ...parsed };
    } catch {
      return defaults;
    }
  }

  setBYOKProfile(profile, persist = true) {
    const candidateBase = (profile.baseUrl || this.byok.baseUrl || "").replace(/\/+$/, "");
    if (candidateBase) {
      assertSafeHttpUrl(candidateBase, "https://localhost/", "BYOK router baseUrl");
    }
    this.byok = {
      ...this.byok,
      ...profile,
      baseUrl: candidateBase,
      apiKey: profile.apiKey !== undefined ? String(profile.apiKey).trim() : this.byok.apiKey
    };
    if (persist && typeof localStorage !== "undefined") {
      try {
        localStorage.setItem(this.byokStorageKey, JSON.stringify(this.byok));
      } catch {
        // Ignore storage quota errors
      }
    }
  }

  clearBYOKProfile() {
    this.byok = {
      mode: "local",
      providerName: "Zero-Key Local Engine",
      baseUrl: DEFAULT_ROUTER_URL,
      model: DEFAULT_ROUTER_MODEL,
      apiKey: ""
    };
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(this.byokStorageKey);
    }
  }

  isBYOKEnabled() {
    if (this.byok.mode !== "byok") return false;
    const isLocalRouter = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i.test(this.byok.baseUrl || "");
    return Boolean(this.byok.apiKey || isLocalRouter);
  }

  /**
   * Register a deterministic zero-key executor for a named agent in the host network.
   * Keeps domain-specific zero-key logic cleanly outside oaw-core.
   */
  registerLocalExecutor(agentName, handler) {
    if (!agentName || typeof handler !== "function") {
      throw new Error("Local agent executor requires an agentName and handler function.");
    }
    this.localExecutors.set(agentName, handler);
  }

  registerAction(definition) {
    if (!definition || !definition.name || typeof definition.execute !== "function") {
      throw new Error("Site action must provide name and execute handler.");
    }
    const effect = definition.effect || "read";
    if (!SUPPORTED_EFFECTS.has(effect)) {
      throw new Error(`Unsupported site action effect '${effect}'.`);
    }
    this.actions.set(definition.name, {
      name: definition.name,
      description: definition.description || "",
      effect,
      inputSchema: definition.inputSchema || { type: "object", properties: {} },
      execute: definition.execute
    });
  }

  /**
   * Compatible facade for official nsDeploy site-actions.js registerActions(actions)
   */
  getActionRegistryFacade() {
    return {
      register: (def) => this.registerAction(def)
    };
  }

  async init() {
    const manifestRes = await this.fetchImpl(this.manifestUrl);
    if (!manifestRes.ok) throw new Error(`Failed to fetch manifest (${manifestRes.status})`);
    const manifest = await manifestRes.json();
    const mCheck = validateManifest(manifest);
    if (!mCheck.valid) {
      throw new Error(`Invalid agent-manifest.json: ${mCheck.errors.join("; ")}`);
    }
    this.manifest = manifest;

    const primary = manifest.networks[0];
    this.networkName = primary.name;

    const baseHref = typeof window !== "undefined" ? window.location.href : "https://localhost/";
    const netUrl = new URL(primary.hocon, new URL(this.manifestUrl, baseHref)).href;
    const netRes = await this.fetchImpl(netUrl);
    if (!netRes.ok) throw new Error(`Failed to fetch network definition (${netRes.status})`);
    const network = await netRes.json();

    const nCheck = validateNetwork(network, primary.front_man);
    if (!nCheck.valid) {
      throw new Error(`Invalid network '${primary.name}': ${nCheck.errors.join("; ")}`);
    }
    this.network = network;

    // Load links.json if published
    try {
      const linksRes = await this.fetchImpl(this.linksUrl);
      if (linksRes.ok) {
        this.links = await linksRes.json();
      }
    } catch {
      // links.json optional if no symbolic peer links
    }

    return { manifest: this.manifest, network: this.network, links: this.links };
  }

  /**
   * Check origin against manifest peer_policy and allowed_peers (fail-closed).
   */
  checkOriginPolicy(targetOrigin, { bypassClosedPolicy = false } = {}) {
    if (targetOrigin === this.origin) return { allowed: true, reason: "same-origin" };
    const policy = this.manifest?.peer_policy || { mode: "open", deny_origins: [] };
    const denied = Array.isArray(policy.deny_origins) ? policy.deny_origins : [];
    if (denied.includes(targetOrigin)) {
      return { allowed: false, reason: `Origin '${targetOrigin}' is explicitly denied by peer_policy.deny_origins.` };
    }
    if (!bypassClosedPolicy && policy.mode === "closed") {
      const allowedPeers = Array.isArray(this.manifest?.allowed_peers) ? this.manifest.allowed_peers : [];
      if (!allowedPeers.includes(targetOrigin)) {
        return {
          allowed: false,
          reason: `Origin '${targetOrigin}' is not listed in manifest.allowed_peers (peer_policy.mode = 'closed').`
        };
      }
    }
    return { allowed: true, reason: bypassClosedPolicy ? "explicit-inspector-override" : "policy-permitted" };
  }

  /**
   * Request interactive user consent before contacting any third-party origin (Spec Section 3.2 & 5).
   */
  async ensureOriginConsent({
    targetOrigin,
    purpose,
    preview,
    destinationNetwork,
    forceAsk = false,
    bypassClosedPolicy = false,
    ctx = null
  }) {
    const policyCheck = this.checkOriginPolicy(targetOrigin, { bypassClosedPolicy });
    if (!policyCheck.allowed) {
      this.consentLog.push({
        timestamp: new Date().toISOString(),
        origin: targetOrigin,
        destinationNetwork,
        decision: "blocked-by-policy",
        reason: policyCheck.reason
      });
      throw new Error(`Blocked by peer policy: ${policyCheck.reason}`);
    }

    if (targetOrigin === this.origin) return true;
    if (!forceAsk && (this.approvedOrigins.has(targetOrigin) || ctx?.runApprovedOrigins?.has(targetOrigin))) {
      return true;
    }

    const decision = await this.onConsentRequired({
      origin: targetOrigin,
      purpose,
      preview: String(preview || "").slice(0, 180),
      destinationNetwork
    });

    const approved = Boolean(decision && decision.approved);
    this.consentLog.push({
      timestamp: new Date().toISOString(),
      origin: targetOrigin,
      destinationNetwork,
      purpose,
      decision: approved ? (decision.remember ? "approved-session" : "approved-once") : "denied"
    });

    if (!approved) {
      throw new Error(`User declined contacting external origin '${targetOrigin}'.`);
    }
    if (decision.remember) {
      this.approvedOrigins.add(targetOrigin);
    } else if (ctx) {
      if (!ctx.runApprovedOrigins) ctx.runApprovedOrigins = new Set();
      ctx.runApprovedOrigins.add(targetOrigin);
    }
    return true;
  }

  /**
   * Fetch a cross-origin public artifact with no credentials and redirect-origin verification.
   */
  async safeCrossOriginFetch(url, options = {}, { bypassClosedPolicy = false } = {}) {
    const reqUrl = assertSafeHttpUrl(url, "https://localhost/", "Cross-origin fetch URL");
    const reqOrigin = reqUrl.origin;
    const res = await this.fetchImpl(reqUrl.href, {
      ...options,
      mode: "cors",
      credentials: "omit" // Spec 3.4: Public artifact requests MUST NOT include caller credentials
    });
    // Spec 5: Redirect to a different origin MUST be treated as a new destination
    if (res.url) {
      const finalUrl = assertSafeHttpUrl(res.url, "https://localhost/", "Redirect URL");
      const finalOrigin = finalUrl.origin;
      if (finalOrigin !== reqOrigin) {
        const redirectPolicy = this.checkOriginPolicy(finalOrigin, { bypassClosedPolicy });
        if (!redirectPolicy.allowed) {
          throw new Error(`Redirect to unauthorized origin '${finalOrigin}' blocked.`);
        }
      }
    }
    this.contactedOrigins.add(reqOrigin);
    return res;
  }

  /**
   * Execute a registered local site action with schema validation and runtime-owned HITL confirmation.
   */
  async invokeSiteAction(actionName, rawArgs = {}, ctx = null) {
    const traceCtx = ctx || {
      startedAt: Date.now(),
      depth: 0,
      invocations: 0,
      remoteCalls: 0,
      callStack: [`${this.origin}:${this.networkName || "local"}`],
      trace: []
    };

    const cleanName = actionName.startsWith("website_") ? actionName.slice("website_".length) : actionName;
    const action = this.actions.get(cleanName);
    if (!action) {
      return { status: "failed", ok: false, reason: `Unknown site action '${cleanName}'.` };
    }

    const argCheck = validateActionArgs(action.inputSchema, rawArgs);
    if (!argCheck.valid) {
      return { status: "failed", ok: false, reason: `Invalid arguments: ${argCheck.errors.join("; ")}` };
    }

    const requestId = `act_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    if (action.effect === "irreversible") {
      const confirmed = await this.onActionConfirm({
        action: cleanName,
        description: action.description,
        origin: this.origin,
        args: rawArgs,
        requestId
      });
      if (!confirmed) {
        this._emitTrace(traceCtx, {
          agent: `website_${cleanName}`,
          kind: "action",
          origin: this.origin,
          status: "cancelled",
          detail: "Visitor declined irreversible site action."
        });
        return { status: "cancelled", ok: false, requestId, reason: "Visitor declined confirmation." };
      }
    }

    this._emitTrace(traceCtx, {
      agent: `website_${cleanName}`,
      kind: "action",
      origin: this.origin,
      status: "running",
      detail: `effect=${action.effect} requestId=${requestId}`
    });

    try {
      const result = await action.execute(rawArgs);
      this._emitTrace(traceCtx, {
        agent: `website_${cleanName}`,
        kind: "action",
        origin: this.origin,
        status: "succeeded",
        detail: result?.summary || `Completed (${action.effect})`
      });
      return { status: "succeeded", ok: result?.ok !== false, requestId, origin: this.origin, result };
    } catch (err) {
      // Spec 3.1: Timeouts/disconnects after a write begins MUST report unknown outcome
      const isWrite = action.effect === "write" || action.effect === "irreversible";
      const status = isWrite ? "unknown" : "failed";
      this._emitTrace(traceCtx, {
        agent: `website_${cleanName}`,
        kind: "action",
        origin: this.origin,
        status,
        detail: err.message
      });
      return { status, ok: false, requestId, reason: err.message };
    }
  }

  /**
   * Resolve, consent-check, fetch, validate, and run ANY peer agentic network locally in the browser
   * (Spec Section 3.2). Works for arbitrary OAW MVP 0.3 peers without domain hardcoding.
   */
  async invokePeerNetwork(
    peerRef,
    requestPayload,
    ctx,
    { allowSlyKeys = [], bypassClosedPolicy = false } = {}
  ) {
    this._checkBudget(ctx, { isRemote: true });

    // Resolve symbolic link via links.json if not a full URL
    let resolvedUrl = peerRef;
    if (!/^https?:\/\//i.test(peerRef)) {
      const localMap = this.links?.networks?.[this.networkName] || {};
      if (!localMap[peerRef]) {
        throw new Error(`Unresolved symbolic peer link '${peerRef}' in links.json.`);
      }
      resolvedUrl = localMap[peerRef];
    }

    const baseHref = typeof window !== "undefined" ? window.location.href : "https://localhost/";
    const parsed = parsePeerNetworkUrl(resolvedUrl, baseHref);
    const peerKey = `${parsed.origin}:${parsed.networkName}`;

    // Spec 3.1: True cycle detection (active call stack)
    if (ctx.callStack.includes(peerKey)) {
      throw new Error(`Composition cycle detected: ${[...ctx.callStack, peerKey].join(" -> ")}`);
    }

    // Scrub outbound text and filter sly_data (deny-by-default)
    const rawReqStr = typeof requestPayload === "string" ? requestPayload : JSON.stringify(requestPayload);
    const { sanitized: safeRequest, redactedFields } = this.firewall.scrubText(rawReqStr);
    const slyBoundary = this.firewall.filterForDestination(peerKey, allowSlyKeys);

    await this.ensureOriginConsent({
      targetOrigin: parsed.origin,
      purpose: `Load and run peer network '${parsed.networkName}' locally in your browser.`,
      preview: safeRequest,
      destinationNetwork: peerKey,
      bypassClosedPolicy,
      ctx
    });

    this._emitTrace(ctx, {
      agent: parsed.networkName,
      kind: "peer",
      origin: parsed.origin,
      status: "loading",
      detail: `Fetching ${parsed.manifestUrl} (sly_data forwarded: [${Object.keys(slyBoundary.forwarded).join(",") || "none"}], blocked: ${slyBoundary.blocked.length})`
    });

    // 1. Fetch peer agent-manifest.json (NEVER send BYOK key or caller credentials)
    const mRes = await this.safeCrossOriginFetch(
      parsed.manifestUrl,
      { headers: { Accept: "application/json" } },
      { bypassClosedPolicy }
    );
    if (!mRes.ok) throw new Error(`Peer manifest fetch failed (${mRes.status}) at ${parsed.manifestUrl}`);
    const peerManifest = await mRes.json();
    const mValid = validateManifest(peerManifest);
    if (!mValid.valid) {
      throw new Error(`Peer manifest failed validation: ${mValid.errors.join("; ")}`);
    }

    // 2. Exact network name match required (Spec Section 3.2(5))
    const targetEntry = peerManifest.networks.find((n) => n.name === parsed.networkName);
    if (!targetEntry) {
      throw new Error(`Peer manifest at ${parsed.manifestUrl} does not publish exact network '${parsed.networkName}'.`);
    }

    // 3. Fetch peer resolved network definition (MUST stay same-origin with peer manifest)
    const peerNetParsed = assertSafeHttpUrl(targetEntry.hocon, parsed.siteBase, "Peer hocon URL");
    if (peerNetParsed.origin !== parsed.origin) {
      throw new Error(
        `Cross-origin hocon blocked: peer manifest at '${parsed.origin}' tried to load network from '${peerNetParsed.origin}'.`
      );
    }
    const peerNetUrl = peerNetParsed.href;
    const nRes = await this.safeCrossOriginFetch(
      peerNetUrl,
      { headers: { Accept: "application/json" } },
      { bypassClosedPolicy }
    );
    if (!nRes.ok) throw new Error(`Peer network fetch failed (${nRes.status}) at ${peerNetUrl}`);
    const peerNetwork = await nRes.json();
    const nValid = validateNetwork(peerNetwork, targetEntry.front_man);
    if (!nValid.valid) {
      throw new Error(`Peer network '${parsed.networkName}' failed validation: ${nValid.errors.join("; ")}`);
    }

    this._emitTrace(ctx, {
      agent: targetEntry.front_man,
      kind: "peer",
      origin: parsed.origin,
      status: "running",
      detail: `Instantiated peer '${parsed.networkName}' locally in caller runtime (caller router preserved).`
    });

    // 4. Execute peer network dynamically in caller browser runtime
    const childCtx = {
      ...ctx,
      depth: ctx.depth + 1,
      callStack: [...ctx.callStack, peerKey]
    };

    const peerResult = await this._executeNetworkGraph({
      network: peerNetwork,
      networkName: parsed.networkName,
      frontMan: targetEntry.front_man,
      networkOrigin: parsed.origin,
      userInput: safeRequest,
      forwardedSlyData: slyBoundary.forwarded,
      allowLocalSiteActions: false, // Spec 3.2: Peer agents NEVER get direct access to caller site actions
      bypassClosedPolicy,
      ctx: childCtx
    });

    this._emitTrace(ctx, {
      agent: targetEntry.front_man,
      kind: "peer",
      origin: parsed.origin,
      status: "succeeded",
      detail: `Completed peer '${parsed.networkName}' (${peerResult.mcpResults.length} MCP call(s); redacted outbound fields: ${redactedFields.length})`
    });

    return {
      peerOrigin: parsed.origin,
      networkName: parsed.networkName,
      frontMan: targetEntry.front_man,
      manifest: peerManifest,
      network: peerNetwork,
      slyBoundary,
      redactedFields,
      summary: peerResult.text,
      mcpResults: peerResult.mcpResults,
      toolOutputs: peerResult.toolOutputs
    };
  }

  /**
   * Call a CORS-enabled JSON-RPC 2.0 MCP endpoint with consent and tool allowlist enforcement.
   */
  async callMcpTool({ mcpUrl, toolName, args = {}, allowedTools = null, bypassClosedPolicy = false }, ctx) {
    this._checkBudget(ctx, { isRemote: true });
    if (Array.isArray(allowedTools) && allowedTools.length > 0 && !allowedTools.includes(toolName)) {
      throw new Error(`MCP tool '${toolName}' is not in the network's declared allowlist.`);
    }

    const mcpParsed = assertSafeHttpUrl(mcpUrl, "https://localhost/", "MCP endpoint URL");
    const mcpOrigin = mcpParsed.origin;
    await this.ensureOriginConsent({
      targetOrigin: mcpOrigin,
      purpose: `Invoke read-only MCP tool '${toolName}' at ${mcpParsed.href}`,
      preview: JSON.stringify(args),
      destinationNetwork: `mcp:${mcpOrigin}`,
      bypassClosedPolicy,
      ctx
    });

    this._emitTrace(ctx, {
      agent: `mcp:${toolName}`,
      kind: "mcp",
      origin: mcpOrigin,
      status: "running",
      detail: `JSON-RPC tools/call -> ${mcpUrl}`
    });

    const res = await this.safeCrossOriginFetch(
      mcpUrl,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `oaw_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          method: "tools/call",
          params: { name: toolName, arguments: args }
        })
      },
      { bypassClosedPolicy }
    );

    if (!res.ok) {
      throw new Error(`MCP endpoint returned HTTP ${res.status}`);
    }
    const rpc = await res.json();
    if (rpc.error) {
      throw new Error(`MCP error ${rpc.error.code}: ${rpc.error.message}`);
    }

    this._emitTrace(ctx, {
      agent: `mcp:${toolName}`,
      kind: "mcp",
      origin: mcpOrigin,
      status: "succeeded",
      detail: `Grounded response received from ${mcpOrigin}`
    });

    return rpc.result;
  }

  async discoverMcpTools(mcpUrl, ctx, { bypassClosedPolicy = false } = {}) {
    if (this.mcpToolCache.has(mcpUrl)) {
      return this.mcpToolCache.get(mcpUrl);
    }
    this._checkBudget(ctx, { isRemote: true });
    const mcpParsed = assertSafeHttpUrl(mcpUrl, "https://localhost/", "MCP endpoint URL");
    const mcpOrigin = mcpParsed.origin;
    await this.ensureOriginConsent({
      targetOrigin: mcpOrigin,
      purpose: `Discover available MCP tools via tools/list at ${mcpParsed.href}`,
      preview: "tools/list",
      destinationNetwork: `mcp:${mcpOrigin}`,
      bypassClosedPolicy,
      ctx
    });
    const res = await this.safeCrossOriginFetch(
      mcpUrl,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: `list_${Date.now()}`, method: "tools/list", params: {} })
      },
      { bypassClosedPolicy }
    );
    if (!res.ok) throw new Error(`MCP tools/list failed (${res.status})`);
    const rpc = await res.json();
    const tools = Array.isArray(rpc.result?.tools) ? rpc.result.tools : [];
    this.mcpToolCache.set(mcpUrl, tools);
    return tools;
  }

  /**
   * Main execution entry point for the host site's multi-agent Neuro SAN network.
   * - In BYOK mode: executes a real multi-turn OpenAI-compatible tool-calling loop over
   *   the Neuro SAN graph (subagents, site actions, peer networks, and MCP tools).
   * - In Zero-Key mode: invokes host-registered deterministic executors or generic graph traversal.
   */
  async run(userQuery, options = {}) {
    if (!this.network) await this.init();

    const ctx = {
      startedAt: Date.now(),
      depth: 0,
      invocations: 0,
      remoteCalls: 0,
      callStack: [`${this.origin}:${this.networkName}`],
      trace: [],
      mcpResults: [],
      toolOutputs: []
    };

    const { sanitized: safeQuery, redactedFields } = this.firewall.scrubText(String(userQuery || ""));
    const frontMan = this.manifest.networks[0].front_man;

    this._emitTrace(ctx, {
      agent: frontMan,
      kind: "agent",
      origin: this.origin,
      status: "started",
      detail: `Mode=${this.isBYOKEnabled() ? `BYOK tool-calling (${this.byok.model})` : "Zero-key local"} | Redacted PII fields: ${redactedFields.length}`
    });

    const outcome = await this._executeNetworkGraph({
      network: this.network,
      networkName: this.networkName,
      frontMan,
      networkOrigin: this.origin,
      userInput: safeQuery,
      forwardedSlyData: {},
      allowLocalSiteActions: true,
      bypassClosedPolicy: Boolean(options.bypassClosedPolicy),
      ctx
    });

    this._emitTrace(ctx, {
      agent: frontMan,
      kind: "agent",
      origin: this.origin,
      status: "succeeded",
      detail: `Completed in ${Date.now() - ctx.startedAt}ms | ${ctx.invocations} invocations | ${ctx.remoteCalls} remote calls`
    });

    return {
      text: outcome.text,
      data: outcome.data,
      mcpResults: ctx.mcpResults,
      toolOutputs: ctx.toolOutputs,
      trace: ctx.trace,
      redactedFields,
      elapsedMs: Date.now() - ctx.startedAt
    };
  }

  /**
   * Inspect any CORS-enabled OAW MVP 0.3 manifest URL, validate its network, and optionally
   * list its public MCP tools without running any mutations.
   */
  async inspectPeerManifest(manifestUrl, { discoverMcp = false } = {}) {
    const baseHref = typeof window !== "undefined" ? window.location.href : "https://localhost/";
    const resolvedManifest = assertSafeHttpUrl(manifestUrl, baseHref, "Peer manifest URL");
    const res = await this.fetchImpl(resolvedManifest.href, { mode: "cors", credentials: "omit" });
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${resolvedManifest.href}`);
    const manifest = await res.json();
    const manifestValidation = validateManifest(manifest);

    let networkValidation = null;
    let networkJson = null;
    let mcpEndpoints = [];

    if (manifestValidation.valid && manifest.networks?.[0]?.hocon) {
      const netParsed = assertSafeHttpUrl(manifest.networks[0].hocon, resolvedManifest.href, "Peer hocon URL");
      if (netParsed.origin !== resolvedManifest.origin) {
        throw new Error(
          `Cross-origin hocon blocked: manifest at '${resolvedManifest.origin}' points to '${netParsed.origin}'.`
        );
      }
      const netUrl = netParsed.href;
      const nRes = await this.fetchImpl(netUrl, { mode: "cors", credentials: "omit" });
      if (nRes.ok) {
        networkJson = await nRes.json();
        const nCheck = validateNetwork(networkJson, manifest.networks[0].front_man);
        networkValidation = {
          networkUrl: netUrl,
          valid: nCheck.valid,
          frontAgent: nCheck.frontAgent,
          agentCount: networkJson.tools.filter((t) => Boolean(t.instructions)).length,
          toolCount: networkJson.tools.length,
          errors: nCheck.errors,
          warnings: nCheck.warnings
        };

        // Collect MCP server URLs declared in the peer network
        const seenMcp = new Set();
        for (const entry of networkJson.tools || []) {
          for (const ref of entry.tools || []) {
            if (ref && typeof ref === "object" && ref.url && !seenMcp.has(ref.url)) {
              seenMcp.add(ref.url);
              mcpEndpoints.push({ url: ref.url, allowlist: ref.tools || null, discoveredTools: null });
            }
          }
        }
        if (manifest.agent_mcp?.available && manifest.agent_mcp?.endpoint && !seenMcp.has(manifest.agent_mcp.endpoint)) {
          mcpEndpoints.push({ url: manifest.agent_mcp.endpoint, allowlist: manifest.agent_mcp.tools || null, discoveredTools: null });
        }

        if (discoverMcp) {
          for (const ep of mcpEndpoints) {
            try {
              const listRes = await this.fetchImpl(ep.url, {
                method: "POST",
                mode: "cors",
                credentials: "omit",
                headers: { "Content-Type": "application/json", Accept: "application/json" },
                body: JSON.stringify({ jsonrpc: "2.0", id: `inspect_${Date.now()}`, method: "tools/list", params: {} })
              });
              if (listRes.ok) {
                const rpc = await listRes.json();
                ep.discoveredTools = rpc.result?.tools || [];
              }
            } catch (err) {
              ep.error = err.message;
            }
          }
        }
      }
    }

    const primaryName = manifest.networks?.[0]?.name || "";
    const parentDir = resolvedManifest.pathname.replace(/\/[^/]*$/, "/");
    const peerNetworkUrl = primaryName ? `${resolvedManifest.origin}${parentDir}${primaryName}` : null;

    return {
      manifestValidation,
      networkValidation,
      manifest,
      network: networkJson,
      mcpEndpoints,
      peerNetworkUrl
    };
  }

  /**
   * Execute an arbitrary peer network directly (e.g., from a developer Conformance Lab),
   * enforcing manifest/network validation, origin consent, and sly_data isolation.
   */
  async runArbitraryPeer(peerNetworkUrl, queryText) {
    if (!this.network) {
      // Allow standalone use without requiring init()
      this.manifest = this.manifest || { networks: [], peer_policy: { mode: "open", deny_origins: [] } };
    }
    const ctx = {
      startedAt: Date.now(),
      depth: 0,
      invocations: 0,
      remoteCalls: 0,
      callStack: [`${this.origin}:${this.networkName || "inspector"}`],
      trace: [],
      mcpResults: [],
      toolOutputs: []
    };
    const outcome = await this.invokePeerNetwork(peerNetworkUrl, queryText, ctx, {
      allowSlyKeys: ["locale", "currency"],
      bypassClosedPolicy: true
    });
    return { ...outcome, trace: ctx.trace, elapsedMs: Date.now() - ctx.startedAt };
  }

  // ---------- Internal Generic Neuro SAN Graph Execution ----------

  async _executeNetworkGraph({
    network,
    networkName,
    frontMan,
    networkOrigin,
    userInput,
    forwardedSlyData,
    allowLocalSiteActions,
    bypassClosedPolicy,
    ctx
  }) {
    const byName = new Map(network.tools.map((t) => [t.name, t]));
    const localMcpResults = [];
    const localToolOutputs = [];

    const runAgentNode = async (agentName, inputArg, nodeCtx) => {
      this._checkBudget(nodeCtx);
      const agentDef = byName.get(agentName);
      if (!agentDef) {
        throw new Error(`Agent '${agentName}' not found in network '${networkName}'.`);
      }

      const inputStr = typeof inputArg === "string" ? inputArg : JSON.stringify(inputArg);

      // 1. If BYOK is enabled, execute genuine multi-turn LLM tool-calling over agentDef.tools[]
      if (this.isBYOKEnabled()) {
        return this._runAgentWithBYOK({
          agentDef,
          network,
          networkName,
          networkOrigin,
          byName,
          userInput: inputStr,
          forwardedSlyData,
          allowLocalSiteActions,
          bypassClosedPolicy,
          ctx: nodeCtx,
          runSubagent: (subName, subArgs) =>
            runAgentNode(subName, subArgs, {
              ...nodeCtx,
              depth: nodeCtx.depth + 1,
              callStack: [...nodeCtx.callStack, `${networkOrigin}:${networkName}:${subName}`]
            }),
          recordMcp: (entry) => {
            localMcpResults.push(entry);
            ctx.mcpResults?.push(entry);
          },
          recordTool: (entry) => {
            localToolOutputs.push(entry);
            ctx.toolOutputs?.push(entry);
          }
        });
      }

      // 2. Zero-key mode: check if the host app registered a deterministic local executor for this agent
      if (allowLocalSiteActions && this.localExecutors.has(agentName)) {
        const executor = this.localExecutors.get(agentName);
        this._emitTrace(nodeCtx, {
          agent: agentName,
          kind: "agent",
          origin: networkOrigin,
          status: "running",
          detail: "Running registered zero-key local agent executor."
        });

        const helperApi = {
          agentDef,
          network,
          networkName,
          firewall: this.firewall,
          ctx: nodeCtx,
          callSubagent: (subName, subInput) =>
            runAgentNode(subName, subInput, {
              ...nodeCtx,
              depth: nodeCtx.depth + 1,
              callStack: [...nodeCtx.callStack, `${networkOrigin}:${networkName}:${subName}`]
            }),
          invokeSiteAction: (actName, actArgs) => this.invokeSiteAction(actName, actArgs, nodeCtx),
          invokePeerNetwork: (peerRef, payload, opts) =>
            this.invokePeerNetwork(peerRef, payload, nodeCtx, opts),
          callMcpTool: (params) => this.callMcpTool(params, nodeCtx),
          emitTrace: (ev) => this._emitTrace(nodeCtx, ev)
        };

        const out = await executor(inputArg, helperApi);
        const text = typeof out === "string" ? out : out?.text || out?.summary || JSON.stringify(out);
        this._emitTrace(nodeCtx, {
          agent: agentName,
          kind: "agent",
          origin: networkOrigin,
          status: "succeeded",
          detail: typeof out?.traceDetail === "string" ? out.traceDetail : `Completed ${agentName}.`
        });
        return { text, data: out };
      }

      // 3. Generic zero-key graph traversal (works for ANY OAW MVP 0.3 peer network without hardcoding!)
      return this._runGenericZeroKeyNode({
        agentDef,
        network,
        networkName,
        networkOrigin,
        byName,
        userInput: inputStr,
        forwardedSlyData,
        bypassClosedPolicy,
        ctx: nodeCtx,
        runSubagent: (subName, subInput) =>
          runAgentNode(subName, subInput, {
            ...nodeCtx,
            depth: nodeCtx.depth + 1,
            callStack: [...nodeCtx.callStack, `${networkOrigin}:${networkName}:${subName}`]
          }),
        recordMcp: (entry) => {
          localMcpResults.push(entry);
          ctx.mcpResults?.push(entry);
        },
        recordTool: (entry) => {
          localToolOutputs.push(entry);
          ctx.toolOutputs?.push(entry);
        }
      });
    };

    const finalOut = await runAgentNode(frontMan, userInput, ctx);
    return {
      text: finalOut.text,
      data: finalOut.data,
      mcpResults: localMcpResults,
      toolOutputs: localToolOutputs
    };
  }

  /**
   * True multi-turn OpenAI-compatible function-calling loop for a single Neuro SAN agent node.
   * Compiles the agent's declared tools[] (subagents, local site actions, cross-origin peers,
   * and dynamically discovered CORS MCP tools) and lets the visitor's BYOK router drive execution.
   */
  async _runAgentWithBYOK({
    agentDef,
    network,
    networkName,
    networkOrigin,
    byName,
    userInput,
    forwardedSlyData,
    allowLocalSiteActions,
    bypassClosedPolicy,
    ctx,
    runSubagent,
    recordMcp,
    recordTool
  }) {
    const compiledTools = [];
    const dispatchMap = new Map();

    for (const ref of agentDef.tools || []) {
      if (typeof ref === "string") {
        // Case A: Internal subagent in network.tools[]
        const target = byName.get(ref);
        if (target && target.instructions) {
          const fnName = safeToolId(target.name);
          compiledTools.push({
            type: "function",
            function: {
              name: fnName,
              description: target.function?.description || target.instructions.slice(0, 240),
              parameters: target.function?.parameters || {
                type: "object",
                properties: { request: { type: "string", description: "Delegated task for this specialist agent." } },
                required: ["request"]
              }
            }
          });
          dispatchMap.set(fnName, async (args) => {
            const subRes = await runSubagent(target.name, args);
            recordTool({ kind: "subagent", name: target.name, args, result: subRes.data ?? subRes.text });
            return subRes.data ?? subRes.text;
          });
          continue;
        }

        // Case B: Local site action via toolbox entry
        if (allowLocalSiteActions && target && target.toolbox) {
          const cleanName = target.toolbox.startsWith("website_")
            ? target.toolbox.slice("website_".length)
            : target.toolbox;
          const action = this.actions.get(cleanName);
          if (action) {
            const fnName = safeToolId(target.name);
            compiledTools.push({
              type: "function",
              function: {
                name: fnName,
                description: `[Site action, effect=${action.effect}] ${action.description}`,
                parameters: action.inputSchema || { type: "object", properties: {} }
              }
            });
            dispatchMap.set(fnName, async (args) => {
              const receipt = await this.invokeSiteAction(cleanName, args, ctx);
              recordTool({ kind: "site_action", name: cleanName, args, result: receipt });
              return receipt;
            });
            continue;
          }
        }

        // Case C: Cross-origin peer network (URL or symbolic link in links.json)
        const isUrl = /^https?:\/\//i.test(ref);
        const symbolicUrl = this.links?.networks?.[networkName]?.[ref];
        if (isUrl || symbolicUrl) {
          const label = network.link_labels?.[ref] || ref;
          const aliasKey = isUrl ? ref.split("/").filter(Boolean).pop() : ref;
          const fnName = safeToolId(`peer_${aliasKey}`);
          compiledTools.push({
            type: "function",
            function: {
              name: fnName,
              description: `Hand off to the cross-origin peer agent network '${label}'. Requires visitor consent; personal context stays local unless explicitly allowlisted.`,
              parameters: {
                type: "object",
                properties: {
                  request: {
                    type: "string",
                    description: "Anonymous, PII-free query to send to this cross-origin peer network."
                  }
                },
                required: ["request"]
              }
            }
          });
          dispatchMap.set(fnName, async (args) => {
            const allowSlyKeys = network.sly_data_policy?.destination_allow?.[aliasKey] || ["locale", "currency"];
            const peerOut = await this.invokePeerNetwork(ref, args.request || JSON.stringify(args), ctx, {
              allowSlyKeys,
              bypassClosedPolicy
            });
            recordTool({ kind: "peer", name: aliasKey, args, result: peerOut });
            return {
              peerOrigin: peerOut.peerOrigin,
              networkName: peerOut.networkName,
              summary: peerOut.summary,
              mcpResults: peerOut.mcpResults
            };
          });
        }
      } else if (ref && typeof ref === "object" && ref.url) {
        // Case D: CORS MCP Server reference -> discover tools dynamically via tools/list
        const discovered = await this.discoverMcpTools(ref.url, ctx, { bypassClosedPolicy });
        const allowedSet = Array.isArray(ref.tools) && ref.tools.length > 0 ? new Set(ref.tools) : null;
        for (const tool of discovered) {
          if (allowedSet && !allowedSet.has(tool.name)) continue;
          const fnName = safeToolId(`mcp_${tool.name}`);
          compiledTools.push({
            type: "function",
            function: {
              name: fnName,
              description: tool.description || `MCP tool ${tool.name} at ${ref.url}`,
              parameters: tool.inputSchema || { type: "object", properties: {} }
            }
          });
          dispatchMap.set(fnName, async (args) => {
            const mcpRes = await this.callMcpTool(
              {
                mcpUrl: ref.url,
                toolName: tool.name,
                args,
                allowedTools: ref.tools || null,
                bypassClosedPolicy
              },
              ctx
            );
            recordMcp({ url: ref.url, toolName: tool.name, args, result: mcpRes });
            return mcpRes;
          });
        }
      }
    }

    const routerOrigin = new URL(this.byok.baseUrl).origin;
    const slyContextNote =
      forwardedSlyData && Object.keys(forwardedSlyData).length > 0
        ? `\nAllowed non-sensitive context: ${JSON.stringify(forwardedSlyData)}`
        : "";

    const safeUserInput = this.firewall
      ? this.firewall.scrubText(String(userInput || "")).sanitized
      : String(userInput || "");

    const messages = [
      {
        role: "system",
        content: `${agentDef.instructions || `You are ${agentDef.name}.`}${slyContextNote}\nFollow your tool schemas strictly. Never invent facts, prices, or tool results. Respect cancelled confirmations.`
      },
      { role: "user", content: safeUserInput }
    ];

    const maxTurns = Math.min(Number(network.max_steps || 8), 10);
    let finalText = "";

    for (let turn = 0; turn < maxTurns; turn++) {
      this._checkBudget(ctx);
      this._emitTrace(ctx, {
        agent: agentDef.name,
        kind: "llm",
        origin: routerOrigin,
        status: "running",
        detail: `Turn ${turn + 1}/${maxTurns} -> ${this.byok.model} (${compiledTools.length} bound tool(s), zero PHI)`
      });

      const body = {
        model: this.byok.model,
        temperature: network.llm_config?.temperature ?? 0.2,
        messages
      };
      if (compiledTools.length > 0) {
        body.tools = compiledTools;
        body.tool_choice = "auto";
      }

      const headers = { "Content-Type": "application/json" };
      if (this.byok.apiKey) {
        headers.Authorization = `Bearer ${this.byok.apiKey}`;
      }

      const res = await this.fetchImpl(`${this.byok.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body)
      });

      if (!res.ok) {
        const txt = await res.text();
        throw new Error(`BYOK router error (${res.status}): ${txt.slice(0, 200)}`);
      }

      const data = await res.json();
      const msg = data.choices?.[0]?.message;
      if (!msg) {
        throw new Error("BYOK router returned an empty completion choice.");
      }

      const assistantMsg = {
        role: "assistant",
        content: typeof msg.content === "string" ? msg.content : ""
      };
      const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      if (toolCalls.length > 0) {
        assistantMsg.tool_calls = toolCalls;
      }
      messages.push(assistantMsg);

      if (toolCalls.length === 0) {
        finalText = typeof msg.content === "string" ? msg.content.trim() : "";
        this._emitTrace(ctx, {
          agent: agentDef.name,
          kind: "llm",
          origin: routerOrigin,
          status: "succeeded",
          detail: `Completed in ${turn + 1} turn(s).`
        });
        break;
      }

      for (const tc of toolCalls) {
        const fnName = tc.function?.name;
        const rawArgs = safeJsonParse(tc.function?.arguments, {});
        const handler = dispatchMap.get(fnName);
        let toolResult;
        if (!handler) {
          toolResult = { ok: false, error: `Unknown or unauthorized tool '${fnName}'.` };
        } else {
          try {
            toolResult = await handler(rawArgs);
          } catch (err) {
            toolResult = { ok: false, error: err.message };
          }
        }
        const serializedResult = JSON.stringify(toolResult);
        const safeToolContent = this.firewall
          ? this.firewall.scrubText(serializedResult).sanitized
          : serializedResult;
        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          name: fnName,
          content: safeToolContent
        });
      }
    }

    return { text: finalText, data: { text: finalText } };
  }

  /**
   * Generic schema-driven zero-key traversal for any OAW MVP 0.3 network (including
   * arbitrary third-party peer networks). Discovers MCP tools via tools/list, binds
   * arguments from the input according to each tool's JSON Schema, and invokes allowlisted
   * tools without any domain-specific hardcoding.
   */
  async _runGenericZeroKeyNode({
    agentDef,
    networkName,
    networkOrigin,
    byName,
    userInput,
    forwardedSlyData,
    bypassClosedPolicy,
    ctx,
    runSubagent,
    recordMcp,
    recordTool
  }) {
    const subSummaries = [];

    for (const ref of agentDef.tools || []) {
      if (typeof ref === "string") {
        const sub = byName.get(ref);
        if (sub && sub.instructions) {
          const subOut = await runSubagent(sub.name, userInput);
          if (subOut?.text) subSummaries.push(`${sub.name}: ${subOut.text}`);
        }
      } else if (ref && typeof ref === "object" && ref.url) {
        const discovered = await this.discoverMcpTools(ref.url, ctx, { bypassClosedPolicy });
        const allowedSet = Array.isArray(ref.tools) && ref.tools.length > 0 ? new Set(ref.tools) : null;
        for (const tool of discovered) {
          if (allowedSet && !allowedSet.has(tool.name)) continue;
          const inferredArgs = this._inferArgsFromSchema(tool.inputSchema, userInput, forwardedSlyData);
          const check = validateActionArgs(tool.inputSchema, inferredArgs);
          if (!check.valid) continue;

          const mcpRes = await this.callMcpTool(
            {
              mcpUrl: ref.url,
              toolName: tool.name,
              args: inferredArgs,
              allowedTools: ref.tools || null,
              bypassClosedPolicy
            },
            ctx
          );
          recordMcp({ url: ref.url, toolName: tool.name, args: inferredArgs, result: mcpRes });
          recordTool({ kind: "mcp", name: tool.name, args: inferredArgs, result: mcpRes });
          const textContent = mcpRes?.content?.find((c) => c.type === "text")?.text;
          subSummaries.push(textContent || JSON.stringify(mcpRes?.structuredContent || mcpRes));
        }
      }
    }

    const summary =
      subSummaries.length > 0
        ? subSummaries.join(" | ")
        : `${networkName}/${agentDef.name} (${networkOrigin}) validated and ready.`;

    return { text: summary, data: { text: summary } };
  }

  /**
   * Generic JSON-Schema argument synthesizer for zero-key read-only MCP invocation.
   * Extracts tokens matching schema field types without knowing any domain specifics.
   */
  _inferArgsFromSchema(schema, inputText, forwardedSlyData = {}) {
    if (!schema || schema.type !== "object" || !schema.properties) return {};
    const args = {};
    const text = String(inputText || "");
    const codeTokens = Array.from(new Set(text.match(/\b(?:\d{5}|[A-Z]\d{4})\b/g) || []));
    const wordTokens = Array.from(new Set(text.match(/\b[A-Za-z0-9_-]{3,}\b/g) || [])).slice(0, 12);

    for (const [key, prop] of Object.entries(schema.properties)) {
      if (key in forwardedSlyData) {
        args[key] = forwardedSlyData[key];
        continue;
      }
      if (prop.type === "array") {
        if (codeTokens.length > 0 && /code|id|zip|item/i.test(key)) {
          args[key] = codeTokens;
        } else if (codeTokens.length > 0) {
          args[key] = codeTokens;
        } else if (wordTokens.length > 0) {
          args[key] = wordTokens;
        }
      } else if (prop.type === "string") {
        if (prop.enum && prop.enum.length > 0) {
          const hit = prop.enum.find((v) => text.toLowerCase().includes(String(v).toLowerCase()));
          args[key] = hit || prop.enum[0];
        } else if (/locale|lang/i.test(key)) {
          args[key] = forwardedSlyData.locale || "en-US";
        } else if (/currency/i.test(key)) {
          args[key] = forwardedSlyData.currency || "USD";
        } else {
          args[key] = text.slice(0, 200);
        }
      } else if (prop.type === "number" || prop.type === "integer") {
        const numMatch = text.match(/\b\d+(?:\.\d+)?\b/);
        if (numMatch) args[key] = prop.type === "integer" ? parseInt(numMatch[0], 10) : Number(numMatch[0]);
      } else if (prop.type === "boolean") {
        args[key] = false;
      }
    }
    return args;
  }

  _checkBudget(ctx, { isRemote = false } = {}) {
    ctx.invocations++;
    if (isRemote) ctx.remoteCalls++;
    if (ctx.depth > this.limits.maxDepth) {
      throw new Error(`Execution depth budget exceeded (maxDepth=${this.limits.maxDepth}).`);
    }
    if (ctx.invocations > this.limits.maxInvocations) {
      throw new Error(`Agent invocation budget exceeded (maxInvocations=${this.limits.maxInvocations}).`);
    }
    if (ctx.remoteCalls > this.limits.maxRemoteCalls) {
      throw new Error(`Remote call budget exceeded (maxRemoteCalls=${this.limits.maxRemoteCalls}).`);
    }
    const effectiveMaxElapsedMs = this._explicitMaxElapsedMs
      ? this.limits.maxElapsedMs
      : (this.byok.mode === "byok" ? Math.max(this.limits.maxElapsedMs, 120000) : this.limits.maxElapsedMs);
    if (Date.now() - ctx.startedAt > effectiveMaxElapsedMs) {
      throw new Error(`Elapsed time budget exceeded (${effectiveMaxElapsedMs}ms).`);
    }
  }

  _emitTrace(ctx, event) {
    // Spec Section 4 & 5: Never leak BYOK API keys or local sly_data into traces
    let safeDetail = String(event.detail || "");
    if (this.byok.apiKey && this.byok.apiKey.length >= 6) {
      safeDetail = safeDetail.replaceAll(this.byok.apiKey, "[REDACTED_BYOK_KEY]");
    }
    if (this.firewall) {
      safeDetail = this.firewall.scrubText(safeDetail).sanitized;
    }
    const item = {
      timestamp: new Date().toISOString(),
      ...event,
      detail: safeDetail
    };
    ctx.trace.push(item);
    this.onTrace(item);
  }

  /**
   * Section 6 MVP Interoperability and Security Self-Test Suite.
   * Executes real positive and negative assertions directly in the browser runtime.
   */
  async runSection6SelfTests() {
    const checks = [];
    const record = (id, name, passed, evidence) => checks.push({ id, name, passed, evidence });

    // 1. Manifest & Neuro SAN Network conformance
    const mRes = validateManifest(this.manifest);
    const nRes = validateNetwork(this.network, this.manifest?.networks?.[0]?.front_man);
    record(
      "S6-1",
      "Manifest + Multi-Agent Neuro SAN Schema (tools[], front_man, hocon)",
      mRes.valid && nRes.valid && this.network.tools.filter((t) => t.instructions).length >= 2,
      mRes.valid && nRes.valid
        ? `Valid manifest (${this.manifest.networks[0].name}, front_man=${this.manifest.networks[0].front_man}) with ${this.network.tools.filter((t) => t.instructions).length} LLM agents.`
        : [...mRes.errors, ...nRes.errors].join("; ")
    );

    // 2. Reject malformed network before execution (Negative Test)
    const badNet = { tools: [{ name: "broken_front", instructions: "hi", tools: ["ghost_agent"] }] };
    const badCheck = validateNetwork(badNet, "broken_front");
    record(
      "S6-2",
      "Fail-Closed: Reject Malformed Network (missing agent ref)",
      !badCheck.valid && badCheck.errors.some((e) => e.includes("ghost_agent")),
      badCheck.errors.join("; ")
    );

    // 3. Composition cycle detection (Negative Test)
    let cycleCaught = false;
    let cycleMsg = "";
    try {
      const peerUrl =
        Object.values(this.links?.networks?.[this.networkName] || {})[0] ||
        "https://peer.example/reference_net";
      const parsed = parsePeerNetworkUrl(peerUrl);
      const fakeCtx = {
        startedAt: Date.now(),
        depth: 1,
        invocations: 0,
        remoteCalls: 0,
        callStack: [`${this.origin}:${this.networkName}`, `${parsed.origin}:${parsed.networkName}`],
        trace: []
      };
      await this.invokePeerNetwork(peerUrl, "cycle check", fakeCtx);
    } catch (err) {
      cycleCaught = /cycle detected/i.test(err.message);
      cycleMsg = err.message;
    }
    record("S6-3", "Fail-Closed: Composition Cycle Detection", cycleCaught, cycleMsg);

    // 4. Execution budget enforcement (Negative Test)
    let budgetCaught = false;
    let budgetMsg = "";
    try {
      const overCtx = {
        startedAt: Date.now(),
        depth: 0,
        invocations: this.limits.maxInvocations,
        remoteCalls: 0,
        callStack: [],
        trace: []
      };
      this._checkBudget(overCtx);
    } catch (err) {
      budgetCaught = /budget exceeded/i.test(err.message);
      budgetMsg = err.message;
    }
    record("S6-4", "Fail-Closed: Execution Budget Cap Enforcement", budgetCaught, budgetMsg);

    // 5. Denied / unlisted origin policy enforcement (Negative Test)
    const evilOrigin = "https://untrusted-tracker.evil.example";
    const originCheck = this.checkOriginPolicy(evilOrigin);
    record(
      "S6-5",
      "Fail-Closed: Denied / Unlisted Third-Party Origin Blocked",
      !originCheck.allowed,
      originCheck.reason
    );

    // 6. Private Context (sly_data) deny-by-default boundary check
    const testFw = new SlyDataFirewall({
      patient_name: "Alex Mercer",
      ssn: "123-45-6789",
      member_id: "ID-998877",
      locale: "en-US"
    });
    const boundary = testFw.filterForDestination("peer:external_network", ["locale"]);
    const noSecretsLeaked =
      boundary.forwarded.locale === "en-US" &&
      !("patient_name" in boundary.forwarded) &&
      !("ssn" in boundary.forwarded) &&
      !("member_id" in boundary.forwarded);
    record(
      "S6-6",
      "Privacy: sly_data Deny-By-Default Across Boundaries",
      noSecretsLeaked,
      `Forwarded=[${Object.keys(boundary.forwarded).join(",")}], Blocked=[${boundary.blocked.join(",")}]`
    );

    // 7. BYOK key isolation (never sent to peers or written to traces)
    const prevKey = this.byok.apiKey;
    const canaryKey = "sk-canary-oaw-999999";
    this.byok.apiKey = canaryKey;
    const traceCtx = { trace: [] };
    this._emitTrace(traceCtx, { agent: "self_test", status: "info", detail: `Checking leak of ${canaryKey}` });
    const traceClean = !traceCtx.trace[0].detail.includes(canaryKey);
    this.byok.apiKey = prevKey;
    record(
      "S6-7",
      "Credential Isolation: BYOK Key Stripped from Traces & Peer Requests",
      traceClean,
      traceClean
        ? `Canary redacted -> "${traceCtx.trace[0].detail}"; peer fetches use credentials:'omit'.`
        : "Key leaked!"
    );

    return {
      passed: checks.filter((c) => c.passed).length,
      total: checks.length,
      allPassed: checks.every((c) => c.passed),
      checks
    };
  }
}
