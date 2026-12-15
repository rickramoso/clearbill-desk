# ClearBill Desk + FairCare Reference Peer

**Privacy-first browser-native multi-agent medical bill auditor & dispute studio built on Open Agentic Web MVP Profile 0.3.**

- **Primary Agentic Website (Origin 1 — Cloudflare Edge):** https://clearbill-desk.ricardoramos3110.workers.dev/
- **Independent Cross-Origin Peer + Public Read-Only MCP Server (Origin 2 — Cloudflare Workers):** https://faircare-reference-peer.ricardoramos3110.workers.dev/
- **Reusable Open-Source Package:** [`packages/oaw-core/`](./packages/oaw-core/) (zero-dependency MVP 0.3 validator, `sly_data` PII firewall & browser runtime)

---

## Why This Exists (The Problem Only the Open Agentic Web Solves)

Over 80% of itemized hospital and clinic bills contain duplicate CPT charges, NCCI unbundling traps, arithmetic errors, or 3x–8x markups over public Medicare reference rates. Everyday patients cannot safely paste medical statements into centralized cloud chatbots because bills contain sensitive PII/PHI (patient name, DOB, insurance member ID, account numbers).

**ClearBill Desk** solves this using the three core tenets of the **Open Agentic Web (MVP Profile 0.3)**:

1. **Common Multi-Agent Representation (Neuro SAN HOCON-JSON):** Both sites publish resolved, data-only Neuro SAN networks (`clearbill_desk.network.json` and `faircare_tariff.network.json`), `agent-manifest.json`, `links.json`, `.well-known/nsdeploy.json`, `.well-known/agent-card.json` (A2A), and `/bridge/action-bridge.html`.
2. **Browser Execution & Cross-Origin Site Composition:** Everything runs 100% inside the visitor's browser. When `clearbill_coordinator` needs public CPT benchmarks, NCCI bundling rules, or No Surprises Act protections, it asks explicit visitor consent on an **Origin Consent Gate**, fetches `faircare_tariff` from a second HTTPS origin over CORS, validates its schema, and runs it locally in the caller's browser while invoking FairCare's live public JSON-RPC 2.0 MCP server (`/mcp`).
3. **Pluggable Inference & Privacy-First `sly_data` Firewall:** Works immediately out of the box in **Zero-Key Deterministic Browser Mode** and supports **BYOK** (Mozilla Otari, OpenAI, OpenRouter, Ollama). Patient PII/PHI lives strictly in browser-local `sly_data` (deny-by-default across origins) and is re-hydrated only inside the browser when exporting the dispute packet after explicit HITL confirmation.

---

## Architecture

```
Browser Tab (Origin 1: https://clearbill-desk.ricardoramos3110.workers.dev/)
├── clearbill_coordinator (front_man)
│   ├── website_get_bill_workspace        [read]
│   ├── bill_auditor                      [internal agent: duplicates, math, CPT scan]
│   ├── Origin Consent Gate + sly_data Firewall (deny-by-default)
│   │     └── Cross-Origin CORS Fetch ──▶ Origin 2 (faircare-reference-peer.ricardoramos3110.workers.dev)
│   │           ├── /agent-manifest.json
│   │           ├── /faircare_tariff.network.json (instantiated locally in caller browser)
│   │           └── POST /mcp (JSON-RPC 2.0: lookup_cpt_rate, check_bundling_rules, get_patient_rights)
│   ├── website_flag_billing_issues       [write -> live audit table + CRUSE bar chart]
│   ├── dispute_drafter                   [internal agent -> Zero-Key or Visitor BYOK router]
│   ├── website_update_dispute_draft      [write]
│   └── website_export_dispute_packet     [irreversible -> Runtime HITL Confirm Modal]
```

---

## Reusable Community Library (`packages/oaw-core/`)

Any Open Agentic Web developer can import these zero-dependency ESM modules directly in a browser or Node.js:

- **`packages/oaw-core/oaw-validator.js`** — Strict validator for `agent-manifest.json` (`front_man`, `hocon`, `peer_policy`), Neuro SAN `tools[]` networks (rejects missing refs, duplicate names, unresolved HOCON directives, inline executable code), JSON Schema action argument validation, and Section 3.2 peer URL parsing.
- **`packages/oaw-core/sly-firewall.js`** — Automatic PII/PHI scrubber & destination-scoped, deny-by-default `sly_data` boundary filter with browser-local re-hydration.
- **`packages/oaw-core/oaw-runtime.js`** — Full MVP Profile 0.3 browser runtime with origin consent gating, HITL confirmation for `irreversible` site actions, cycle detection, execution budgets, CORS JSON-RPC 2.0 MCP client, BYOK key isolation, and a live 7-point **Section 6 Interoperability Self-Test Suite**.

### Run Unit Tests Locally

```bash
node --test tests/oaw-core.test.mjs
```

### Run Locally in Browser

```bash
python3 -m http.server 8080
# Open http://127.0.0.1:8080/
```

---

## License

MIT — see [LICENSE](./LICENSE).
