/**
 * FairCare Reference Peer: Independent cross-origin agentic site and public read-only MCP server.
 * Conforms to Open Agentic Web MVP Profile 0.3 (Cognizant AI Lab).
 *
 * Deployed on Cloudflare Workers at:
 *   https://faircare-reference-peer.ricardoramos3110.workers.dev
 *
 * Serves:
 *   - /                                 Standalone human-facing interactive website
 *   - /agent-manifest.json              OAW MVP 0.3 manifest (CORS *)
 *   - /faircare_tariff.network.json     Resolved Neuro SAN HOCON-JSON multi-agent network (CORS *)
 *   - /links.json                       Peer-network link map (CORS *)
 *   - /.well-known/nsdeploy.json        Discovery metadata
 *   - /.well-known/nsdeploy-agent.json  Agent MCP facade metadata
 *   - /.well-known/agent-card.json      A2A Agent Card
 *   - /bridge/action-bridge.html        Cross-origin read-only action bridge
 *   - /tariff-data.json                 Public CPT reference rates & NCCI bundling rules
 *   - POST /mcp                         Public CORS-enabled JSON-RPC 2.0 Read-Only MCP Server
 */

const PEER_ORIGIN = "https://faircare-reference-peer.ricardoramos3110.workers.dev";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept",
  "Cache-Control": "public, max-age=60",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer"
};

const MAX_MCP_BODY_BYTES = 32768;
const MAX_CODES_PER_REQUEST = 100;

/**
 * Public educational benchmark estimates inspired by CMS Medicare Physician Fee Schedule
 * & Hospital Outpatient Prospective Payment System (OPPS) national averages (USD).
 */
const CPT_RATES = {
  "99281": { name: "Emergency Dept Visit, Minor (Level 1)", medicareRate: 115, fairRate: 185, category: "Emergency" },
  "99282": { name: "Emergency Dept Visit, Low-Moderate (Level 2)", medicareRate: 195, fairRate: 310, category: "Emergency" },
  "99283": { name: "Emergency Dept Visit, Moderate (Level 3)", medicareRate: 325, fairRate: 520, category: "Emergency" },
  "99284": { name: "Emergency Dept Visit, Moderate-High (Level 4)", medicareRate: 485, fairRate: 780, category: "Emergency" },
  "99285": { name: "Emergency Dept Visit, High Severity (Level 5)", medicareRate: 760, fairRate: 1220, category: "Emergency" },
  "99203": { name: "New Patient Office/Urgent Visit (30-44 min)", medicareRate: 114, fairRate: 185, category: "Outpatient" },
  "99204": { name: "New Patient Office/Urgent Visit (45-59 min)", medicareRate: 169, fairRate: 265, category: "Outpatient" },
  "99213": { name: "Established Outpatient Visit (20-29 min)", medicareRate: 92, fairRate: 145, category: "Outpatient" },
  "99214": { name: "Established Outpatient Visit (30-39 min)", medicareRate: 131, fairRate: 210, category: "Outpatient" },
  "70450": { name: "CT Head/Brain without Contrast", medicareRate: 295, fairRate: 480, category: "Imaging" },
  "71046": { name: "Chest X-Ray, 2 Views", medicareRate: 78, fairRate: 135, category: "Imaging" },
  "72148": { name: "MRI Lumbar Spine without Contrast", medicareRate: 410, fairRate: 680, category: "Imaging" },
  "73562": { name: "Knee X-Ray, 3 Views", medicareRate: 68, fairRate: 120, category: "Imaging" },
  "73721": { name: "MRI Lower Extremity Joint (Knee) w/o Contrast", medicareRate: 385, fairRate: 620, category: "Imaging" },
  "93000": { name: "Electrocardiogram (ECG/EKG), Complete", medicareRate: 42, fairRate: 85, category: "Cardiology" },
  "80053": { name: "Comprehensive Metabolic Panel (CMP)", medicareRate: 19, fairRate: 55, category: "Laboratory" },
  "85025": { name: "Complete Blood Count (CBC) with Differential", medicareRate: 14, fairRate: 42, category: "Laboratory" },
  "87880": { name: "Rapid Strep Antigen Test", medicareRate: 24, fairRate: 48, category: "Laboratory" },
  "36415": { name: "Routine Venipuncture (Blood Draw)", medicareRate: 3, fairRate: 15, category: "Laboratory" },
  "96372": { name: "Therapeutic Intramuscular/Subcutaneous Injection", medicareRate: 26, fairRate: 55, category: "Infusion" },
  "96374": { name: "Therapeutic IV Push, Single Initial Drug", medicareRate: 64, fairRate: 115, category: "Infusion" },
  "96365": { name: "IV Infusion Therapy, First Hour", medicareRate: 92, fairRate: 165, category: "Infusion" }
};

const NCCI_BUNDLING_RULES = [
  {
    primaryCodes: ["80053", "85025", "99284", "99285"],
    secondaryCode: "36415",
    ruleId: "NCCI-36415-BUNDLE",
    reason: "Routine venipuncture (36415) is routinely bundled into facility ED/lab panel rates and should not carry a separate $100+ unbundled fee."
  },
  {
    primaryCodes: ["99284", "99285"],
    secondaryCode: "96372",
    ruleId: "NCCI-96372-ED",
    reason: "Routine medication administration is often bundled into ED facility fees unless separately documented with modifier 25/59."
  }
];

const PATIENT_PROTECTIONS = [
  {
    id: "NO_SURPRISES_ACT",
    title: "Federal No Surprises Act (45 CFR Part 149)",
    detail: "Prohibits balance billing for out-of-network emergency services and certain non-emergency services at in-network hospitals; uninsured/self-pay patients are entitled to a Good Faith Estimate."
  },
  {
    id: "IRS_501R",
    title: "Non-Profit Hospital Financial Assistance (IRS Section 501(r))",
    detail: "Tax-exempt hospitals must maintain a written Financial Assistance Policy (FAP), limit charges for eligible patients to Amounts Generally Billed (AGB), and pause extraordinary collection actions during review."
  },
  {
    id: "ITEMIZED_CPT_RIGHT",
    title: "Right to Itemized CPT/HCPCS Statement & Medical Records (HIPAA 45 CFR 164.524)",
    detail: "Patients have the right to request a full CPT-coded statement and clinical chart to verify every billed service actually occurred."
  }
];

const MANIFEST = {
  spec_version: "0.3",
  brand: "FairCare Reference Peer",
  networks: [
    {
      name: "faircare_tariff",
      front_man: "faircare_coordinator",
      hocon: "./faircare_tariff.network.json",
      description: "Public read-only medical CPT benchmark, NCCI bundling checker, and patient billing rights reference desk. Callable by any Open Agentic Web site via CORS and JSON-RPC 2.0 MCP.",
      tags: ["agentified-website", "peer-registry", "public-mcp", "social-good"],
      sample_queries: [
        "Benchmark CPT codes 99284, 70450, 71046, 93000, 80053, 36415",
        "Check NCCI bundling rules for 80053, 85025, 36415",
        "What protections apply under the No Surprises Act and IRS 501(r)?"
      ]
    }
  ],
  llm_router: {
    base_url: "https://api.otari.ai/api/v1",
    mock: false,
    byok_router: "https://api.otari.ai/api/v1"
  },
  allowed_peers: [],
  peer_policy: {
    mode: "open",
    deny_origins: [],
    note: "Public read-only peer reference desk; accepts zero patient PHI and serves CORS-enabled artifacts and MCP tools."
  },
  agent_mcp: {
    protocol: "nsdeploy-agent-mcp/v1",
    network: "faircare_tariff",
    front_man: "faircare_coordinator",
    available: true,
    endpoint: `${PEER_ORIGIN}/mcp`,
    tools: ["lookup_cpt_rate", "check_bundling_rules", "get_patient_rights"]
  },
  theme: {
    primary: "#0369a1"
  },
  linking: {
    protocol: "nsdeploy-link/v1",
    exports: [
      {
        network: "faircare_tariff",
        front_man: "faircare_coordinator",
        aliases: ["faircare_tariff", "faircare_coordinator"],
        url: "faircare_tariff"
      }
    ],
    imports: [],
    link_updates: { mode: "browser-local" }
  },
  deployment: {
    mode: "edge-worker",
    self_contained_runtime: true,
    browser_mock: false,
    direct_byok: true,
    direct_mcp_requires_cors: true,
    public_mcp_facade: true
  },
  actions: {
    version: 1,
    bridge: "./bridge/action-bridge.html",
    agentTools: ["lookup_cpt_rate", "check_bundling_rules", "get_patient_rights"]
  }
};

const NETWORK = {
  metadata: {
    description: "FairCare Reference Peer: read-only multi-agent network providing public CMS/Medicare-inspired CPT benchmark ranges, NCCI unbundling checks, and US patient billing rights.",
    sample_queries: MANIFEST.networks[0].sample_queries
  },
  llm_config: {
    model_name: "gpt-4o-mini",
    temperature: 0.1
  },
  max_steps: 8,
  sly_data_policy: {
    deny_by_default: true,
    accepts_phi: false,
    allow_inbound: ["locale", "currency"]
  },
  tools: [
    {
      name: "faircare_coordinator",
      function: {
        description: "Front agent for FairCare Reference Peer. Routes CPT benchmark lookups to tariff_specialist and statutory billing rights inquiries to rights_specialist.",
        parameters: {
          type: "object",
          properties: {
            request: { type: "string", description: "Anonymous CPT codes or billing rights query (no patient PHI)." }
          },
          required: ["request"]
        }
      },
      instructions: "You are faircare_coordinator. Never request or store patient names, DOBs, or member IDs. Delegate CPT lookups and NCCI checks to tariff_specialist and statutory protections to rights_specialist.",
      tools: ["tariff_specialist", "rights_specialist"]
    },
    {
      name: "tariff_specialist",
      function: {
        description: "Looks up public reference rates for 5-digit CPT codes and flags NCCI bundling conflicts via the public read-only FairCare MCP service.",
        parameters: {
          type: "object",
          properties: {
            codes: { type: "array", items: { type: "string" } }
          },
          required: ["codes"]
        }
      },
      instructions: "Use only grounded outputs from the FairCare MCP tools lookup_cpt_rate and check_bundling_rules.",
      tools: [
        {
          url: `${PEER_ORIGIN}/mcp`,
          tools: ["lookup_cpt_rate", "check_bundling_rules"]
        }
      ]
    },
    {
      name: "rights_specialist",
      function: {
        description: "Returns grounded statutory patient protections (No Surprises Act, IRS 501(r) charity care, HIPAA itemized bill rights).",
        parameters: {
          type: "object",
          properties: {
            scenario: { type: "string" }
          }
        }
      },
      instructions: "Return verified patient billing protections from get_patient_rights.",
      tools: [
        {
          url: `${PEER_ORIGIN}/mcp`,
          tools: ["get_patient_rights"]
        }
      ]
    }
  ]
};

const MCP_TOOL_SCHEMAS = [
  {
    name: "lookup_cpt_rate",
    description: "Look up public Medicare & FairCare reference benchmark rates (USD) for an array of 5-digit CPT codes. Accepts zero PHI.",
    inputSchema: {
      type: "object",
      required: ["codes"],
      properties: {
        codes: { type: "array", items: { type: "string" }, description: "Array of 5-digit CPT codes" },
        locale: { type: "string" }
      }
    }
  },
  {
    name: "check_bundling_rules",
    description: "Check a list of CPT codes on the same statement for common NCCI unbundling alerts.",
    inputSchema: {
      type: "object",
      required: ["codes"],
      properties: {
        codes: { type: "array", items: { type: "string" } }
      }
    }
  },
  {
    name: "get_patient_rights",
    description: "Return public US patient billing dispute protections (No Surprises Act, IRS 501(r), HIPAA itemized statement right).",
    inputSchema: {
      type: "object",
      properties: {
        scenario: { type: "string" }
      }
    }
  }
];

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json; charset=utf-8" }
  });
}

function handleMcpRpc(body) {
  if (!body || typeof body !== "object" || Array.isArray(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return jsonResponse(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC 2.0 request object." } },
      400
    );
  }
  const id = body.id ?? null;
  const method = body.method;
  const params = body.params && typeof body.params === "object" && !Array.isArray(body.params) ? body.params : {};

  if (method === "initialize") {
    return jsonResponse({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-03-26",
        serverInfo: { name: "faircare-reference-peer", version: "1.0.0" },
        capabilities: { tools: {} }
      }
    });
  }

  if (method === "tools/list") {
    return jsonResponse({
      jsonrpc: "2.0",
      id,
      result: { tools: MCP_TOOL_SCHEMAS }
    });
  }

  if (method === "tools/call") {
    const toolName = params.name;
    const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments : {};

    if (toolName === "lookup_cpt_rate") {
      if (!Array.isArray(args.codes)) {
        return jsonResponse(
          { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params: 'codes' must be an array of CPT strings." } },
          400
        );
      }
      if (args.codes.length > MAX_CODES_PER_REQUEST) {
        return jsonResponse(
          { jsonrpc: "2.0", id, error: { code: -32602, message: `Too many codes (max ${MAX_CODES_PER_REQUEST}).` } },
          400
        );
      }
      const codes = args.codes.map((c) => String(c).trim().slice(0, 32));
      const benchmarks = Object.create(null);
      const unknownSet = new Set();
      for (const code of codes) {
        if (/^\d{5}$/.test(code) && Object.prototype.hasOwnProperty.call(CPT_RATES, code)) {
          benchmarks[code] = CPT_RATES[code];
        } else {
          unknownSet.add(code);
        }
      }
      const unknown = Array.from(unknownSet);
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `Benchmarked ${Object.keys(benchmarks).length} CPT codes.` }],
          structuredContent: {
            source: "FairCare Public Reference Dataset (CMS-inspired educational benchmarks, USD)",
            benchmarks,
            unknownCodes: unknown
          }
        }
      });
    }

    if (toolName === "check_bundling_rules") {
      if (!Array.isArray(args.codes)) {
        return jsonResponse(
          { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params: 'codes' must be an array of CPT strings." } },
          400
        );
      }
      if (args.codes.length > MAX_CODES_PER_REQUEST) {
        return jsonResponse(
          { jsonrpc: "2.0", id, error: { code: -32602, message: `Too many codes (max ${MAX_CODES_PER_REQUEST}).` } },
          400
        );
      }
      const codes = new Set(
        args.codes.map((c) => String(c).trim()).filter((c) => /^\d{5}$/.test(c))
      );
      const conflicts = [];
      for (const rule of NCCI_BUNDLING_RULES) {
        if (codes.has(rule.secondaryCode)) {
          const hitPrimary = rule.primaryCodes.find((p) => codes.has(p));
          if (hitPrimary) {
            conflicts.push({
              ruleId: rule.ruleId,
              primaryCode: hitPrimary,
              secondaryCode: rule.secondaryCode,
              reason: rule.reason
            });
          }
        }
      }
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `Found ${conflicts.length} NCCI bundling alert(s).` }],
          structuredContent: { conflicts }
        }
      });
    }

    if (toolName === "get_patient_rights") {
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `Returned ${PATIENT_PROTECTIONS.length} patient protections.` }],
          structuredContent: {
            protections: PATIENT_PROTECTIONS,
            disclaimer: "Educational reference information only; not legal or medical advice."
          }
        }
      });
    }

    return jsonResponse({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unknown MCP tool '${toolName}'.` }
    });
  }

  return jsonResponse({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Unsupported MCP method '${method}'.` }
  });
}

function renderHomePage() {
  const rows = Object.entries(CPT_RATES)
    .map(
      ([code, info]) =>
        `<tr><td class="mono">${code}</td><td>${info.name}</td><td>${info.category}</td><td class="num">$${info.medicareRate}</td><td class="num">$${info.fairRate}</td></tr>`
    )
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>FairCare Reference Peer | Public CPT rates and patient rights</title>
  <style>
    @import url("https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans:wght@400;500;600&family=Newsreader:opsz,wght@6..72,500;6..72,600&display=swap");
    body { font-family: "IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; background: #f7f6f2; color: #16181d; line-height: 1.5; font-size: 14px; }
    .wrap { max-width: 960px; margin: 0 auto; padding: 32px 20px 56px; }
    .kicker { font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: #145374; }
    h1 { font-family: "Newsreader", Georgia, serif; margin: 6px 0 8px; font-size: 28px; font-weight: 500; letter-spacing: -0.02em; }
    .muted { color: #555a66; margin: 0 0 18px; }
    .links { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 22px; font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 12px; }
    .links a { color: #145374; text-decoration: none; background: #ffffff; border: 1px solid #d5d2c8; padding: 5px 10px; border-radius: 5px; }
    .links a:hover { background: #eef5f9; }
    .card { background: #ffffff; border: 1px solid #e3e0d8; border-radius: 8px; padding: 18px 20px; margin-bottom: 16px; }
    h2 { margin: 0 0 6px; font-size: 15px; font-weight: 600; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { padding: 8px 10px; border-bottom: 1px solid #e3e0d8; text-align: left; }
    th { background: #faf9f6; font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: #656a75; }
    .mono { font-family: "IBM Plex Mono", ui-monospace, monospace; font-weight: 600; }
    .num { text-align: right; font-family: "IBM Plex Mono", ui-monospace, monospace; }
    button { background: #145374; color: #ffffff; border: none; padding: 8px 14px; border-radius: 6px; font-family: inherit; font-size: 13px; font-weight: 600; cursor: pointer; }
    button:hover { background: #0f3f59; }
    pre { background: #16181d; color: #e7e5df; padding: 14px; border-radius: 6px; overflow-x: auto; font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 12px; margin-bottom: 0; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="kicker">Open Agentic Web MVP 0.3 | Cross-origin peer and public MCP</div>
    <h1>FairCare Reference Peer</h1>
    <p class="muted">Public, read-only medical CPT benchmark and patient billing rights node. Caller sites such as <a href="https://clearbill-desk.ricardoramos3110.workers.dev/">ClearBill Desk</a> fetch this manifest over CORS without sending patient identifiers.</p>

    <div class="links">
      <a href="/agent-manifest.json">agent-manifest.json</a>
      <a href="/faircare_tariff.network.json">faircare_tariff.network.json</a>
      <a href="/links.json">links.json</a>
      <a href="/.well-known/agent-card.json">.well-known/agent-card.json</a>
      <a href="/tariff-data.json">tariff-data.json</a>
    </div>

    <div class="card">
      <h2>Live public MCP test (POST /mcp)</h2>
      <p class="muted">Call JSON-RPC 2.0 <code>tools/call</code> (<code>lookup_cpt_rate</code>) directly from this browser.</p>
      <button id="testBtn">Run MCP lookup (99284, 70450, 93000, 36415)</button>
      <pre id="out">Select the button above to call POST /mcp.</pre>
    </div>

    <div class="card">
      <h2>Public CPT reference table (USD)</h2>
      <table>
        <thead><tr><th>CPT</th><th>Service</th><th>Category</th><th class="num">Medicare est.</th><th class="num">FairCare ref</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </div>
  <script>
    document.getElementById("testBtn").addEventListener("click", async () => {
      const out = document.getElementById("out");
      out.textContent = "Calling POST /mcp...";
      const res = await fetch("/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "demo-1",
          method: "tools/call",
          params: { name: "lookup_cpt_rate", arguments: { codes: ["99284", "70450", "93000", "36415"] } }
        })
      });
      out.textContent = JSON.stringify(await res.json(), null, 2);
    });
  </script>
</body>
</html>`;
}

function renderBridgeHtml() {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="robots" content="noindex"><title>FairCare Peer Action Bridge</title></head>
<body>
<script type="module">
  window.addEventListener("message", async (event) => {
    const msg = event.data;
    if (!msg || msg.protocol !== "oaw-action-bridge/v1") return;
    const validOrigin = typeof event.origin === "string" && (/^https:\\/\\//i.test(event.origin) || /^http:\\/\\/(localhost|127\\.0\\.0\\.1)(:\\d+)?$/i.test(event.origin));
    if (!event.ports?.[0] && !validOrigin) return;
    const reply = (p) => event.ports?.[0] ? event.ports[0].postMessage(p) : event.source?.postMessage(p, event.origin);
    if (msg.type === "list_actions") {
      reply({ ok: true, network: "faircare_tariff", actions: ["lookup_cpt_rate", "check_bundling_rules", "get_patient_rights"] });
    } else if (msg.type === "invoke") {
      const res = await fetch("/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: "bridge", method: "tools/call", params: { name: msg.action, arguments: msg.args || {} } })
      });
      reply({ ok: true, result: await res.json() });
    }
  });
</script>
</body>
</html>`;
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (path === "/mcp") {
      if (request.method !== "POST") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Use POST for JSON-RPC 2.0 MCP calls." } }),
          {
            status: 405,
            headers: { ...CORS_HEADERS, Allow: "POST, OPTIONS", "Content-Type": "application/json; charset=utf-8" }
          }
        );
      }
      try {
        const rawText = await request.text();
        if (new TextEncoder().encode(rawText).byteLength > MAX_MCP_BODY_BYTES) {
          return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request body too large." } }, 413);
        }
        const body = JSON.parse(rawText);
        return handleMcpRpc(body);
      } catch {
        return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }, 400);
      }
    }

    if (path === "/agent-manifest.json") return jsonResponse(MANIFEST);
    if (path === "/faircare_tariff.network.json") return jsonResponse(NETWORK);
    if (path === "/links.json") return jsonResponse({ version: 1, networks: { faircare_tariff: {} } });
    if (path === "/tariff-data.json") {
      return jsonResponse({
        rates: CPT_RATES,
        bundlingRules: NCCI_BUNDLING_RULES,
        protections: PATIENT_PROTECTIONS
      });
    }
    if (path === "/.well-known/nsdeploy.json") return jsonResponse(MANIFEST.linking);
    if (path === "/.well-known/nsdeploy-agent.json") return jsonResponse(MANIFEST.agent_mcp);
    if (path === "/.well-known/agent-card.json") {
      return jsonResponse({
        name: "FairCare Reference Peer",
        description: MANIFEST.networks[0].description,
        url: PEER_ORIGIN,
        version: "1.0.0",
        protocolVersion: "0.3.0",
        skills: MCP_TOOL_SCHEMAS.map((t) => ({ id: t.name, name: t.name, description: t.description }))
      });
    }
    if (path === "/bridge/action-bridge.html") {
      return new Response(renderBridgeHtml(), {
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors *;"
        }
      });
    }
    if (path === "/" || path === "/index.html") {
      return new Response(renderHomePage(), {
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "text/html; charset=utf-8",
          "X-Frame-Options": "DENY",
          "Content-Security-Policy":
            "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none';"
        }
      });
    }

    return jsonResponse({ error: "Not found", available: ["/agent-manifest.json", "/faircare_tariff.network.json", "/mcp"] }, 404);
  }
};
