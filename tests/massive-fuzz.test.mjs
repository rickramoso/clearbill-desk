import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";

import {
  OpenAgenticRuntime,
  validateManifest,
  validateNetwork,
  SlyDataFirewall
} from "../packages/oaw-core/index.js";
import {
  extractTextFromPdfBytes,
  parseBillText
} from "../bill-parser.js";
import {
  analyzeBillLocally,
  mergeAuditFindings,
  composeDisputeDraft
} from "../clearbill-engine.js";

// Deterministic PRNG (Mulberry32) so every fuzz run is 100% reproducible
function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function randInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

const KNOWN_BENCHMARKS = {
  "99284": { name: "Emergency Dept Visit Level 4", medicareRate: 485, fairRate: 780 },
  "99285": { name: "Emergency Dept Visit Level 5", medicareRate: 760, fairRate: 1220 },
  "70450": { name: "CT Head/Brain without Contrast", medicareRate: 295, fairRate: 480 },
  "71046": { name: "Chest X-Ray 2 Views", medicareRate: 78, fairRate: 135 },
  "72148": { name: "MRI Lumbar Spine", medicareRate: 410, fairRate: 680 },
  "73562": { name: "Knee X-Ray 3 Views", medicareRate: 68, fairRate: 120 },
  "73721": { name: "MRI Lower Extremity Joint", medicareRate: 385, fairRate: 620 },
  "93000": { name: "Electrocardiogram Complete", medicareRate: 42, fairRate: 85 },
  "80053": { name: "Comprehensive Metabolic Panel", medicareRate: 19, fairRate: 55 },
  "85025": { name: "Complete Blood Count w/ Diff", medicareRate: 14, fairRate: 42 },
  "87880": { name: "Rapid Strep Antigen Test", medicareRate: 24, fairRate: 48 },
  "36415": { name: "Routine Venipuncture", medicareRate: 3, fairRate: 15 },
  "96372": { name: "Therapeutic Injection", medicareRate: 26, fairRate: 55 },
  "96374": { name: "Therapeutic IV Push", medicareRate: 64, fairRate: 115 }
};

const KNOWN_CODES = Object.keys(KNOWN_BENCHMARKS);

const SAMPLE_NAMES = [
  "Elena Vance",
  "MARCUS DELGADO",
  "Maria Garcia-Lopez",
  "Patrick O'Connor",
  "Jordan A. Rivera",
  "SOFIA PARK",
  "Carlos Mendoza",
  "Hannah O'Neill-Smith",
  "David K. Chen",
  "AMIRA AL-MANSOOR"
];

function buildPdfBytes(lines, { compress = false } = {}) {
  const esc = (s) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const parts = ["BT", "/F1 10 Tf", "48 750 Td", "14 TL"];
  lines.forEach((line, idx) => {
    parts.push(idx === 0 ? `(${esc(line)}) Tj` : `T* (${esc(line)}) Tj`);
  });
  parts.push("ET");
  const rawStream = Buffer.from(parts.join("\n"), "latin1");
  const streamData = compress ? zlib.deflateSync(rawStream) : rawStream;
  const filter = compress ? " /Filter /FlateDecode" : "";

  const header = Buffer.from("%PDF-1.4\n", "latin1");
  const o1 = Buffer.from("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n", "latin1");
  const o2 = Buffer.from("2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n", "latin1");
  const o3 = Buffer.from("3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n", "latin1");
  const o4Head = Buffer.from(`4 0 obj\n<< /Length ${streamData.length}${filter} >>\nstream\n`, "latin1");
  const o4Tail = Buffer.from("\nendstream\nendobj\n", "latin1");
  const o5 = Buffer.from("5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>\nendobj\n", "latin1");
  const trailer = Buffer.from("trailer\n<< /Size 6 /Root 1 0 R >>\n%%EOF\n", "latin1");

  return new Uint8Array(Buffer.concat([header, o1, o2, o3, o4Head, streamData, o4Tail, o5, trailer]));
}

test("Massive fuzz (500 synthetic bills): zero PHI leaks across firewall, parser, and dispute letter", () => {
  const rng = makeRng(20261216);

  for (let i = 0; i < 500; i++) {
    const name = pick(rng, SAMPLE_NAMES);
    const ssn = `${randInt(rng, 100, 899)}-${randInt(rng, 10, 99)}-${randInt(rng, 1000, 9999)}`;
    const dob = `${randInt(rng, 1950, 2005)}-${String(randInt(rng, 1, 12)).padStart(2, "0")}-${String(randInt(rng, 1, 28)).padStart(2, "0")}`;
    const memberId = `INS-${randInt(rng, 10000000, 99999999)}`;
    const acct = `ACC-${randInt(rng, 100000, 999999)}`;
    const email = `patient.${i}.${randInt(rng, 10, 99)}@example.org`;
    const phone = `(${randInt(rng, 201, 989)}) ${randInt(rng, 200, 999)}-${randInt(rng, 1000, 9999)}`;

    const lineCount = randInt(rng, 3, 12);
    const useCsv = i % 3 === 0;
    const billLines = [];
    const expectedCodes = [];

    for (let j = 0; j < lineCount; j++) {
      const cpt = pick(rng, KNOWN_CODES);
      const qty = rng() < 0.2 ? randInt(rng, 2, 4) : 1;
      const base = KNOWN_BENCHMARKS[cpt].fairRate;
      const mult = rng() < 0.5 ? randInt(rng, 2, 6) : 1;
      const unitPrice = Number((base * mult).toFixed(2));
      const billed = rng() < 0.15 && qty > 1 ? Number((unitPrice * (qty + 1)).toFixed(2)) : Number((unitPrice * qty).toFixed(2));
      expectedCodes.push(cpt);

      if (useCsv) {
        billLines.push(`${cpt},"${KNOWN_BENCHMARKS[cpt].name}",${qty},$${unitPrice.toFixed(2)},$${billed.toFixed(2)}`);
      } else {
        billLines.push(`${cpt}  ${KNOWN_BENCHMARKS[cpt].name}  Qty ${qty}  $${unitPrice.toFixed(2)}  $${billed.toFixed(2)}`);
      }

      // Inject intentional duplicate ~25% of the time
      if (rng() < 0.25) {
        billLines.push(billLines[billLines.length - 1]);
        expectedCodes.push(cpt);
      }
    }

    // Include repeated unlabelled mentions of name, memberId, and acct in notes/footer!
    const rawStatement = [
      `Hospital: Regional Medical Center #${i}`,
      `Service Date: 2026-11-${String(randInt(rng, 10, 28)).padStart(2, "0")}`,
      `Patient Name: ${name}`,
      `DOB: ${dob} | SSN: ${ssn}`,
      `Member ID: ${memberId} | Account #: ${acct}`,
      `Email: ${email} | Phone: ${phone}`,
      `Billing note: Please send itemized receipt for ${name} regarding policy ${memberId} and account ${acct}.`,
      ...billLines,
      `TOTAL BILLED: $99,999.00`
    ].join("\n");

    const fw = new SlyDataFirewall();
    const parsed = parseBillText(rawStatement, fw);

    // 1. ZERO PHI LEAK in sanitizedText (including repeated unlabelled mentions!)
    const secrets = [name, ssn, dob, memberId, acct, email, phone];
    for (const secret of secrets) {
      assert.equal(
        parsed.sanitizedText.toLowerCase().includes(secret.toLowerCase()),
        false,
        `Bill #${i}: PHI leaked into sanitizedText: ${secret}\nSanitized:\n${parsed.sanitizedText}`
      );
    }

    // 2. Deny-by-default boundary NEVER forwards PHI even if misconfigured allowlist requests it
    const boundary = fw.filterForDestination("peer:faircare_tariff", [
      "locale",
      "currency",
      "patient_name",
      "ssn",
      "dob",
      "member_id",
      "account_number",
      "email",
      "phone",
      "api_key"
    ]);
    assert.deepEqual(boundary.forwarded, { locale: "en-US", currency: "USD" });

    // 3. All CPT lines parsed cleanly
    assert.equal(parsed.items.length, expectedCodes.length, `Bill #${i}: expected ${expectedCodes.length} items, got ${parsed.items.length}`);

    // 4. Audit engine invariants + zero PHI in dispute letter & summary
    const local = analyzeBillLocally(parsed.items);
    const codeSet = new Set(local.uniqueCpts);
    const bundlingRules = [];
    if (codeSet.has("36415") && ["80053", "85025", "99284", "99285"].some((p) => codeSet.has(p))) {
      bundlingRules.push({
        ruleId: "NCCI-36415-BUNDLE",
        primaryCode: ["80053", "85025", "99284", "99285"].find((p) => codeSet.has(p)),
        secondaryCode: "36415",
        reason: "Bundled venipuncture"
      });
    }
    const merged = mergeAuditFindings(parsed.items, local, {
      benchmarks: KNOWN_BENCHMARKS,
      bundlingRules,
      rights: { protections: [] }
    });

    assert.equal(Number.isFinite(merged.totalBilled) && merged.totalBilled >= 0, true);
    assert.equal(Number.isFinite(merged.totalBenchmark) && merged.totalBenchmark >= 0, true);
    assert.equal(Number.isFinite(merged.potentialSavings) && merged.potentialSavings >= 0, true);
    assert.equal(merged.potentialSavings <= merged.totalBilled + 0.02, true);

    const sumLineSavings = Number(merged.lineFindings.reduce((s, f) => s + f.lineSavings, 0).toFixed(2));
    assert.ok(Math.abs(sumLineSavings - merged.potentialSavings) <= 0.02);

    const draft = composeDisputeDraft({
      query: "Run full audit",
      workspace: { providerName: parsed.providerName, serviceDate: parsed.serviceDate, items: parsed.items },
      mergedAudit: merged,
      peerOutcome: { mcpResults: [] },
      peerError: null
    });

    const combinedOut = `${draft.summary}\n${draft.disputeLetter}`;
    for (const secret of secrets) {
      assert.equal(
        combinedOut.toLowerCase().includes(secret.toLowerCase()),
        false,
        `Bill #${i}: PHI leaked into dispute draft: ${secret}`
      );
    }

    // 5. Local browser rehydration restores patient name and account strictly locally
    const rehydrated = fw.rehydrateLocally(draft.disputeLetter);
    assert.equal(rehydrated.includes(name), true, `Bill #${i}: local rehydration missed patient name ${name}`);
    assert.equal(rehydrated.includes(acct), true, `Bill #${i}: local rehydration missed account ${acct}`);
  }
});

test("Parser regression: 5-digit dollar amounts are never mistaken for CPT codes, and 2-column CSV qty works", () => {
  const fw = new SlyDataFirewall();
  const text = [
    "Hospital: Pacific Surgical Center",
    "Operating Room Facility Fee $12500.00",
    "$14200.00 Procedure CPT 99285 Emergency Dept Visit",
    "2026-11-18,70450,CT Head/Brain,2,$4480.00",
    "Boston, MA 02114"
  ].join("\n");

  const parsed = parseBillText(text, fw);
  assert.equal(parsed.items.some((it) => it.cpt === "12500"), false, "Must not treat $12500.00 as CPT 12500");
  assert.equal(parsed.items.some((it) => it.cpt === "14200"), false, "Must not treat $14200.00 as CPT 14200");
  assert.equal(parsed.items.some((it) => it.cpt === "02114"), false, "Must not treat ZIP 02114 as CPT");

  const er = parsed.items.find((it) => it.cpt === "99285");
  assert.ok(er, "Should still extract real CPT 99285 even when 5-digit dollar amount precedes it");
  assert.equal(er.billed, 14200);

  const ct = parsed.items.find((it) => it.cpt === "70450");
  assert.ok(ct, "Should extract CSV line for CPT 70450");
  assert.equal(ct.qty, 2);
  assert.equal(ct.billed, 4480);
  assert.equal(ct.unitPrice, 2240);
});

test("Massive PDF round-trip (50 uncompressed + FlateDecode PDFs): 100% CPT extraction & 0 PHI leaks", async () => {
  const rng = makeRng(99887766);
  for (let i = 0; i < 50; i++) {
    const name = pick(rng, SAMPLE_NAMES);
    const ssn = `${randInt(rng, 100, 899)}-${randInt(rng, 10, 99)}-${randInt(rng, 1000, 9999)}`;
    const memberId = `BCBS-${randInt(rng, 10000000, 99999999)}`;
    const chosen = [pick(rng, KNOWN_CODES), pick(rng, KNOWN_CODES), pick(rng, KNOWN_CODES)];
    const lines = [
      "ST. JUDE GENERAL HOSPITAL",
      "Hospital: St. Jude General Hospital",
      "Service Date: 2026-12-01",
      `Patient Name: ${name}`,
      `SSN: ${ssn} | Member ID: ${memberId}`,
      `Notice for ${name}: itemized charges follow.`,
      ...chosen.map((c, idx) => `${c}  ${KNOWN_BENCHMARKS[c].name}  Qty 1  $${(KNOWN_BENCHMARKS[c].fairRate * (idx + 2)).toFixed(2)}`),
      "TOTAL BILLED: $9,999.00"
    ];

    const compress = i % 2 === 1;
    const pdfBytes = buildPdfBytes(lines, { compress });
    const extracted = await extractTextFromPdfBytes(pdfBytes);
    const fw = new SlyDataFirewall();
    const parsed = parseBillText(extracted, fw);

    assert.equal(parsed.items.length, chosen.length, `PDF #${i} (compress=${compress}) item count mismatch`);
    assert.deepEqual(parsed.items.map((x) => x.cpt), chosen);
    assert.equal(parsed.sanitizedText.toLowerCase().includes(name.toLowerCase()), false);
    assert.equal(parsed.sanitizedText.includes(ssn), false);
    assert.equal(parsed.sanitizedText.includes(memberId), false);
  }
});

test("PDF parser security: rejects zip-bomb FlateDecode stream and non-PDF binaries fail-closed", async () => {
  // 3 MB of zeroes compresses to ~3 KB -> exceeds MAX_STREAM_INFLATE_BYTES (2 MB)
  const bombPlain = Buffer.alloc(3 * 1024 * 1024, 0x41);
  const bombDeflated = zlib.deflateSync(bombPlain);
  const bombPdf = Buffer.concat([
    Buffer.from("%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode /Length " + bombDeflated.length + " >>\nstream\n", "latin1"),
    bombDeflated,
    Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1")
  ]);

  await assert.rejects(() => extractTextFromPdfBytes(new Uint8Array(bombPdf)), /decompression cap/i);
  await assert.rejects(() => extractTextFromPdfBytes(new TextEncoder().encode("NOT A PDF FILE")), /valid PDF header/i);
});

test("Engine robustness: handles malformed NaN, negative, and prototype-key CPT inputs without crashing", () => {
  const weirdItems = [
    { cpt: "toString", description: "Proto attempt", qty: 1, unitPrice: 100, billed: 100 },
    { cpt: "__proto__", description: "Proto 2", qty: -3, unitPrice: "abc", billed: NaN },
    { cpt: "99284", description: "Negative billed", qty: 2, unitPrice: -50, billed: -100 },
    { cpt: "93000", description: "Valid EKG", qty: 1, unitPrice: 400, billed: 400, serviceDate: "2026-11-18" },
    { cpt: "93000", description: "Valid EKG dup", qty: 1, unitPrice: 400, billed: 400, serviceDate: "2026-11-18" }
  ];

  const local = analyzeBillLocally(weirdItems);
  assert.deepEqual(local.uniqueCpts, ["99284", "93000"]);
  assert.equal(local.duplicates.length, 1);

  const merged = mergeAuditFindings(weirdItems, local, { benchmarks: KNOWN_BENCHMARKS, bundlingRules: [] });
  assert.equal(Number.isFinite(merged.totalBilled), true);
  assert.equal(Number.isFinite(merged.totalBenchmark), true);
  assert.equal(Number.isFinite(merged.potentialSavings), true);
  assert.equal(merged.totalBilled >= 0, true);
  assert.equal(merged.potentialSavings >= 0, true);
});

test("Massive runtime & validator fuzz (200 random graphs + cycle + budget + SSRF enforcement)", async () => {
  const rng = makeRng(424242);

  // 1. 200 random DAG networks validate cleanly; mutating with forbidden keys/bad URLs fails cleanly
  for (let i = 0; i < 200; i++) {
    const n = randInt(rng, 2, 8);
    const names = Array.from({ length: n }, (_, k) => `agent_${i}_${k}`);
    const tools = names.map((name, idx) => ({
      name,
      instructions: `Agent ${name} handles step ${idx}.`,
      tools: idx < n - 1 ? [names[idx + 1]] : []
    }));
    const validRes = validateNetwork({ metadata: { description: `DAG ${i}` }, tools }, names[0]);
    assert.equal(validRes.valid, true, validRes.errors.join("; "));

    // Inject broken reference
    const broken = structuredClone(tools);
    broken[0].tools.push("nonexistent_agent_xyz");
    assert.equal(validateNetwork({ tools: broken }, names[0]).valid, false);
  }

  // 2. Runtime cycle detection on cross-origin peer composition A -> B -> A
  const manifestA = {
    spec_version: "0.3",
    networks: [{ name: "net_a", front_man: "a_front", hocon: "./a.json" }],
    allowed_peers: ["https://b.peer.example"],
    peer_policy: { mode: "closed", deny_origins: [] }
  };
  const netA = {
    tools: [{ name: "a_front", instructions: "call b", tools: ["https://b.peer.example/net_b"] }]
  };
  const manifestB = {
    spec_version: "0.3",
    networks: [{ name: "net_b", front_man: "b_front", hocon: "./b.json" }],
    peer_policy: { mode: "open", deny_origins: [] }
  };
  const netB = {
    tools: [{ name: "b_front", instructions: "call a back", tools: ["https://a.local.example/net_a"] }]
  };

  const runtime = new OpenAgenticRuntime({
    origin: "https://a.local.example",
    fetchImpl: async (url) => {
      const s = String(url);
      if (s.includes("b.peer.example/agent-manifest.json")) return { ok: true, status: 200, url: s, json: async () => manifestB };
      if (s.includes("b.peer.example/b.json")) return { ok: true, status: 200, url: s, json: async () => netB };
      if (s.endsWith("agent-manifest.json")) return { ok: true, status: 200, url: s, json: async () => manifestA };
      if (s.endsWith("a.json")) return { ok: true, status: 200, url: s, json: async () => netA };
      return { ok: false, status: 404, url: s, json: async () => ({}) };
    },
    onConsentRequired: async () => ({ approved: true, remember: true })
  });
  await runtime.init();

  const ctx = {
    startedAt: Date.now(),
    depth: 0,
    invocations: 0,
    remoteCalls: 0,
    callStack: ["https://a.local.example:net_a", "https://b.peer.example:net_b"],
    trace: []
  };
  await assert.rejects(
    () => runtime.invokePeerNetwork("https://a.local.example/net_a", "ping", ctx),
    /Composition cycle detected/
  );

  // 3. Budget exhaustion check (maxRemoteCalls)
  const budgetCtx = {
    startedAt: Date.now(),
    depth: 0,
    invocations: 0,
    remoteCalls: runtime.limits.maxRemoteCalls,
    callStack: ["https://a.local.example:net_a"],
    trace: []
  };
  await assert.rejects(
    () => runtime.invokePeerNetwork("https://b.peer.example/net_b", "ping", budgetCtx),
    /budget|remote|limit/i
  );

  // 4. SSRF & unsafe scheme fuzzing in manifest validation
  const evilUrls = [
    "http://evil.example/mcp",
    "https://169.254.169.254/mcp",
    "https://metadata.google.internal/mcp",
    "https://user:pass@peer.example/mcp",
    "javascript:alert(1)",
    "file:///etc/passwd"
  ];
  for (const badUrl of evilUrls) {
    const res = validateNetwork({
      tools: [{ name: "front", instructions: "ok", tools: [{ url: badUrl }] }]
    }, "front");
    assert.equal(res.valid, false, `Expected invalid MCP URL to be rejected: ${badUrl}`);
  }
});
