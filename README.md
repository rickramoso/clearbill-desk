# ClearBill Desk and FairCare Reference Peer

Browser-local multi-agent medical bill auditor and dispute drafting workspace built on Open Agentic Web MVP Profile 0.3.

- Primary site (origin 1, Cloudflare Workers): https://clearbill-desk.ricardoramos3110.workers.dev/
- Independent peer site and public read-only MCP server (origin 2, Cloudflare Workers): https://faircare-reference-peer.ricardoramos3110.workers.dev/
- Reusable runtime package: [`packages/oaw-core/`](./packages/oaw-core/) (domain-agnostic MVP 0.3 runtime, Neuro SAN validator, and deny-by-default `sly_data` firewall)

## Problem

Hospital bills often include duplicate CPT codes, NCCI unbundling charges, arithmetic mismatches, and markups 3x to 8x above Medicare reference rates. Patients cannot safely upload itemized bills to hosted chatbots because statements contain names, birth dates, SSNs, account numbers, and insurance member IDs.

ClearBill Desk runs the entire document parsing, PHI scrubbing, and multi-agent audit inside the visitor's browser using Open Agentic Web MVP Profile 0.3:

- **100% browser-local PDF, CSV, and text import.** Visitors can drop a hospital bill PDF (or download the built-in sample PDF to test) and parse 5-digit CPT and HCPCS Level II line items in browser memory with zero server uploads. Scanned image-only PDFs are detected gracefully without uploading images. Names, SSNs, DOBs, emails, phones, account numbers, and member IDs move into browser-local `sly_data` before parsing.
- **137-code CPT & HCPCS Level II public peer (`FairCare Reference Peer`).** Independent cross-origin Cloudflare Worker serving 137 CMS-inspired benchmarks across 11 clinical categories, 5 non-identifying US pricing regions (`national`, `northeast`, `west`, `midwest`, `south`), 11 NCCI unbundling rules, 4 federal patient billing protections, a searchable tariff homepage, and a CORS-enabled JSON-RPC 2.0 MCP endpoint (`POST /mcp`).
- **Neuro SAN manifest and network.** Both origins serve data-only Neuro SAN networks (`clearbill_desk.network.json` and `faircare_tariff.network.json`), `agent-manifest.json`, `links.json`, `.well-known/nsdeploy.json`, `.well-known/agent-card.json`, and `/bridge/action-bridge.html`.
- **True multi-agent tool calling and cross-origin peer composition.** With a visitor-supplied router key (Mozilla Otari, OpenAI, OpenRouter, or local Ollama), `oaw-core` runs a multi-turn OpenAI-compatible function-calling loop directly over the Neuro SAN `tools[]` graph (subagents, local site actions with JSON Schema validation and HITL confirmation, cross-origin peers, and dynamically discovered CORS MCP tools). Without an API key, ClearBill Desk runs intent-aware local executors in `clearbill-engine.js` while still executing cross-origin peers dynamically through `oaw-core`.
- **Dynamic peer validator and live runner.** In the Conformance lab tab, developers can paste any CORS-enabled MVP 0.3 `agent-manifest.json` URL, validate its manifest and Neuro SAN network, inspect discovered MCP tools (`tools/list`), and run a consent-gated live query against that peer.

## Architecture

```text
Browser tab (https://clearbill-desk.ricardoramos3110.workers.dev/)
├── bill-parser.js (local PDF/CSV/text extractor + sample PDF generator, 0 bytes uploaded)
├── clearbill-engine.js (intent-aware zero-key domain executors, outside oaw-core)
└── packages/oaw-core/ (100% domain-agnostic OAW MVP 0.3 runtime)
    ├── oaw-validator.js (manifest, Neuro SAN tools[], JSON Schema action args, peer URLs)
    ├── sly-firewall.js  (local PII scrubber + deny-by-default cross-origin boundary)
    └── oaw-runtime.js   (BYOK multi-turn tool calling + dynamic peer & CORS MCP runner)
          ├── Local site actions: get_bill_workspace [read], flag_billing_issues [write],
          │   update_dispute_draft [write], export_dispute_packet [irreversible],
          │   clear_case_workspace [irreversible]
          └── Origin consent gate + sly_data firewall (deny-by-default)
                └── Cross-origin CORS fetch -> faircare-reference-peer.ricardoramos3110.workers.dev
                      ├── /agent-manifest.json
                      ├── /faircare_tariff.network.json (validated and run in caller browser)
                      └── POST /mcp (JSON-RPC 2.0: tools/list + tools/call)
```

## Reusable package (`packages/oaw-core/`)

`packages/oaw-core/` has zero dependencies and zero medical-domain coupling. Developers can import it in any browser app or Node.js 20+ project:

```js
import { OpenAgenticRuntime, validateManifest, validateNetwork, SlyDataFirewall } from "./packages/oaw-core/index.js";
```

- **`oaw-validator.js`.** Validates `agent-manifest.json` (`front_man`, `hocon`, `peer_policy`), Neuro SAN `tools[]` graphs (rejects missing references, duplicate names, unresolved HOCON directives, and inline executable code), JSON Schema action arguments, and section 3.2 peer URLs.
- **`sly-firewall.js`.** Scrubs sensitive visitor fields into local `sly_data`, enforces deny-by-default allowlists across origins, and re-hydrates `[REDACTED_*]` tokens locally on export.
- **`oaw-runtime.js`.** Runs any MVP 0.3 network with recursive subagents, multi-turn BYOK tool calling (Mozilla Otari, OpenAI, OpenRouter, Ollama), dynamic peer discovery and execution, CORS JSON-RPC 2.0 MCP discovery (`tools/list`) and invocation (`tools/call`), origin consent gates, confirmation modals for `irreversible` site actions, cycle detection, execution budgets, BYOK key isolation, and the 7-check section 6 self-test suite.

### Run unit, fuzz, and MCP peer tests

```bash
node --test tests/*.test.mjs
```

Runs 24 automated tests across three suites (`tests/oaw-core.test.mjs`, `tests/massive-fuzz.test.mjs`, and `tests/faircare-peer.test.mjs`), including:
- 500 randomized synthetic hospital bills (text & CSV) verifying zero PHI leaks across `SlyDataFirewall`, local parsing, and dispute drafts (including ALL CAPS, hyphenated, apostrophe, and repeated unlabelled names)
- 50 uncompressed and `FlateDecode`-compressed PDF 1.4 round-trips, zip-bomb rejection, and scanned image-only PDF detection
- 200 randomized Neuro SAN DAG graphs, cycle detection, execution budgets, and SSRF red-team checks
- 200 randomized FairCare Peer MCP JSON-RPC 2.0 queries across 137 CPT/HCPCS codes, 5 US pricing regions, and 11 NCCI bundling rules + end-to-end runtime-to-peer integration across all 4 sample statements and the generated PDF

### Run locally in a browser

```bash
python3 -m http.server 8080
# Open http://127.0.0.1:8080/
```

## License

MIT. See [LICENSE](./LICENSE).
