import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  validateManifest,
  validateNetwork,
  validateActionArgs,
  parsePeerNetworkUrl
} from "../packages/oaw-core/oaw-validator.js";
import { SlyDataFirewall } from "../packages/oaw-core/sly-firewall.js";
import { OpenAgenticRuntime } from "../packages/oaw-core/oaw-runtime.js";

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

test("Validator rejects malformed networks, missing agent refs, and inline executable code", () => {
  const missingRef = validateNetwork({
    tools: [{ name: "front", instructions: "ok", tools: ["does_not_exist"] }]
  }, "front");
  assert.equal(missingRef.valid, false);
  assert.ok(missingRef.errors.some((e) => e.includes("does_not_exist")));

  const inlineCode = validateNetwork({
    tools: [{ name: "front", instructions: "ok", code: "alert(1)", tools: [] }]
  }, "front");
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

  const boundary = fw.filterForDestination("peer:faircare_tariff", ["locale", "ssn"]);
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

test("Runtime Section 6 self-test suite passes all 7 positive and negative conformance checks", async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, "agent-manifest.json"), "utf8"));
  const network = JSON.parse(fs.readFileSync(path.join(rootDir, "clearbill_desk.network.json"), "utf8"));
  const links = JSON.parse(fs.readFileSync(path.join(rootDir, "links.json"), "utf8"));

  const runtime = new OpenAgenticRuntime({
    origin: "https://rickramoso.github.io",
    fetchImpl: async (url) => {
      const s = String(url);
      if (s.endsWith("agent-manifest.json")) return { ok: true, status: 200, json: async () => manifest };
      if (s.endsWith("clearbill_desk.network.json")) return { ok: true, status: 200, json: async () => network };
      if (s.endsWith("links.json")) return { ok: true, status: 200, json: async () => links };
      return { ok: false, status: 404, json: async () => ({}) };
    }
  });

  await runtime.init();
  const report = await runtime.runSection6SelfTests();
  assert.equal(report.allPassed, true, JSON.stringify(report.checks, null, 2));
  assert.equal(report.passed, 7);
});
