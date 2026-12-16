/**
 * site-actions.js — Registers ClearBill Desk's local site actions with the OAW MVP 0.3 runtime.
 * Follows the exact registerActions(actions) pattern of Cognizant AI Lab's nsDeploy examples.
 *
 * Notice effect classifications:
 * - read: get_bill_workspace
 * - write: flag_billing_issues, update_dispute_draft
 * - irreversible (runtime-owned HITL confirm required): export_dispute_packet, clear_case_workspace
 */

export function registerActions(actions, controller) {
  actions.register({
    name: "get_bill_workspace",
    description:
      "Reads the current sanitized itemized medical bill lines (CPT/HCPCS codes, descriptions, quantities, billed amounts), US pricing region, and facility metadata. Patient PII/PHI stays in local sly_data and is NOT returned here.",
    effect: "read",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    },
    execute: () => controller.getSanitizedWorkspace()
  });

  actions.register({
    name: "flag_billing_issues",
    description:
      "Writes verified line-by-line audit findings, FairCare reference benchmarks, and potential savings directly into the ClearBill Desk audit table and CRUSE savings chart.",
    effect: "write",
    inputSchema: {
      type: "object",
      required: ["findings", "totalBilled", "totalBenchmark", "potentialSavings"],
      properties: {
        findings: {
          type: "array",
          description: "Per-line verified findings (one entry per bill line in order, or matched by CPT code).",
          items: {
            type: "object",
            properties: {
              cpt: { type: "string" },
              description: { type: "string" },
              billed: { type: "number" },
              referenceRate: { type: ["number", "null"] },
              inCatalog: { type: "boolean" },
              fairEstimate: { type: "number" },
              lineSavings: { type: "number" },
              flags: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    type: { type: "string" },
                    severity: { type: "string", enum: ["high", "medium", "low"] },
                    message: { type: "string" }
                  }
                }
              }
            }
          }
        },
        totalBilled: { type: "number" },
        totalBenchmark: { type: "number" },
        potentialSavings: { type: "number" },
        regionLabel: { type: "string" },
        benchmarkedCount: { type: "number" },
        catalogSize: { type: ["number", "null"] },
        savingsByType: { type: "object" }
      }
    },
    execute: (args) => controller.applyAuditFindings(args)
  });

  actions.register({
    name: "update_dispute_draft",
    description:
      "Updates the visible Dispute Letter Studio with a grounded summary and itemized dispute letter draft (containing [REDACTED_*] tokens until locally re-hydrated for export).",
    effect: "write",
    inputSchema: {
      type: "object",
      required: ["letterText", "summary"],
      properties: {
        letterText: { type: "string" },
        summary: { type: "string" },
        potentialSavings: { type: "number" }
      }
    },
    execute: (args) => controller.updateDisputeDraft(args)
  });

  actions.register({
    name: "export_dispute_packet",
    description:
      "Re-hydrates local patient sly_data strictly in the browser and downloads a finalized dispute packet (.txt + JSON audit receipt). Marked irreversible so the browser runtime enforces explicit human confirmation.",
    effect: "irreversible",
    inputSchema: {
      type: "object",
      required: ["includeLocalPii"],
      additionalProperties: false,
      properties: {
        includeLocalPii: {
          type: "boolean",
          description: "Whether to fill [REDACTED_*] placeholders from browser-local sly_data in the downloaded file."
        }
      }
    },
    execute: (args) => controller.exportDisputePacket(args)
  });

  actions.register({
    name: "clear_case_workspace",
    description:
      "Permanently clears the active bill items, local sly_data vault, audit findings, and dispute letter in this browser tab. Marked irreversible and requires explicit confirmation.",
    effect: "irreversible",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    },
    execute: () => controller.clearWorkspace()
  });
}
