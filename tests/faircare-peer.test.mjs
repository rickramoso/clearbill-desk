import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import faircareWorker from "../peer-worker/worker.js";
import {
  OpenAgenticRuntime,
  validateManifest,
  validateNetwork,
  SlyDataFirewall
} from "../packages/oaw-core/index.js";
import { registerClearBillLocalExecutors } from "../clearbill-engine.js";
import { SAMPLE_BILLS } from "../sample-bills.js";
import {
  extractTextFromPdfBytes,
  inspectPdfBytes,
  parseBillText,
  generateSampleHospitalBillPdfBytes
} from "../bill-parser.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const PEER_BASE = "https://faircare-reference-peer.ricardoramos3110.workers.dev";

async function reqPeer(pathname, { method = "GET", body = undefined, headers = {} } = {}) {
  const init = { method, headers };
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  return faircareWorker.fetch(new Request(`${PEER_BASE}${pathname}`, init));
}

test("FairCare Peer discovery artifacts pass OAW MVP 0.3 validation with CORS & security headers", async () => {
  const paths = [
    "/agent-manifest.json",
    "/faircare_tariff.network.json",
    "/links.json",
    "/.well-known/nsdeploy.json",
    "/.well-known/nsdeploy-agent.json",
    "/.well-known/agent-card.json",
    "/tariff-data.json",
    "/bridge/action-bridge.html",
    "/bridge/action-bridge.js",
    "/bridge/agent-manifest.json",
    "/"
  ];

  for (const p of paths) {
    const res = await reqPeer(p);
    assert.equal(res.status, 200, `Expected 200 for ${p}, got ${res.status}`);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
    assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(res.headers.get("Referrer-Policy"), "no-referrer");
  }

  const manifest = await (await reqPeer("/agent-manifest.json")).json();
  const network = await (await reqPeer("/faircare_tariff.network.json")).json();
  const mCheck = validateManifest(manifest);
  const nCheck = validateNetwork(network, manifest.networks[0].front_man);
  assert.equal(mCheck.valid, true, mCheck.errors.join("; "));
  assert.equal(nCheck.valid, true, nCheck.errors.join("; "));
  assert.equal(nCheck.frontAgent, "faircare_coordinator");

  const homeHtml = await (await reqPeer("/")).text();
  assert.ok(homeHtml.includes('data-agent-check="input"'));
  assert.ok(homeHtml.includes('data-agent-check="send"'));
  assert.ok(homeHtml.includes('data-agent-check="key"'));
  assert.ok(homeHtml.includes('data-agent-check="key-save"'));

  const optRes = await reqPeer("/mcp", { method: "OPTIONS" });
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get("Access-Control-Allow-Origin"), "*");
});

test("FairCare Peer MCP JSON-RPC 2.0 protocol: initialize, tools/list, and all 3 tools", async () => {
  const initRes = await reqPeer("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }
  });
  assert.equal(initRes.status, 200);
  const initJson = await initRes.json();
  assert.equal(initJson.id, 1);
  assert.equal(initJson.result.serverInfo.name, "faircare-reference-peer");

  const listRes = await reqPeer("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }
  });
  const listJson = await listRes.json();
  const names = listJson.result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["check_bundling_rules", "get_patient_rights", "lookup_cpt_rate"]);

  const rateRes = await reqPeer("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "lookup_cpt_rate", arguments: { codes: ["99284", "36415", "A0427", "j2405", "00000", "00000", "__proto__"], region: "national" } }
    }
  });
  const rateJson = await rateRes.json();
  assert.equal(rateJson.result.structuredContent.benchmarks["99284"].fairRate, 780);
  assert.equal(rateJson.result.structuredContent.benchmarks["36415"].fairRate, 15);
  assert.equal(rateJson.result.structuredContent.benchmarks["A0427"].fairRate, 850);
  assert.equal(rateJson.result.structuredContent.benchmarks["J2405"].fairRate, 14);
  assert.ok(rateJson.result.structuredContent.catalogSize >= 100);
  assert.deepEqual(rateJson.result.structuredContent.unknownCodes, ["00000", "__proto__"]);

  // Verify regional GPCI-style pricing adjustments
  const neRes = await reqPeer("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: {
      jsonrpc: "2.0",
      id: "3b",
      method: "tools/call",
      params: { name: "lookup_cpt_rate", arguments: { codes: ["99284", "A0427"], region: "northeast" } }
    }
  });
  const neJson = await neRes.json();
  assert.equal(neJson.result.structuredContent.region, "northeast");
  assert.equal(neJson.result.structuredContent.regionFactor, 1.14);
  assert.equal(neJson.result.structuredContent.benchmarks["99284"].fairRate, Math.round(780 * 1.14));
  assert.equal(neJson.result.structuredContent.benchmarks["A0427"].fairRate, Math.round(850 * 1.14));

  const ncciRes = await reqPeer("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "check_bundling_rules", arguments: { codes: ["99284", "36415", "96372", "80053", "80048", "94760"] } }
    }
  });
  const ncciJson = await ncciRes.json();
  assert.equal(ncciJson.result.structuredContent.conflicts.length, 4);

  const rightsRes = await reqPeer("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "get_patient_rights", arguments: { scenario: "emergency" } }
    }
  });
  const rightsJson = await rightsRes.json();
  assert.equal(rightsJson.result.structuredContent.protections.length, 4);
});

test("FairCare Peer MCP adversarial & boundary checks: bad JSON, oversized body, >100 codes, non-array, wrong method", async () => {
  // Invalid JSON -> -32700
  const badJson = await reqPeer("/mcp", { method: "POST", body: "{not-json" });
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).error.code, -32700);

  // Oversized body (> 32 KB) -> 413
  const big = await reqPeer("/mcp", { method: "POST", body: "x".repeat(33000) });
  assert.equal(big.status, 413);

  // Invalid RPC envelope -> -32600
  const badEnv = await reqPeer("/mcp", { method: "POST", body: [{ jsonrpc: "2.0", method: "tools/list" }] });
  assert.equal(badEnv.status, 400);
  assert.equal((await badEnv.json()).error.code, -32600);

  // >100 codes -> -32602
  const tooMany = await reqPeer("/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: "big",
      method: "tools/call",
      params: { name: "lookup_cpt_rate", arguments: { codes: Array(101).fill("99284") } }
    }
  });
  assert.equal(tooMany.status, 400);
  assert.equal((await tooMany.json()).error.code, -32602);

  // Non-array codes -> -32602
  const nonArr = await reqPeer("/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: "nonarr",
      method: "tools/call",
      params: { name: "lookup_cpt_rate", arguments: { codes: "99284" } }
    }
  });
  assert.equal(nonArr.status, 400);
  assert.equal((await nonArr.json()).error.code, -32602);

  // Unknown tool & unknown method -> -32601
  const unkTool = await reqPeer("/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: "u1", method: "tools/call", params: { name: "drop_table", arguments: {} } }
  });
  assert.equal((await unkTool.json()).error.code, -32601);

  const unkMethod = await reqPeer("/mcp", {
    method: "POST",
    body: { jsonrpc: "2.0", id: "u2", method: "resources/read", params: {} }
  });
  assert.equal((await unkMethod.json()).error.code, -32601);

  // GET /mcp -> 405 Method Not Allowed
  const getMcp = await reqPeer("/mcp", { method: "GET" });
  assert.equal(getMcp.status, 405);
  assert.equal(getMcp.headers.get("Allow"), "POST, OPTIONS");

  // Unknown route -> 404
  const notFound = await reqPeer("/does-not-exist");
  assert.equal(notFound.status, 404);
});

test("FairCare Peer massive fuzz (200 randomized MCP queries): zero errors & NCCI bundling duality", async () => {
  const tariff = await (await reqPeer("/tariff-data.json")).json();
  const knownCodes = Object.keys(tariff.rates);
  const regionKeys = Object.keys(tariff.regions);
  assert.ok(knownCodes.length >= 100, "Catalog must have 100+ CPT/HCPCS codes");
  assert.ok(tariff.bundlingRules.length >= 10, "Must have 10+ NCCI bundling rules");

  let s = 13372026;
  const rng = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  for (let i = 0; i < 200; i++) {
    const count = 1 + Math.floor(rng() * 15);
    const codes = [];
    for (let j = 0; j < count; j++) {
      const r = rng();
      if (r < 0.7) codes.push(knownCodes[Math.floor(rng() * knownCodes.length)]);
      else if (r < 0.85) codes.push(String(10000 + Math.floor(rng() * 89999)));
      else if (r < 0.92) codes.push(`J${1000 + Math.floor(rng() * 8999)}`);
      else codes.push(["__proto__", "constructor", "", "ABC", "999999999"][Math.floor(rng() * 5)]);
    }
    const region = regionKeys[Math.floor(rng() * regionKeys.length)];

    const rateRes = await reqPeer("/mcp", {
      method: "POST",
      body: { jsonrpc: "2.0", id: `r-${i}`, method: "tools/call", params: { name: "lookup_cpt_rate", arguments: { codes, region } } }
    });
    assert.equal(rateRes.status, 200);
    const rateJson = await rateRes.json();
    assert.equal(rateJson.error, undefined);
    assert.equal(rateJson.result.structuredContent.region, region);

    const ncciRes = await reqPeer("/mcp", {
      method: "POST",
      body: { jsonrpc: "2.0", id: `n-${i}`, method: "tools/call", params: { name: "check_bundling_rules", arguments: { codes } } }
    });
    assert.equal(ncciRes.status, 200);
    const ncciJson = await ncciRes.json();
    const conflicts = ncciJson.result.structuredContent.conflicts;

    const cleanSet = new Set(codes.map((c) => String(c).trim().toUpperCase()).filter((c) => /^(?:\d{5}|[A-V]\d{4})$/.test(c)));
    for (const rule of tariff.bundlingRules) {
      const expected = cleanSet.has(rule.secondaryCode) && rule.primaryCodes.some((p) => cleanSet.has(p));
      assert.equal(
        conflicts.some((c) => c.ruleId === rule.ruleId),
        expected,
        `Rule ${rule.ruleId} mismatch for codes [${Array.from(cleanSet).join(",")}]`
      );
    }
  }
});

test("End-to-end integration: ClearBill Desk runtime <-> FairCare Peer worker across all 3 samples + sample PDF with 0 PHI leaks", async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, "agent-manifest.json"), "utf8"));
  const network = JSON.parse(fs.readFileSync(path.join(rootDir, "clearbill_desk.network.json"), "utf8"));
  const links = JSON.parse(fs.readFileSync(path.join(rootDir, "links.json"), "utf8"));

  const cases = [
    ...Object.values(SAMPLE_BILLS).map((b) => ({
      name: b.id,
      workspace: b,
      secrets: [b.privatePatient.patient_name, b.privatePatient.member_id, b.privatePatient.account_number, b.privatePatient.email, b.privatePatient.phone]
    }))
  ];

  // Add generated PDF bill case
  const pdfFw = new SlyDataFirewall();
  const pdfParsed = parseBillText(await extractTextFromPdfBytes(generateSampleHospitalBillPdfBytes()), pdfFw);
  const pdfSnap = pdfFw.getPrivateSnapshot();
  cases.push({
    name: "sample_pdf",
    workspace: {
      providerName: pdfParsed.providerName,
      facilityType: "Hospital Emergency Department",
      serviceDate: pdfParsed.serviceDate,
      privatePatient: pdfSnap,
      items: pdfParsed.items
    },
    secrets: [pdfSnap.patient_name, pdfSnap.ssn, pdfSnap.member_id, pdfSnap.account_number, pdfSnap.email, pdfSnap.phone]
  });

  for (const c of cases) {
    const peerPayloads = [];
    let consentCount = 0;

    const fw = new SlyDataFirewall(c.workspace.privatePatient);
    const runtime = new OpenAgenticRuntime({
      origin: "https://clearbill-desk.ricardoramos3110.workers.dev",
      firewall: fw,
      fetchImpl: async (url, init = {}) => {
        const s = String(url);
        if (s.startsWith(PEER_BASE)) {
          peerPayloads.push({ url: s, body: init.body || "", headers: init.headers || {} });
          return faircareWorker.fetch(new Request(s, init));
        }
        if (s.endsWith("agent-manifest.json")) return { ok: true, status: 200, url: s, json: async () => manifest };
        if (s.endsWith("clearbill_desk.network.json")) return { ok: true, status: 200, url: s, json: async () => network };
        if (s.endsWith("links.json")) return { ok: true, status: 200, url: s, json: async () => links };
        return { ok: false, status: 404, url: s, json: async () => ({}) };
      },
      onConsentRequired: async () => {
        consentCount++;
        return { approved: true, remember: true };
      }
    });

    runtime.registerAction({ name: "get_bill_workspace", effect: "read", execute: () => c.workspace });
    runtime.registerAction({ name: "flag_billing_issues", effect: "write", execute: () => ({ ok: true }) });
    runtime.registerAction({ name: "update_dispute_draft", effect: "write", execute: () => ({ ok: true }) });
    registerClearBillLocalExecutors(runtime, null);

    await runtime.init();
    const res = await runtime.run("Run full medical bill audit and draft itemized dispute letter");

    assert.equal(consentCount, 1, `${c.name}: must ask cross-origin consent once`);
    assert.ok(peerPayloads.length >= 3, `${c.name}: must contact FairCare Peer manifest, network, and MCP`);
    const audit = res.data?.audit;
    assert.ok(audit && audit.potentialSavings > 0, `${c.name}: expected positive disputable savings`);

    if (c.name === "er_chest_pain") {
      assert.equal(audit.totalBilled, 8420);
      assert.equal(audit.potentialSavings, 6843);
    }
    if (c.name === "ambulance_er_hcpcs") {
      assert.equal(audit.totalBilled, 10945);
      assert.equal(audit.benchmarkedCount, 8);
      assert.ok(audit.bundlingConflicts.some((b) => b.secondaryCode === "80048"));
      assert.ok(audit.bundlingConflicts.some((b) => b.secondaryCode === "94760"));
      assert.ok(audit.savingsByType.unbundled >= 365);
    }

    // Verify ZERO patient PHI ever crossed the origin boundary to FairCare Peer
    const serializedPeerTraffic = JSON.stringify(peerPayloads).toLowerCase();
    for (const secret of c.secrets) {
      assert.equal(
        serializedPeerTraffic.includes(String(secret).toLowerCase()),
        false,
        `${c.name}: PHI '${secret}' leaked to peer traffic!`
      );
    }
  }
});

test("Scanned image-only PDF detection + HCPCS Level II parsing (text & CSV) + regional sly_data forwarding", async () => {
  // 1. Scanned image-only PDF must be detected cleanly without false crash
  const scannedPdf = new TextEncoder().encode(
    "%PDF-1.4\n1 0 obj\n<< /Type /XObject /Subtype /Image /Width 100 /Height 100 /Length 4 >>\nstream\nABCD\nendstream\nendobj\n%%EOF\n"
  );
  const inspection = await inspectPdfBytes(scannedPdf);
  assert.equal(inspection.scannedPdfDetected, true);
  assert.equal(inspection.imageStreamCount, 1);
  assert.equal(inspection.text, "");

  // 2. HCPCS Level II codes in free-form text and CSV
  const fw = new SlyDataFirewall();
  const parsed = parseBillText(
    [
      "Hospital: Pacific Trauma Center",
      "Patient Name: Clara O'Malley",
      "A0427 Emergency Ground Ambulance ALS $2,600.00",
      "J2405,Ondansetron IV Injection,2,$190.00,$380.00",
      "G0463 Hospital Outpatient Clinic Visit $520.00"
    ].join("\n"),
    fw
  );
  assert.equal(parsed.items.length, 3);
  assert.deepEqual(
    parsed.items.map((it) => it.cpt),
    ["A0427", "J2405", "G0463"]
  );
  assert.equal(parsed.items[1].qty, 2);
  assert.equal(parsed.sanitizedText.includes("Clara O'Malley"), false);

  // 3. Regional non-PHI forwarding allows 'region' while still blocking PHI
  fw.setPrivateFields({ region: "northeast", ssn: "123-45-6789" });
  const boundary = fw.filterForDestination("faircare_tariff", ["locale", "currency", "region"]);
  assert.equal(boundary.forwarded.region, "northeast");
  assert.equal("patient_name" in boundary.forwarded, false);
  assert.equal("ssn" in boundary.forwarded, false);
});
