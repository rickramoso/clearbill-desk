# ClearBill Desk and FairCare Reference Peer

Browser-local multi-agent medical bill auditor and dispute drafting tool built on Open Agentic Web MVP Profile 0.3.

- Primary site (origin 1, Cloudflare Workers): https://clearbill-desk.ricardoramos3110.workers.dev/
- Independent peer site and public read-only MCP server (origin 2, Cloudflare Workers): https://faircare-reference-peer.ricardoramos3110.workers.dev/
- Reusable package: [`packages/oaw-core/`](./packages/oaw-core/) (zero-dependency MVP 0.3 validator, `sly_data` firewall, and browser runtime)

## Problem

Hospital bills often include duplicate CPT codes, NCCI unbundling charges, arithmetic errors, and markups 3x to 8x above Medicare reference rates. Patients cannot safely paste itemized bills into hosted chatbots because statements include names, birth dates, account numbers, and insurance member IDs.

ClearBill Desk runs the entire audit inside the visitor's browser using Open Agentic Web MVP Profile 0.3:

- **Neuro SAN manifest and network.** Both sites serve data-only Neuro SAN networks (`clearbill_desk.network.json` and `faircare_tariff.network.json`), `agent-manifest.json`, `links.json`, `.well-known/nsdeploy.json`, `.well-known/agent-card.json`, and `/bridge/action-bridge.html`.
- **Cross-origin peer composition.** When `clearbill_coordinator` needs public CPT reference rates, NCCI bundling rules, or patient billing protections, the runtime stops at a consent dialog. After the visitor approves, the browser fetches `faircare_tariff` over CORS from the second origin, validates its schema, and calls FairCare's public JSON-RPC 2.0 MCP endpoint (`/mcp`).
- **Local `sly_data` isolation and pluggable inference.** The site works with zero API keys in its local deterministic mode and supports visitor-supplied keys (Mozilla Otari, OpenAI, OpenRouter, or local Ollama). Patient identifiers stay in browser-local `sly_data` (deny-by-default across origins) and re-hydrate only inside the browser when exporting the dispute packet after confirmation.

## Architecture

```text
Browser tab (https://clearbill-desk.ricardoramos3110.workers.dev/)
├── clearbill_coordinator (front_man)
│   ├── website_get_bill_workspace        [read]
│   ├── bill_auditor                      [local agent: duplicates, arithmetic, CPT scan]
│   ├── Origin consent gate + sly_data firewall (deny-by-default)
│   │     └── Cross-origin CORS fetch to faircare-reference-peer.ricardoramos3110.workers.dev
│   │           ├── /agent-manifest.json
│   │           ├── /faircare_tariff.network.json (validated and run in caller browser)
│   │           └── POST /mcp (JSON-RPC 2.0: lookup_cpt_rate, check_bundling_rules, get_patient_rights)
│   ├── website_flag_billing_issues       [write: audit table and reference bar chart]
│   ├── dispute_drafter                   [local engine or visitor BYOK router]
│   ├── website_update_dispute_draft      [write]
│   └── website_export_dispute_packet     [irreversible: browser confirmation modal]
```

## Reusable package (`packages/oaw-core/`)

Developers can import these zero-dependency ESM modules in a browser or Node.js:

- **`packages/oaw-core/oaw-validator.js`.** Validates `agent-manifest.json` (`front_man`, `hocon`, `peer_policy`), Neuro SAN `tools[]` definitions (rejects missing references, duplicate names, unresolved HOCON directives, and inline code), JSON Schema action arguments, and section 3.2 peer URLs.
- **`packages/oaw-core/sly-firewall.js`.** Strips PII and PHI into local `sly_data`, filters outbound peer payloads with deny-by-default allowlists, and re-hydrates `[REDACTED_*]` placeholders locally on export.
- **`packages/oaw-core/oaw-runtime.js`.** Runs MVP 0.3 networks in the browser with origin consent gates, confirmation dialogs for `irreversible` site actions, cycle detection, execution budgets, a CORS JSON-RPC 2.0 MCP client, BYOK key isolation, and the 7-check section 6 interoperability self-test suite.

### Run unit tests

```bash
node --test tests/oaw-core.test.mjs
```

### Run locally in a browser

```bash
python3 -m http.server 8080
# Open http://127.0.0.1:8080/
```

## License

MIT. See [LICENSE](./LICENSE).
