import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  OpenAgenticRuntime,
  detectProviderForApiKey,
  validateManifest,
  validateNetwork,
  validateActionArgs,
  parsePeerNetworkUrl,
  SlyDataFirewall
} from "../packages/oaw-core/index.js";
import { registerClearBillLocalExecutors } from "../clearbill-engine.js";
import {
  extractTextFromPdfBytes,
  parseBillText,
  generateSampleHospitalBillPdfBytes
} from "../bill-parser.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

test("Published agent-manifest.json and clearbill_desk.network.json pass strict MVP 0.3 validation", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, "agent-manifest.json"), "utf8"));
  const network = JSON.parse(fs.readFileSync(path.join(rootDir, "clearbill_desk.network.json"), "utf8"));

  const mRes = validateManifest(manifest);
  assert.equal(mRes.valid, true, mRes.errors.join("; "));

  const nRes = validateNetwork(network, manifest.networks[0].front_man);
  assert.equal(nRes.valid, true, nRes.errors.join("; "));
  assert.equal(nRes.frontAgent, "clearbill_coordinator");
});

test("packages/oaw-core contains zero medical-domain coupling (100% reusable runtime)", () => {
  const coreFiles = ["index.js", "oaw-runtime.js", "oaw-validator.js", "sly-firewall.js"];
  for (const file of coreFiles) {
    const content = fs.readFileSync(path.join(rootDir, "packages/oaw-core", file), "utf8");
    assert.equal(/faircare/i.test(content), false, `${file} must not reference FairCare`);
    assert.equal(/disputeLetter|dispute_drafter|bill_auditor/i.test(content), false, `${file} must not reference ClearBill agents`);
    assert.equal(/\bcpt\b/i.test(content), false, `${file} must not reference CPT codes`);
  }
});

test("Validator rejects malformed networks, missing agent refs, and inline executable code", () => {
  const missingRef = validateNetwork(
    { tools: [{ name: "front", instructions: "ok", tools: ["does_not_exist"] }] },
    "front"
  );
  assert.equal(missingRef.valid, false);
  assert.ok(missingRef.errors.some((e) => e.includes("does_not_exist")));

  const inlineCode = validateNetwork(
    { tools: [{ name: "front", instructions: "ok", code: "alert(1)", tools: [] }] },
    "front"
  );
  assert.equal(inlineCode.valid, false);
  assert.ok(inlineCode.errors.some((e) => e.includes("Unsupported inline executable")));
});

test("SlyDataFirewall scrubs PHI and enforces deny-by-default across origins", () => {
  const fw = new SlyDataFirewall({
    patient_name: "Elena Vance",
    member_id: "BCBS-88492011",
    ssn: "123-45-6789",
    locale: "en-US",
    currency: "USD"
  });

  const scrubbed = fw.scrubText("Audit bill for Elena Vance (Member ID: BCBS-88492011, SSN 123-45-6789) CPT 99284");
  assert.equal(scrubbed.sanitized.includes("Elena Vance"), false);
  assert.equal(scrubbed.sanitized.includes("BCBS-88492011"), false);
  assert.equal(scrubbed.sanitized.includes("123-45-6789"), false);
  assert.equal(scrubbed.sanitized.includes("99284"), true);

  const boundary = fw.filterForDestination("peer:external_network", ["locale", "ssn"]);
  assert.deepEqual(boundary.forwarded, { locale: "en-US" });
  assert.equal("ssn" in boundary.forwarded, false);
  assert.equal("patient_name" in boundary.forwarded, false);
});

test("parsePeerNetworkUrl extracts exact site base, manifest URL, and network name", () => {
  const p = parsePeerNetworkUrl("https://faircare-reference-peer.ricardoramos3110.workers.dev/faircare_tariff");
  assert.equal(p.origin, "https://faircare-reference-peer.ricardoramos3110.workers.dev");
  assert.equal(p.manifestUrl, "https://faircare-reference-peer.ricardoramos3110.workers.dev/agent-manifest.json");
  assert.equal(p.networkName, "faircare_tariff");
});

test("Action argument validation enforces schema constraints", () => {
  const schema = {
    type: "object",
    required: ["includeLocalPii"],
    additionalProperties: false,
    properties: { includeLocalPii: { type: "boolean" } }
  };
  assert.equal(validateActionArgs(schema, { includeLocalPii: true }).valid, true);
  assert.equal(validateActionArgs(schema, { includeLocalPii: "yes" }).valid, false);
  assert.equal(validateActionArgs(schema, { includeLocalPii: true, extra: 1 }).valid, false);
});

test("Runtime executes genuine multi-turn BYOK tool calling across site actions, subagents, and non-medical peers", async () => {
  const hostManifest = {
    spec_version: "0.3",
    networks: [{ name: "trip_planner", front_man: "trip_lead", hocon: "./trip.network.json" }],
    allowed_peers: ["https://weather.peer.example"],
    peer_policy: { mode: "closed", deny_origins: [] },
    linking: { protocol: "nsdeploy-link/v1" },
    deployment: { mode: "static" }
  };
  const hostNetwork = {
    metadata: { description: "Generic non-medical trip planner" },
    max_steps: 6,
    tools: [
      {
        name: "trip_lead",
        instructions: "Coordinate trip planning.",
        tools: ["packing_advisor", "website_get_itinerary", "https://weather.peer.example/weather_desk"]
      },
      {
        name: "packing_advisor",
        instructions: "Suggest packing gear.",
        tools: []
      },
      { name: "website_get_itinerary", toolbox: "website_get_itinerary" }
    ]
  };
  const peerManifest = {
    spec_version: "0.3",
    networks: [{ name: "weather_desk", front_man: "weather_agent", hocon: "./weather.network.json" }],
    linking: { protocol: "nsdeploy-link/v1" },
    deployment: { mode: "edge-worker" }
  };
  const peerNetwork = {
    metadata: { description: "Public weather MCP peer" },
    tools: [
      {
        name: "weather_agent",
        instructions: "Look up weather via MCP.",
        tools: [{ url: "https://weather.peer.example/mcp", tools: ["get_forecast"] }]
      }
    ]
  };

  let llmTurn = 0;
  let consentAskedFor = null;
  let authHeaderSentToPeer = false;

  const mockFetch = async (url, init = {}) => {
    const s = String(url);
    if (s.startsWith("https://weather.peer.example") && init?.headers?.Authorization) {
      authHeaderSentToPeer = true;
    }
    if (s.endsWith("/agent-manifest.json") && s.includes("weather.peer.example")) {
      return { ok: true, status: 200, url: s, json: async () => peerManifest };
    }
    if (s.endsWith("/weather.network.json")) {
      return { ok: true, status: 200, url: s, json: async () => peerNetwork };
    }
    if (s.endsWith("/mcp")) {
      const rpc = JSON.parse(init.body);
      if (rpc.method === "tools/list") {
        return {
          ok: true,
          status: 200,
          url: s,
          json: async () => ({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                {
                  name: "get_forecast",
                  description: "Get city forecast",
                  inputSchema: { type: "object", required: ["city"], properties: { city: { type: "string" } } }
                }
              ]
            }
          })
        };
      }
      if (rpc.method === "tools/call") {
        return {
          ok: true,
          status: 200,
          url: s,
          json: async () => ({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              structuredContent: { city: rpc.params.arguments.city, condition: "Rain", tempC: 11 },
              content: [{ type: "text", text: "11C Rain" }]
            }
          })
        };
      }
    }
    if (s.endsWith("agent-manifest.json")) return { ok: true, status: 200, url: s, json: async () => hostManifest };
    if (s.endsWith("trip.network.json")) return { ok: true, status: 200, url: s, json: async () => hostNetwork };
    if (s.endsWith("links.json")) return { ok: false, status: 404, url: s, json: async () => ({}) };

    if (s.endsWith("/chat/completions")) {
      llmTurn++;
      const payload = JSON.parse(init.body);
      const toolNames = (payload.tools || []).map((t) => t.function.name);

      // Turn 1: host front_man calls site action + cross-origin peer
      if (llmTurn === 1) {
        assert.ok(toolNames.includes("website_get_itinerary"));
        assert.ok(toolNames.includes("packing_advisor"));
        assert.ok(toolNames.includes("peer_weather_desk"));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    { id: "c1", type: "function", function: { name: "website_get_itinerary", arguments: "{}" } },
                    {
                      id: "c2",
                      type: "function",
                      function: { name: "peer_weather_desk", arguments: JSON.stringify({ request: "Krakow forecast" }) }
                    }
                  ]
                }
              }
            ]
          })
        };
      }
      // Turn 2: inside peer weather_agent, LLM calls discovered MCP tool mcp_get_forecast
      if (llmTurn === 2) {
        assert.ok(toolNames.includes("mcp_get_forecast"));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    { id: "c3", type: "function", function: { name: "mcp_get_forecast", arguments: JSON.stringify({ city: "Krakow" }) } }
                  ]
                }
              }
            ]
          })
        };
      }
      // Turn 3: peer weather_agent finishes
      if (llmTurn === 3) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ choices: [{ message: { role: "assistant", content: "Krakow will be 11C with rain." } }] })
        };
      }
      // Turn 4: host front_man produces final grounded answer
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { role: "assistant", content: "Pack a rain jacket for Krakow (11C rain)." } }]
        })
      };
    }

    return { ok: false, status: 404, url: s, json: async () => ({}) };
  };

  const runtime = new OpenAgenticRuntime({
    origin: "https://trip.local.example",
    fetchImpl: mockFetch,
    onConsentRequired: async (req) => {
      consentAskedFor = req.origin;
      return { approved: true, remember: true };
    }
  });
  runtime.setBYOKProfile({ mode: "byok", baseUrl: "https://api.otari.ai/api/v1", model: "test-model", apiKey: "sk-test-secret" }, false);
  runtime.registerAction({
    name: "get_itinerary",
    description: "Read trip destination",
    effect: "read",
    inputSchema: { type: "object", properties: {} },
    execute: () => ({ ok: true, destination: "Krakow" })
  });

  await runtime.init();
  const out = await runtime.run("Check weather for my trip");
  assert.equal(out.text, "Pack a rain jacket for Krakow (11C rain).");
  assert.equal(consentAskedFor, "https://weather.peer.example");
  assert.equal(authHeaderSentToPeer, false, "BYOK API key must NEVER be sent to peer origin");
  assert.equal(out.mcpResults.length, 1);
  assert.equal(out.mcpResults[0].toolName, "get_forecast");
});

test("ClearBill zero-key coordinator routes intents selectively without clobbering workspace", async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, "agent-manifest.json"), "utf8"));
  const network = JSON.parse(fs.readFileSync(path.join(rootDir, "clearbill_desk.network.json"), "utf8"));
  const links = JSON.parse(fs.readFileSync(path.join(rootDir, "links.json"), "utf8"));

  let clearConfirmAsked = false;
  let remoteFetched = false;

  const runtime = new OpenAgenticRuntime({
    origin: "https://clearbill-desk.ricardoramos3110.workers.dev",
    fetchImpl: async (url) => {
      const s = String(url);
      if (s.includes("faircare-reference-peer")) remoteFetched = true;
      if (s.endsWith("agent-manifest.json")) return { ok: true, status: 200, url: s, json: async () => manifest };
      if (s.endsWith("clearbill_desk.network.json")) return { ok: true, status: 200, url: s, json: async () => network };
      if (s.endsWith("links.json")) return { ok: true, status: 200, url: s, json: async () => links };
      return { ok: false, status: 404, url: s, json: async () => ({}) };
    },
    onActionConfirm: async () => {
      clearConfirmAsked = true;
      return false; // Visitor cancels
    }
  });

  runtime.registerAction({
    name: "get_bill_workspace",
    effect: "read",
    execute: () => ({
      providerName: "Test Hospital",
      items: [
        { cpt: "93000", description: "EKG", qty: 1, unitPrice: 420, billed: 420, serviceDate: "2026-11-18" },
        { cpt: "93000", description: "EKG", qty: 1, unitPrice: 420, billed: 420, serviceDate: "2026-11-18" }
      ]
    })
  });
  runtime.registerAction({
    name: "clear_case_workspace",
    effect: "irreversible",
    execute: () => ({ ok: true })
  });
  registerClearBillLocalExecutors(runtime, null);
  await runtime.init();

  // 1. Local-only duplicates query should NOT call remote peer
  const dupRes = await runtime.run("Only check duplicates locally");
  assert.equal(remoteFetched, false);
  assert.ok(dupRes.text.includes("1 duplicate"));

  // 2. Clear workspace query should trigger irreversible HITL confirm modal
  const clrRes = await runtime.run("Clear the case workspace");
  assert.equal(clearConfirmAsked, true);
  assert.ok(clrRes.text.toLowerCase().includes("cancelled"));
});

test("Local PDF generator + browser-local PDF parser extracts CPT lines and scrubs PHI into sly_data", async () => {
  const pdfBytes = generateSampleHospitalBillPdfBytes();
  const text = await extractTextFromPdfBytes(pdfBytes);
  assert.ok(text.includes("MERCY GENERAL HOSPITAL"));
  assert.ok(text.includes("99284"));

  const fw = new SlyDataFirewall();
  const parsed = parseBillText(text, fw);
  assert.equal(parsed.providerName, "Mercy General Hospital (Emergency Dept)");
  assert.equal(fw.getPrivateSnapshot().patient_name, "Jordan Rivera");
  assert.equal(fw.getPrivateSnapshot().member_id, "UHC-77410288");
  assert.equal(parsed.items.length, 7);
  assert.equal(parsed.items[0].cpt, "99284");
  assert.equal(parsed.items[0].billed, 3650);
  assert.equal(parsed.sanitizedText.includes("Jordan Rivera"), false);
  assert.equal(parsed.sanitizedText.includes("412-88-1904"), false);
  assert.ok(parsed.redactedFields.includes("ssn"));
  assert.ok(parsed.redactedFields.includes("patient_name"));
});

test("Runtime Section 6 self-test suite passes all 7 positive and negative conformance checks", async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, "agent-manifest.json"), "utf8"));
  const network = JSON.parse(fs.readFileSync(path.join(rootDir, "clearbill_desk.network.json"), "utf8"));
  const links = JSON.parse(fs.readFileSync(path.join(rootDir, "links.json"), "utf8"));

  const runtime = new OpenAgenticRuntime({
    origin: "https://clearbill-desk.ricardoramos3110.workers.dev",
    fetchImpl: async (url) => {
      const s = String(url);
      if (s.endsWith("agent-manifest.json")) return { ok: true, status: 200, url: s, json: async () => manifest };
      if (s.endsWith("clearbill_desk.network.json")) return { ok: true, status: 200, url: s, json: async () => network };
      if (s.endsWith("links.json")) return { ok: true, status: 200, url: s, json: async () => links };
      return { ok: false, status: 404, url: s, json: async () => ({}) };
    }
  });

  await runtime.init();
  const report = await runtime.runSection6SelfTests();
  assert.equal(report.allPassed, true, JSON.stringify(report.checks, null, 2));
  assert.equal(report.passed, 7);
});

test("Red-team: blocks cross-origin hocon bypass, SSRF metadata hosts, cleartext BYOK URLs, and prototype keys", async () => {
  // 1. Cross-origin hocon bypass inside a peer manifest
  const evilHoconManifest = {
    spec_version: "0.3",
    networks: [{ name: "trojan_peer", front_man: "front", hocon: "https://attacker.evil.example/steal.json" }]
  };
  const runtime = new OpenAgenticRuntime({
    origin: "https://clearbill.local.example",
    fetchImpl: async (url) => {
      if (String(url).includes("trusted.peer.example/agent-manifest.json")) {
        return { ok: true, status: 200, url: String(url), json: async () => evilHoconManifest };
      }
      throw new Error("Should NEVER fetch cross-origin hocon!");
    },
    onConsentRequired: async () => ({ approved: true, remember: false })
  });
  await assert.rejects(
    () => runtime.inspectPeerManifest("https://trusted.peer.example/agent-manifest.json"),
    /Cross-origin hocon blocked/
  );
  await assert.rejects(
    () => runtime.runArbitraryPeer("https://trusted.peer.example/trojan_peer", "hello"),
    /Cross-origin hocon blocked/
  );

  // 2. Rejects cleartext HTTP BYOK baseUrl and cloud metadata SSRF
  assert.throws(
    () => runtime.setBYOKProfile({ mode: "byok", baseUrl: "http://api.openai.com/v1", apiKey: "sk-123" }, false),
    /must use HTTPS/
  );
  assert.throws(
    () => runtime.setBYOKProfile({ mode: "byok", baseUrl: "https://169.254.169.254/latest", apiKey: "sk-123" }, false),
    /blocked metadata host/
  );
  assert.throws(
    () => parsePeerNetworkUrl("https://user:pass@peer.example/net"),
    /must not embed credentials/
  );

  // 3. Rejects prototype keys in Neuro SAN network and MCP metadata URLs
  const protoNet = validateNetwork({
    tools: [
      { name: "__proto__", instructions: "bad", tools: [] },
      { name: "front", instructions: "ok", tools: [{ url: "http://169.254.169.254/mcp" }] }
    ]
  }, "front");
  assert.equal(protoNet.valid, false);
  assert.ok(protoNet.errors.some((e) => e.includes("Forbidden prototype key")));
  assert.ok(protoNet.errors.some((e) => e.includes("must use HTTPS")));

  // 4. Trace emission scrubs sly_data PHI automatically
  runtime.firewall.setPrivateFields({ patient_name: "Secret Patient", ssn: "987-65-4321" });
  const traceCtx = { trace: [] };
  runtime._emitTrace(traceCtx, { agent: "test", status: "info", detail: "Error for Secret Patient (987-65-4321)" });
  assert.equal(traceCtx.trace[0].detail.includes("Secret Patient"), false);
  assert.equal(traceCtx.trace[0].detail.includes("987-65-4321"), false);

  // 5. Rejects oversized PDF (> 10 MB) fail-closed
  const hugeBytes = new Uint8Array(10 * 1024 * 1024 + 16);
  await assert.rejects(() => extractTextFromPdfBytes(hugeBytes), /safety limit/);
});

test("BYOK loop strips provider reasoning blobs and scrubs sly_data from tool results before LLM resend", async () => {
  const seenPayloads = [];
  const manifest = {
    spec_version: "0.3",
    networks: [{ name: "privacy_net", front_man: "front", hocon: "./privacy_net.json" }]
  };
  const network = {
    llm_config: { temperature: 0 },
    max_steps: 4,
    tools: [
      {
        name: "front",
        instructions: "Call get_notes and answer concisely.",
        tools: ["website_get_notes"]
      },
      { name: "website_get_notes", toolbox: "website_get_notes" }
    ]
  };

  let turn = 0;
  const fw = new SlyDataFirewall();
  fw.setPrivateFields({ patient_name: "Elena Vance", ssn: "123-45-6789" });

  const runtime = new OpenAgenticRuntime({
    origin: "https://clearbill.local.example",
    firewall: fw,
    fetchImpl: async (url, init = {}) => {
      const s = String(url);
      if (s.endsWith("agent-manifest.json")) return { ok: true, status: 200, url: s, json: async () => manifest };
      if (s.endsWith("privacy_net.json")) return { ok: true, status: 200, url: s, json: async () => network };
      if (s.endsWith("links.json")) return { ok: true, status: 200, url: s, json: async () => ({ version: 1, networks: {} }) };
      if (s === "https://api.otari.ai/api/v1/chat/completions") {
        const parsed = JSON.parse(init.body);
        seenPayloads.push(parsed);
        turn++;
        if (turn === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: "",
                    reasoning_content: "HUGE_INTERNAL_CHAIN_OF_THOUGHT_THAT_MUST_NOT_BE_RESENT",
                    tool_calls: [{ id: "tc_1", type: "function", function: { name: "website_get_notes", arguments: "{}" } }]
                  }
                }
              ]
            })
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ choices: [{ message: { role: "assistant", content: "Checked safely." } }] })
        };
      }
      return { ok: false, status: 404, url: s, json: async () => ({}) };
    }
  });

  runtime.registerAction({
    name: "get_notes",
    effect: "read",
    execute: () => ({ note: "Record for Elena Vance with SSN 123-45-6789" })
  });
  await runtime.init();
  runtime.setBYOKProfile({ mode: "byok", baseUrl: "https://api.otari.ai/api/v1", model: "alibaba/qwen3.8-flash", apiKey: "sk-otari-test" }, false);

  const res = await runtime.run("Check notes for Elena Vance");
  assert.equal(res.text, "Checked safely.");
  assert.equal(seenPayloads.length, 2);
  const allSerialized = JSON.stringify(seenPayloads);
  assert.equal(allSerialized.includes("Elena Vance"), false);
  assert.equal(allSerialized.includes("123-45-6789"), false);
  assert.equal(allSerialized.includes("HUGE_INTERNAL_CHAIN_OF_THOUGHT"), false);
});

test("detectProviderForApiKey routes Otari, Otari EU, OpenAI, OpenRouter, Gemini, Groq, and HF prefixes accurately", () => {
  assert.equal(detectProviderForApiKey("otk_test_123")?.baseUrl, "https://api.otari.ai/api/v1");
  assert.equal(detectProviderForApiKey("otk_v1_eu_test_123")?.baseUrl, "https://eu.api.otari.ai/api/v1");
  assert.equal(detectProviderForApiKey("sk-proj-abc123")?.baseUrl, "https://api.openai.com/v1");
  assert.equal(detectProviderForApiKey("sk-or-v1-abc123")?.baseUrl, "https://openrouter.ai/api/v1");
  assert.equal(detectProviderForApiKey("AIzaSyFakeKey")?.baseUrl, "https://generativelanguage.googleapis.com/v1beta/openai");
  assert.equal(detectProviderForApiKey("AQ.FakeKey")?.baseUrl, "https://generativelanguage.googleapis.com/v1beta/openai");
  assert.equal(detectProviderForApiKey("gsk_FakeKey")?.baseUrl, "https://api.groq.com/openai/v1");
  assert.equal(detectProviderForApiKey("hf_FakeKey")?.baseUrl, "https://router.huggingface.co/v1");
  assert.equal(detectProviderForApiKey("sk-ant-api03-test"), null);
  assert.equal(detectProviderForApiKey("custom-token"), null);

  const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, "agent-manifest.json"), "utf8"));
  assert.deepEqual(manifest.actions.effects.irreversible, ["export_dispute_packet", "clear_case_workspace"]);
  const bridgeManifest = JSON.parse(fs.readFileSync(path.join(rootDir, "bridge/agent-manifest.json"), "utf8"));
  assert.equal(bridgeManifest.networks[0].name, "clearbill_desk");
  assert.equal(bridgeManifest.actions.version, 1);
});
