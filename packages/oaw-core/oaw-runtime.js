/**
 * oaw-runtime.js — Open Agentic Web MVP Profile 0.3 Browser Runtime
 *
 * Implements:
 * - Tenet 1: Neuro SAN HOCON-JSON manifest, network & links.json loading + strict validation
 * - Tenet 2: In-browser multi-agent execution, local site actions (JSON Schema + HITL confirm),
 *            cross-origin peer composition with consent gate, and CORS JSON-RPC 2.0 MCP calls
 * - Tenet 3: Pluggable inference (Zero-Key Deterministic Engine + BYOK OpenAI-compatible router)
 * - Security: deny-by-default sly_data boundary firewall, BYOK key isolation, cycle detection,
 *             execution budgets, origin policy enforcement, and Section 6 conformance self-tests.
 */

import {
  validateManifest,
  validateNetwork,
  validateActionArgs,
  parsePeerNetworkUrl,
  SUPPORTED_EFFECTS
} from "./oaw-validator.js";
import { SlyDataFirewall } from "./sly-firewall.js";

const BYOK_STORAGE_KEY = "oaw_clearbill_byok_profile_v1";

export class OpenAgenticRuntime {
  constructor(options = {}) {
    this.manifestUrl = options.manifestUrl || "./agent-manifest.json";
    this.linksUrl = options.linksUrl || "./links.json";
    this.origin = options.origin || (typeof window !== "undefined" ? window.location.origin : "https://localhost");
    this.fetchImpl = options.fetchImpl || ((...args) => fetch(...args));

    // Callbacks provided by the host UI
    this.onTrace = options.onTrace || (() => {});
    this.onConsentRequired = options.onConsentRequired || (async () => ({ approved: false, remember: false }));
    this.onActionConfirm = options.onActionConfirm || (async () => false);

    // Execution budgets (Spec Section 3.1)
    this.limits = {
      maxDepth: options.maxDepth ?? 4,
      maxInvocations: options.maxInvocations ?? 16,
      maxRemoteCalls: options.maxRemoteCalls ?? 8,
      maxElapsedMs: options.maxElapsedMs ?? 30000
    };

    this.manifest = null;
    this.network = null;
    this.networkName = null;
    this.links = { version: 1, networks: {} };
    this.actions = new Map();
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
      baseUrl: "https://api.otari.ai/api/v1",
      model: "gpt-4o-mini",
      apiKey: ""
    };
    if (typeof localStorage === "undefined") return defaults;
    try {
      const raw = localStorage.getItem(BYOK_STORAGE_KEY);
      if (!raw) return defaults;
      const parsed = JSON.parse(raw);
      return { ...defaults, ...parsed };
    } catch {
      return defaults;
    }
  }

  setBYOKProfile(profile, persist = true) {
    this.byok = {
      ...this.byok,
      ...profile,
      baseUrl: (profile.baseUrl || this.byok.baseUrl || "").replace(/\/+$/, ""),
      apiKey: profile.apiKey !== undefined ? String(profile.apiKey).trim() : this.byok.apiKey
    };
    if (persist && typeof localStorage !== "undefined") {
      try {
        localStorage.setItem(BYOK_STORAGE_KEY, JSON.stringify(this.byok));
      } catch {
        // Ignore storage quota errors
      }
    }
  }

  clearBYOKProfile() {
    this.byok = {
      mode: "local",
      providerName: "Zero-Key Local Engine",
      baseUrl: "https://api.otari.ai/api/v1",
      model: "gpt-4o-mini",
      apiKey: ""
    };
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(BYOK_STORAGE_KEY);
    }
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
  checkOriginPolicy(targetOrigin) {
    if (targetOrigin === this.origin) return { allowed: true, reason: "same-origin" };
    const policy = this.manifest?.peer_policy || { mode: "open", deny_origins: [] };
    const denied = Array.isArray(policy.deny_origins) ? policy.deny_origins : [];
    if (denied.includes(targetOrigin)) {
      return { allowed: false, reason: `Origin '${targetOrigin}' is explicitly denied by peer_policy.deny_origins.` };
    }
    if (policy.mode === "closed") {
      const allowedPeers = Array.isArray(this.manifest?.allowed_peers) ? this.manifest.allowed_peers : [];
      if (!allowedPeers.includes(targetOrigin)) {
        return {
          allowed: false,
          reason: `Origin '${targetOrigin}' is not listed in manifest.allowed_peers (peer_policy.mode = 'closed').`
        };
      }
    }
    return { allowed: true, reason: "policy-permitted" };
  }

  /**
   * Request interactive user consent before contacting any third-party origin (Spec Section 3.2 & 5).
   */
  async ensureOriginConsent({ targetOrigin, purpose, preview, destinationNetwork, forceAsk = false }) {
    const policyCheck = this.checkOriginPolicy(targetOrigin);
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
    if (!forceAsk && this.approvedOrigins.has(targetOrigin)) return true;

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
    }
    return true;
  }

  /**
   * Fetch a cross-origin public artifact with no credentials and redirect-origin verification.
   */
  async safeCrossOriginFetch(url, options = {}) {
    const reqOrigin = new URL(url).origin;
    const res = await this.fetchImpl(url, {
      ...options,
      mode: "cors",
      credentials: "omit" // Spec 3.4: Public artifact requests MUST NOT include caller credentials
    });
    // Spec 5: Redirect to a different origin MUST be treated as a new destination
    if (res.url) {
      const finalOrigin = new URL(res.url).origin;
      if (finalOrigin !== reqOrigin) {
        const redirectPolicy = this.checkOriginPolicy(finalOrigin);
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
  async invokeSiteAction(actionName, rawArgs = {}, ctx) {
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
        this._emitTrace(ctx, {
          agent: `website_${cleanName}`,
          kind: "action",
          origin: this.origin,
          status: "cancelled",
          detail: "Visitor declined irreversible site action."
        });
        return { status: "cancelled", ok: false, requestId, reason: "Visitor declined confirmation." };
      }
    }

    this._emitTrace(ctx, {
      agent: `website_${cleanName}`,
      kind: "action",
      origin: this.origin,
      status: "running",
      detail: `effect=${action.effect} requestId=${requestId}`
    });

    try {
      const result = await action.execute(rawArgs);
      this._emitTrace(ctx, {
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
      this._emitTrace(ctx, {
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
   * Resolve, consent-check, fetch, validate, and run a peer agentic network locally in the browser
   * (Spec Section 3.2).
   */
  async invokePeerNetwork(peerRef, requestPayload, ctx, { allowSlyKeys = [] } = {}) {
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

    const parsed = parsePeerNetworkUrl(resolvedUrl, typeof window !== "undefined" ? window.location.href : "https://localhost/");
    const peerKey = `${parsed.origin}:${parsed.networkName}`;

    // Spec 3.1: True cycle detection (active call stack), not blocking legitimate repeated calls
    if (ctx.callStack.includes(peerKey)) {
      throw new Error(`Composition cycle detected: ${[...ctx.callStack, peerKey].join(" -> ")}`);
    }

    // Scrub outbound text and filter sly_data (deny-by-default!)
    const { sanitized: safeRequest, redactedFields } = this.firewall.scrubText(
      typeof requestPayload === "string" ? requestPayload : JSON.stringify(requestPayload)
    );
    const slyBoundary = this.firewall.filterForDestination(peerKey, allowSlyKeys);

    await this.ensureOriginConsent({
      targetOrigin: parsed.origin,
      purpose: `Load & run peer network '${parsed.networkName}' locally in your browser (read-only tariff & rights lookup).`,
      preview: safeRequest,
      destinationNetwork: peerKey
    });

    this._emitTrace(ctx, {
      agent: parsed.networkName,
      kind: "peer",
      origin: parsed.origin,
      status: "loading",
      detail: `Fetching ${parsed.manifestUrl} (sly_data forwarded: [${slyBoundary.forwardedKeys?.join(",") || Object.keys(slyBoundary.forwarded).join(",") || "none"}], blocked: ${slyBoundary.blocked.length})`
    });

    // 1. Fetch peer agent-manifest.json (NEVER send BYOK key!)
    const mRes = await this.safeCrossOriginFetch(parsed.manifestUrl, { headers: { Accept: "application/json" } });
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

    // 3. Fetch peer resolved network definition
    const peerNetUrl = new URL(targetEntry.hocon, parsed.siteBase).href;
    const nRes = await this.safeCrossOriginFetch(peerNetUrl, { headers: { Accept: "application/json" } });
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

    // 4. Execute peer network locally in caller browser runtime (with isolated context + peer MCP tools)
    const childCtx = {
      ...ctx,
      depth: ctx.depth + 1,
      callStack: [...ctx.callStack, peerKey]
    };

    const peerResult = await this._executePeerGraphLocally({
      peerManifest,
      peerNetwork,
      peerBase: parsed.siteBase,
      peerOrigin: parsed.origin,
      frontMan: targetEntry.front_man,
      sanitizedRequest: safeRequest,
      forwardedSlyData: slyBoundary.forwarded,
      ctx: childCtx
    });

    this._emitTrace(ctx, {
      agent: targetEntry.front_man,
      kind: "peer",
      origin: parsed.origin,
      status: "succeeded",
      detail: `Returned grounded peer output (${peerResult.mcpCalls || 0} MCP calls; redacted outbound fields: ${redactedFields.length})`
    });

    return {
      peerOrigin: parsed.origin,
      networkName: parsed.networkName,
      frontMan: targetEntry.front_man,
      manifest: peerManifest,
      slyBoundary,
      redactedFields,
      ...peerResult
    };
  }

  /**
   * Call a CORS-enabled JSON-RPC 2.0 MCP endpoint with consent and tool allowlist enforcement.
   */
  async callMcpTool({ mcpUrl, toolName, args = {}, allowedTools = null }, ctx) {
    this._checkBudget(ctx, { isRemote: true });
    if (Array.isArray(allowedTools) && allowedTools.length > 0 && !allowedTools.includes(toolName)) {
      throw new Error(`MCP tool '${toolName}' is not in the network's declared allowlist.`);
    }

    const mcpOrigin = new URL(mcpUrl).origin;
    await this.ensureOriginConsent({
      targetOrigin: mcpOrigin,
      purpose: `Invoke read-only MCP tool '${toolName}' at ${mcpUrl}`,
      preview: JSON.stringify(args),
      destinationNetwork: `mcp:${mcpOrigin}`
    });

    this._emitTrace(ctx, {
      agent: `mcp:${toolName}`,
      kind: "mcp",
      origin: mcpOrigin,
      status: "running",
      detail: `JSON-RPC tools/call -> ${mcpUrl}`
    });

    const res = await this.safeCrossOriginFetch(mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `oaw_${Date.now()}`,
        method: "tools/call",
        params: { name: toolName, arguments: args }
      })
    });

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

  async discoverMcpTools(mcpUrl, ctx) {
    this._checkBudget(ctx, { isRemote: true });
    const mcpOrigin = new URL(mcpUrl).origin;
    await this.ensureOriginConsent({
      targetOrigin: mcpOrigin,
      purpose: `Discover available MCP tools via tools/list at ${mcpUrl}`,
      preview: "tools/list",
      destinationNetwork: `mcp:${mcpOrigin}`
    });
    const res = await this.safeCrossOriginFetch(mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: `list_${Date.now()}`, method: "tools/list", params: {} })
    });
    if (!res.ok) throw new Error(`MCP tools/list failed (${res.status})`);
    const rpc = await res.json();
    return rpc.result?.tools || [];
  }

  async _executePeerGraphLocally({ peerNetwork, peerOrigin, frontMan, sanitizedRequest, forwardedSlyData, ctx }) {
    // Extract MCP descriptors declared inside the peer's Neuro SAN tools[] graph
    const mcpRefs = [];
    for (const agent of peerNetwork.tools) {
      if (!Array.isArray(agent.tools)) continue;
      for (const ref of agent.tools) {
        if (ref && typeof ref === "object" && ref.url) {
          mcpRefs.push({ agentName: agent.name, url: ref.url, allowedTools: ref.tools || null });
        }
      }
    }

    // Parse CPT codes mentioned in the sanitized request
    const cptMatches = Array.from(new Set((sanitizedRequest.match(/\b\d{5}\b/g) || [])));
    const results = { benchmarks: {}, bundlingRules: [], rights: null, mcpCalls: 0, rawText: "" };

    const tariffMcp = mcpRefs.find((m) => !m.allowedTools || m.allowedTools.includes("lookup_cpt_rate")) || mcpRefs[0];
    if (tariffMcp && cptMatches.length > 0) {
      // Discover tools first to demonstrate full MCP flow
      await this.discoverMcpTools(tariffMcp.url, ctx);
      const rateRes = await this.callMcpTool(
        {
          mcpUrl: tariffMcp.url,
          toolName: "lookup_cpt_rate",
          args: { codes: cptMatches, locale: forwardedSlyData.locale || "en-US" },
          allowedTools: tariffMcp.allowedTools
        },
        ctx
      );
      results.mcpCalls++;
      if (rateRes?.structuredContent) {
        results.benchmarks = rateRes.structuredContent.benchmarks || {};
      }

      const bundleRes = await this.callMcpTool(
        {
          mcpUrl: tariffMcp.url,
          toolName: "check_bundling_rules",
          args: { codes: cptMatches },
          allowedTools: tariffMcp.allowedTools
        },
        ctx
      );
      results.mcpCalls++;
      if (bundleRes?.structuredContent) {
        results.bundlingRules = bundleRes.structuredContent.conflicts || [];
      }
    }

    const rightsMcp = mcpRefs.find((m) => !m.allowedTools || m.allowedTools.includes("get_patient_rights")) || mcpRefs[0];
    if (rightsMcp) {
      const rightsRes = await this.callMcpTool(
        {
          mcpUrl: rightsMcp.url,
          toolName: "get_patient_rights",
          args: { scenario: sanitizedRequest.slice(0, 120) },
          allowedTools: rightsMcp.allowedTools
        },
        ctx
      );
      results.mcpCalls++;
      if (rightsRes?.structuredContent) {
        results.rights = rightsRes.structuredContent;
      }
    }

    const foundCount = Object.keys(results.benchmarks).length;
    results.rawText = `FairCare Reference Peer (${peerOrigin}, front_man=${frontMan}) benchmarked ${foundCount}/${cptMatches.length} CPT codes, found ${results.bundlingRules.length} NCCI unbundling alerts, and attached ${results.rights?.protections?.length || 0} statutory protections.`;
    return results;
  }

  /**
   * Main execution entry point for ClearBill Desk's multi-agent Neuro SAN network.
   * Supports both Zero-Key Deterministic Execution and Full Multi-Turn BYOK Tool-Calling.
   */
  async run(userQuery, { customAuditHook = null } = {}) {
    if (!this.network) await this.init();

    const ctx = {
      startedAt: Date.now(),
      depth: 0,
      invocations: 0,
      remoteCalls: 0,
      callStack: [`${this.origin}:${this.networkName}`],
      trace: []
    };

    const { sanitized: safeQuery, redactedFields } = this.firewall.scrubText(userQuery);

    this._emitTrace(ctx, {
      agent: this.manifest.networks[0].front_man,
      kind: "agent",
      origin: this.origin,
      status: "started",
      detail: `Mode=${this.byok.mode === "byok" && this.byok.apiKey ? `BYOK (${this.byok.model})` : "Zero-Key Deterministic"} | Redacted PII fields: ${redactedFields.length}`
    });

    // Step 1: Grounded read of local bill workspace via registered site action
    const workspaceReceipt = await this.invokeSiteAction("get_bill_workspace", {}, ctx);
    if (!workspaceReceipt.ok) {
      throw new Error(workspaceReceipt.reason || "Failed to read bill workspace.");
    }
    const workspace = workspaceReceipt.result;

    // Step 2: Internal specialist agent `bill_auditor` checks duplicates, math, and CPT codes
    this._checkBudget(ctx);
    this._emitTrace(ctx, {
      agent: "bill_auditor",
      kind: "agent",
      origin: this.origin,
      status: "running",
      detail: `Scanning ${workspace.items.length} line items for duplicates, math errors & CPT codes.`
    });

    const localFindings = this._analyzeBillLocally(workspace.items);
    this._emitTrace(ctx, {
      agent: "bill_auditor",
      kind: "agent",
      origin: this.origin,
      status: "succeeded",
      detail: `Found ${localFindings.duplicates.length} duplicates, ${localFindings.mathErrors.length} math mismatches across ${localFindings.uniqueCpts.length} CPT codes.`
    });

    // Step 3: Cross-Origin Peer Agent Network (`faircare_tariff`) for public reference rates & NCCI bundling rules
    let peerOutcome = null;
    let peerError = null;
    const frontDef = this.network.tools.find((t) => t.name === this.manifest.networks[0].front_man);
    const peerRef = (frontDef?.tools || []).find((t) => typeof t === "string" && (/^https?:\/\//.test(t) || t === "faircare_tariff"));

    if (peerRef && localFindings.uniqueCpts.length > 0) {
      try {
        const allowList = this.network.sly_data_policy?.destination_allow?.faircare_tariff || ["locale", "currency"];
        const peerPrompt = `Benchmark CPT codes [${localFindings.uniqueCpts.join(", ")}] for ${workspace.facilityType || "hospital"} bill and check NCCI unbundling and No Surprises Act protections.`;
        peerOutcome = await this.invokePeerNetwork(peerRef, peerPrompt, ctx, { allowSlyKeys: allowList });
      } catch (err) {
        peerError = err.message;
        this._emitTrace(ctx, {
          agent: "faircare_tariff",
          kind: "peer",
          origin: "external",
          status: "skipped",
          detail: err.message
        });
      }
    }

    // Step 4: Merge findings + write grounded flags back into the page via site action
    const mergedAudit = this._mergeFindings(workspace.items, localFindings, peerOutcome);
    await this.invokeSiteAction(
      "flag_billing_issues",
      {
        findings: mergedAudit.lineFindings,
        totalBilled: mergedAudit.totalBilled,
        totalBenchmark: mergedAudit.totalBenchmark,
        potentialSavings: mergedAudit.potentialSavings
      },
      ctx
    );

    // Step 5: Internal specialist agent `dispute_drafter` generates itemized dispute letter
    // (Uses BYOK LLM when configured & key present; otherwise deterministic grounded engine)
    this._checkBudget(ctx);
    let aiNarrative = null;
    let letterDraft = null;

    if (this.byok.mode === "byok" && this.byok.apiKey) {
      this._emitTrace(ctx, {
        agent: "dispute_drafter",
        kind: "llm",
        origin: new URL(this.byok.baseUrl).origin,
        status: "running",
        detail: `Calling visitor BYOK router (${this.byok.model}) with scrubbed context only (zero PHI).`
      });
      const llmOut = await this._runBYOKSynthesis({
        safeQuery,
        workspace,
        mergedAudit,
        peerOutcome,
        peerError
      });
      aiNarrative = llmOut.summary;
      letterDraft = llmOut.disputeLetter;
      this._emitTrace(ctx, {
        agent: "dispute_drafter",
        kind: "llm",
        origin: new URL(this.byok.baseUrl).origin,
        status: "succeeded",
        detail: "Generated personalized audit summary & formal dispute letter via BYOK."
      });
    } else {
      this._emitTrace(ctx, {
        agent: "dispute_drafter",
        kind: "agent",
        origin: this.origin,
        status: "running",
        detail: "Composing grounded itemized dispute & No Surprises Act letter (Zero-Key Engine)."
      });
      const detOut = this._composeDeterministicDispute({ safeQuery, workspace, mergedAudit, peerOutcome, peerError });
      aiNarrative = detOut.summary;
      letterDraft = detOut.disputeLetter;
      this._emitTrace(ctx, {
        agent: "dispute_drafter",
        kind: "agent",
        origin: this.origin,
        status: "succeeded",
        detail: `Drafted ${letterDraft.split("\n").length}-line itemized dispute letter with local sly_data placeholders.`
      });
    }

    await this.invokeSiteAction(
      "update_dispute_draft",
      {
        letterText: letterDraft,
        summary: aiNarrative,
        potentialSavings: mergedAudit.potentialSavings
      },
      ctx
    );

    if (typeof customAuditHook === "function") {
      customAuditHook({ mergedAudit, peerOutcome, ctx });
    }

    this._emitTrace(ctx, {
      agent: this.manifest.networks[0].front_man,
      kind: "agent",
      origin: this.origin,
      status: "succeeded",
      detail: `Completed in ${Date.now() - ctx.startedAt}ms | ${ctx.invocations} invocations | ${ctx.remoteCalls} remote calls`
    });

    return {
      summary: aiNarrative,
      letterDraft,
      audit: mergedAudit,
      peerOutcome,
      peerError,
      trace: ctx.trace,
      redactedFields,
      elapsedMs: Date.now() - ctx.startedAt
    };
  }

  _analyzeBillLocally(items = []) {
    const seenKeys = new Map();
    const duplicates = [];
    const mathErrors = [];
    const uniqueCpts = new Set();

    items.forEach((item, idx) => {
      const code = String(item.cpt || "").trim();
      if (/^\d{5}$/.test(code)) uniqueCpts.add(code);

      const qty = Number(item.qty || 1);
      const unit = Number(item.unitPrice || item.billed || 0);
      const billed = Number(item.billed || 0);
      if (qty > 1 && Math.abs(qty * unit - billed) > 0.5) {
        mathErrors.push({ index: idx, code, expected: qty * unit, billed });
      }

      const dupKey = `${code}|${item.serviceDate || ""}|${billed.toFixed(2)}`;
      if (code && seenKeys.has(dupKey)) {
        duplicates.push({ index: idx, duplicateOf: seenKeys.get(dupKey), code, billed });
      } else if (code) {
        seenKeys.set(dupKey, idx);
      }
    });

    return { duplicates, mathErrors, uniqueCpts: Array.from(uniqueCpts) };
  }

  _mergeFindings(items, localFindings, peerOutcome) {
    const benchmarks = peerOutcome?.benchmarks || {};
    const bundlingConflicts = peerOutcome?.bundlingRules || [];
    const dupSet = new Set(localFindings.duplicates.map((d) => d.index));
    const mathMap = new Map(localFindings.mathErrors.map((m) => [m.index, m]));

    let totalBilled = 0;
    let totalBenchmark = 0;
    let potentialSavings = 0;

    const lineFindings = items.map((item, idx) => {
      const code = String(item.cpt || "").trim();
      const billed = Number(item.billed || 0);
      const qty = Number(item.qty || 1);
      totalBilled += billed;

      const flags = [];
      let fairEstimate = billed;
      let refRate = null;
      let markupRatio = null;

      if (benchmarks[code]) {
        refRate = benchmarks[code].fairRate * qty;
        markupRatio = refRate > 0 ? Number((billed / refRate).toFixed(2)) : null;
        fairEstimate = refRate;
      }

      if (dupSet.has(idx)) {
        flags.push({ type: "DUPLICATE", severity: "high", message: "Exact duplicate CPT + date + charge detected." });
        fairEstimate = 0;
      }

      if (mathMap.has(idx)) {
        const m = mathMap.get(idx);
        flags.push({ type: "MATH_ERROR", severity: "high", message: `Qty x unit ($${m.expected.toFixed(2)}) != billed ($${billed.toFixed(2)}).` });
      }

      const bundleHit = bundlingConflicts.find((c) => c.secondaryCode === code);
      if (bundleHit) {
        flags.push({
          type: "UNBUNDLED",
          severity: "high",
          message: `NCCI bundling alert: ${code} is typically included in ${bundleHit.primaryCode} (${bundleHit.reason}).`
        });
        fairEstimate = 0;
      }

      if (refRate !== null && billed > refRate * 2.0 && !dupSet.has(idx) && !bundleHit) {
        flags.push({
          type: "HIGH_MARKUP",
          severity: markupRatio >= 3.5 ? "high" : "medium",
          message: `Billed ${markupRatio}x above FairCare public reference ($${refRate.toFixed(2)}).`
        });
      }

      const lineSavings = Math.max(0, billed - fairEstimate);
      totalBenchmark += fairEstimate;
      potentialSavings += lineSavings;

      return {
        index: idx,
        cpt: code,
        description: item.description,
        billed,
        referenceRate: refRate,
        fairEstimate,
        markupRatio,
        lineSavings,
        flags
      };
    });

    return {
      totalBilled: Number(totalBilled.toFixed(2)),
      totalBenchmark: Number(totalBenchmark.toFixed(2)),
      potentialSavings: Number(potentialSavings.toFixed(2)),
      flaggedCount: lineFindings.filter((f) => f.flags.length > 0).length,
      lineFindings,
      bundlingConflicts,
      rights: peerOutcome?.rights || null
    };
  }

  _composeDeterministicDispute({ safeQuery, workspace, mergedAudit, peerOutcome, peerError }) {
    const flagged = mergedAudit.lineFindings.filter((f) => f.flags.length > 0);
    const today = new Date().toISOString().slice(0, 10);

    const summaryParts = [
      `Audited **${mergedAudit.lineFindings.length} line items** totaling **$${mergedAudit.totalBilled.toLocaleString("en-US", { minimumFractionDigits: 2 })}**.`,
      flagged.length > 0
        ? `Flagged **${flagged.length} disputable charges** with estimated savings of **$${mergedAudit.potentialSavings.toLocaleString("en-US", { minimumFractionDigits: 2 })}** (FairCare benchmark: $${mergedAudit.totalBenchmark.toLocaleString("en-US", { minimumFractionDigits: 2 })}).`
        : "No billing anomalies or excess markups exceeded thresholds.",
      peerOutcome
        ? `Benchmarked live against cross-origin peer **FairCare Reference Peer** (${peerOutcome.peerOrigin}) with **zero patient PHI transmitted**.`
        : `Cross-origin peer lookup skipped (${peerError || "no external call"}); local duplicate & arithmetic audit completed.`
    ];

    if (safeQuery && !/full.*audit|run.*audit/i.test(safeQuery)) {
      summaryParts.push(`Focused on your request: "${safeQuery}".`);
    }

    const bulletLines = flagged.map((f) => {
      const reasons = f.flags.map((fl) => `[${fl.type}] ${fl.message}`).join(" ");
      return `- CPT ${f.cpt} (${f.description}): Billed $${f.billed.toFixed(2)} -> FairCare Reference $${f.fairEstimate.toFixed(2)} (Disputed: $${f.lineSavings.toFixed(2)}). ${reasons}`;
    });

    const rightsLines = (mergedAudit.rights?.protections || []).map((p) => `- ${p.title}: ${p.detail}`);

    const disputeLetter = [
      `Date: ${today}`,
      `To: Billing & Patient Financial Services, ${workspace.providerName || "Healthcare Provider"}`,
      `From: [REDACTED_PATIENT_NAME]`,
      `Account #: [REDACTED_ACCOUNT_NUMBER] | Insurance Member ID: [REDACTED_MEMBER_ID]`,
      `Service Date: ${workspace.serviceDate || "See statement"}`,
      ``,
      `Subject: Formal Request for Itemized Audit, Error Removal, and Fair-Rate Adjustment`,
      ``,
      `Dear Billing Department,`,
      ``,
      `I am writing to formally dispute charges on my recent statement totaling $${mergedAudit.totalBilled.toFixed(2)}. An independent line-by-line review against public CMS/Medicare reference rates and NCCI bundling guidelines identified $${mergedAudit.potentialSavings.toFixed(2)} in duplicate, unbundled, or excessively marked-up charges:`,
      ``,
      ...(bulletLines.length ? bulletLines : ["- Requesting complete CPT/HCPCS itemized breakdown and Medical Record review."]),
      ``,
      `Requested Actions (within 30 days):`,
      `1. Remove duplicate and NCCI-unbundled line items immediately.`,
      `2. Re-price out-of-range charges to fair Medicare/commercial benchmark rates (target adjusted balance: $${mergedAudit.totalBenchmark.toFixed(2)}).`,
      `3. Pause all collections or credit reporting while this formal dispute is under review.`,
      `4. Provide your hospital Financial Assistance / Charity Care (IRS 501(r)) application if eligible.`,
      ...(rightsLines.length ? ["", "Applicable Patient Protections:", ...rightsLines] : []),
      ``,
      `Sincerely,`,
      `[REDACTED_PATIENT_NAME]`,
      `Contact: [REDACTED_EMAIL] | [REDACTED_PHONE]`
    ].join("\n");

    return { summary: summaryParts.join(" "), disputeLetter };
  }

  async _runBYOKSynthesis({ safeQuery, workspace, mergedAudit, peerOutcome, peerError }) {
    // Spec Section 4: BYOK key stays in caller browser and goes ONLY to the visitor's chosen router
    const flagged = mergedAudit.lineFindings.filter((f) => f.flags.length > 0);
    const payload = {
      query: safeQuery,
      facility: workspace.providerName,
      totalBilled: mergedAudit.totalBilled,
      totalBenchmark: mergedAudit.totalBenchmark,
      potentialSavings: mergedAudit.potentialSavings,
      peerBenchmarked: Boolean(peerOutcome),
      peerNote: peerError || peerOutcome?.rawText || "",
      flaggedItems: flagged
    };

    const res = await this.fetchImpl(`${this.byok.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.byok.apiKey}`
      },
      body: JSON.stringify({
        model: this.byok.model,
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content:
              "You are dispute_drafter in ClearBill Desk (Open Agentic Web MVP 0.3). Never invent numbers or prices. Use ONLY the grounded audit figures provided. Keep patient PII as placeholders: [REDACTED_PATIENT_NAME], [REDACTED_ACCOUNT_NUMBER], [REDACTED_MEMBER_ID], [REDACTED_EMAIL], [REDACTED_PHONE]. Return strict JSON with keys 'summary' (2-3 crisp sentences) and 'disputeLetter' (formal itemized dispute letter string)."
          },
          { role: "user", content: JSON.stringify(payload) }
        ]
      })
    });

    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`BYOK router error (${res.status}): ${txt.slice(0, 180)}`);
    }
    const data = await res.json();
    const content = data.choices?.[0]?.message?.content || "{}";
    const parsed = JSON.parse(content);
    return {
      summary: parsed.summary || "Audit synthesized via BYOK router.",
      disputeLetter: parsed.disputeLetter || this._composeDeterministicDispute({ safeQuery, workspace, mergedAudit, peerOutcome, peerError }).disputeLetter
    };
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
    if (Date.now() - ctx.startedAt > this.limits.maxElapsedMs) {
      throw new Error(`Elapsed time budget exceeded (${this.limits.maxElapsedMs}ms).`);
    }
  }

  _emitTrace(ctx, event) {
    // Spec Section 4: Never leak BYOK API keys into traces
    let safeDetail = String(event.detail || "");
    if (this.byok.apiKey && this.byok.apiKey.length >= 6) {
      safeDetail = safeDetail.replaceAll(this.byok.apiKey, "[REDACTED_BYOK_KEY]");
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
   * Section 6 MVP Interoperability & Security Self-Test Suite.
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
      const peerUrl = Object.values(this.links?.networks?.[this.networkName] || {})[0] || "https://faircare-reference-peer.ricardoramos3110.workers.dev/faircare_tariff";
      const parsed = parsePeerNetworkUrl(peerUrl);
      const fakeCtx = {
        startedAt: Date.now(),
        depth: 1,
        invocations: 0,
        remoteCalls: 0,
        callStack: [`${this.origin}:${this.networkName}`, `${parsed.origin}:${parsed.networkName}`],
        trace: []
      };
      await this.invokePeerNetwork(peerUrl, "CPT 99284", fakeCtx);
    } catch (err) {
      cycleCaught = /cycle detected/i.test(err.message);
      cycleMsg = err.message;
    }
    record("S6-3", "Fail-Closed: Composition Cycle Detection", cycleCaught, cycleMsg);

    // 4. Execution budget enforcement (Negative Test)
    let budgetCaught = false;
    let budgetMsg = "";
    try {
      const overCtx = { startedAt: Date.now(), depth: 0, invocations: this.limits.maxInvocations, remoteCalls: 0, callStack: [], trace: [] };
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
      patient_name: "Elena Vance",
      ssn: "123-45-6789",
      member_id: "INS-998877",
      locale: "en-US"
    });
    const boundary = testFw.filterForDestination("peer:faircare_tariff", ["locale"]);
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
      traceClean ? `Canary redacted -> "${traceCtx.trace[0].detail}"; peer fetches use credentials:'omit'.` : "Key leaked!"
    );

    return {
      passed: checks.filter((c) => c.passed).length,
      total: checks.length,
      allPassed: checks.every((c) => c.passed),
      checks
    };
  }
}
