/**
 * clearbill-engine.js: ClearBill Desk domain logic and intent-aware zero-key executors.
 *
 * Lives cleanly outside packages/oaw-core/ so oaw-core remains 100% domain-agnostic.
 * Supports both 5-digit CPT and HCPCS Level II codes, regional pricing, NCCI bundling,
 * and savings-by-category breakdowns.
 */

export const BILLING_CODE_RE = /^(?:\d{5}|[A-V]\d{4})$/i;

function safeNonNeg(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function safeQty(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

export function normalizeBillingCode(raw) {
  return String(raw || "").trim().toUpperCase();
}

export function analyzeBillLocally(items = []) {
  const seenKeys = new Map();
  const duplicates = [];
  const mathErrors = [];
  const uniqueCpts = new Set();

  items.forEach((item, idx) => {
    const code = normalizeBillingCode(item.cpt);
    const isValidCode = BILLING_CODE_RE.test(code);
    if (isValidCode) uniqueCpts.add(code);

    const qty = safeQty(item.qty);
    const billed = safeNonNeg(item.billed, 0);
    const unit = safeNonNeg(item.unitPrice, billed);
    if (qty > 1 && Math.abs(qty * unit - billed) > 0.5) {
      mathErrors.push({ index: idx, code, expected: qty * unit, billed });
    }

    const dupKey = `${code}|${item.serviceDate || ""}|${billed.toFixed(2)}`;
    if (isValidCode && billed > 0 && seenKeys.has(dupKey)) {
      duplicates.push({ index: idx, duplicateOf: seenKeys.get(dupKey), code, billed });
    } else if (isValidCode && billed > 0) {
      seenKeys.set(dupKey, idx);
    }
  });

  return { duplicates, mathErrors, uniqueCpts: Array.from(uniqueCpts) };
}

export function extractFairCareData(peerOutcome) {
  const extracted = {
    benchmarks: {},
    unknownCodes: [],
    bundlingRules: [],
    rights: null,
    region: "national",
    regionLabel: "US National Avg",
    regionFactor: 1.0,
    catalogSize: null
  };
  if (!peerOutcome || !Array.isArray(peerOutcome.mcpResults)) return extracted;

  for (const call of peerOutcome.mcpResults) {
    const sc = call?.result?.structuredContent;
    if (!sc || typeof sc !== "object") continue;
    if (sc.benchmarks && typeof sc.benchmarks === "object") {
      Object.assign(extracted.benchmarks, sc.benchmarks);
    }
    if (Array.isArray(sc.unknownCodes)) {
      extracted.unknownCodes.push(...sc.unknownCodes);
    }
    if (sc.region) extracted.region = sc.region;
    if (sc.regionLabel) extracted.regionLabel = sc.regionLabel;
    if (typeof sc.regionFactor === "number") extracted.regionFactor = sc.regionFactor;
    if (typeof sc.catalogSize === "number") extracted.catalogSize = sc.catalogSize;
    if (Array.isArray(sc.conflicts)) {
      extracted.bundlingRules.push(...sc.conflicts);
    }
    if (Array.isArray(sc.protections)) {
      extracted.rights = sc;
    }
  }
  extracted.unknownCodes = Array.from(new Set(extracted.unknownCodes));
  return extracted;
}

export function mergeAuditFindings(items, localFindings, peerData) {
  const benchmarks = peerData?.benchmarks || {};
  const bundlingConflicts = peerData?.bundlingRules || [];
  const dupSet = new Set(localFindings.duplicates.map((d) => d.index));
  const mathMap = new Map(localFindings.mathErrors.map((m) => [m.index, m]));

  let totalBilled = 0;
  let totalBenchmark = 0;
  let potentialSavings = 0;
  let benchmarkedCount = 0;
  let unmatchedCount = 0;
  const savingsByType = {
    duplicate: 0,
    unbundled: 0,
    highMarkup: 0,
    mathError: 0
  };

  const lineFindings = items.map((item, idx) => {
    const code = normalizeBillingCode(item.cpt);
    const billed = safeNonNeg(item.billed, 0);
    const qty = safeQty(item.qty);
    totalBilled += billed;

    const flags = [];
    let fairEstimate = billed;
    let refRate = null;
    let markupRatio = null;

    if (Object.prototype.hasOwnProperty.call(benchmarks, code) && benchmarks[code]) {
      refRate = safeNonNeg(benchmarks[code].fairRate, 0) * qty;
      markupRatio = refRate > 0 ? Number((billed / refRate).toFixed(2)) : null;
      fairEstimate = refRate;
      benchmarkedCount++;
    } else {
      unmatchedCount++;
    }

    const isDup = dupSet.has(idx);
    if (isDup) {
      flags.push({ type: "DUPLICATE", severity: "high", message: "Exact duplicate code, date, and charge detected." });
      fairEstimate = 0;
    }

    const hasMathErr = mathMap.has(idx);
    if (hasMathErr) {
      const m = mathMap.get(idx);
      flags.push({
        type: "MATH_ERROR",
        severity: "high",
        message: `Qty x unit ($${m.expected.toFixed(2)}) does not match billed ($${billed.toFixed(2)}).`
      });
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

    const isHighMarkup = refRate !== null && billed > refRate * 2.0 && !isDup && !bundleHit;
    if (isHighMarkup) {
      flags.push({
        type: "HIGH_MARKUP",
        severity: markupRatio >= 3.5 ? "high" : "medium",
        message: `Billed ${markupRatio}x above FairCare reference ($${refRate.toFixed(2)}).`
      });
    }

    const lineSavings = Math.max(0, billed - fairEstimate);
    if (lineSavings > 0) {
      if (isDup) savingsByType.duplicate += lineSavings;
      else if (bundleHit) savingsByType.unbundled += lineSavings;
      else if (hasMathErr && !isHighMarkup) savingsByType.mathError += lineSavings;
      else savingsByType.highMarkup += lineSavings;
    }

    totalBenchmark += fairEstimate;
    potentialSavings += lineSavings;

    return {
      index: idx,
      cpt: code,
      description: item.description,
      billed,
      referenceRate: refRate,
      inCatalog: refRate !== null,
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
    benchmarkedCount,
    unmatchedCount,
    region: peerData?.region || "national",
    regionLabel: peerData?.regionLabel || "US National Avg",
    regionFactor: peerData?.regionFactor || 1.0,
    catalogSize: peerData?.catalogSize || null,
    savingsByType: {
      duplicate: Number(savingsByType.duplicate.toFixed(2)),
      unbundled: Number(savingsByType.unbundled.toFixed(2)),
      highMarkup: Number(savingsByType.highMarkup.toFixed(2)),
      mathError: Number(savingsByType.mathError.toFixed(2))
    },
    lineFindings,
    bundlingConflicts,
    rights: peerData?.rights || null
  };
}

export function composeDisputeDraft({ query, workspace, mergedAudit, peerOutcome, peerError }) {
  const flagged = mergedAudit.lineFindings.filter((f) => f.flags.length > 0);
  const today = new Date().toISOString().slice(0, 10);
  const regionNote =
    mergedAudit.regionLabel && mergedAudit.region !== "national"
      ? ` (${mergedAudit.regionLabel}, ${mergedAudit.regionFactor.toFixed(2)}x regional factor)`
      : "";

  const summaryParts = [
    `Audited **${mergedAudit.lineFindings.length} line items** totaling **$${mergedAudit.totalBilled.toLocaleString("en-US", { minimumFractionDigits: 2 })}**.`,
    flagged.length > 0
      ? `Flagged **${flagged.length} disputable charges** with estimated savings of **$${mergedAudit.potentialSavings.toLocaleString("en-US", { minimumFractionDigits: 2 })}** (FairCare benchmark${regionNote}: $${mergedAudit.totalBenchmark.toLocaleString("en-US", { minimumFractionDigits: 2 })}).`
      : "No billing anomalies or excess markups exceeded thresholds.",
    peerOutcome
      ? `Benchmarked live across origins via **FairCare Reference Peer** (${mergedAudit.benchmarkedCount}/${mergedAudit.lineFindings.length} codes matched in catalog) with **zero patient PHI transmitted**.`
      : `Cross-origin peer lookup skipped (${peerError || "not requested"}); local duplicate and arithmetic audit completed.`
  ];

  if (query && !/full.*audit|run.*audit/i.test(query)) {
    summaryParts.push(`Focused on your request: "${query}".`);
  }

  const bulletLines = flagged.map((f) => {
    const reasons = f.flags.map((fl) => `[${fl.type}] ${fl.message}`).join(" ");
    return `- Code ${f.cpt} (${f.description}): billed $${f.billed.toFixed(2)}, FairCare reference $${f.fairEstimate.toFixed(2)}, disputed $${f.lineSavings.toFixed(2)}. ${reasons}`;
  });

  const rightsLines = (mergedAudit.rights?.protections || []).map((p) => `- ${p.title}: ${p.detail}`);

  const disputeLetter = [
    `Date: ${today}`,
    `To: Billing and Patient Financial Services, ${workspace.providerName || "Healthcare Provider"}`,
    `From: [REDACTED_PATIENT_NAME]`,
    `Account #: [REDACTED_ACCOUNT_NUMBER] | Insurance Member ID: [REDACTED_MEMBER_ID]`,
    `Service Date: ${workspace.serviceDate || "See statement"}`,
    ``,
    `Subject: Itemized billing audit, error removal, and rate adjustment request`,
    ``,
    `Dear Billing Department,`,
    ``,
    `I am disputing charges on my recent statement totaling $${mergedAudit.totalBilled.toFixed(2)}. A line-by-line review against public Medicare/CMS reference rates${regionNote} and NCCI bundling rules found $${mergedAudit.potentialSavings.toFixed(2)} in duplicate, unbundled, or high-markup charges:`,
    ``,
    ...(bulletLines.length
      ? bulletLines
      : ["- Requesting complete CPT/HCPCS itemized breakdown and medical record review."]),
    ``,
    `Requested actions (within 30 days):`,
    `1. Remove duplicate and NCCI-unbundled line items immediately.`,
    `2. Re-price out-of-range charges to fair Medicare/commercial benchmark rates (target adjusted balance: $${mergedAudit.totalBenchmark.toFixed(2)}).`,
    `3. Pause all collections or credit reporting while this formal dispute is under review.`,
    `4. Provide your hospital Financial Assistance / Charity Care (IRS 501(r)) application if eligible.`,
    ...(rightsLines.length ? ["", "Applicable patient protections:", ...rightsLines] : []),
    ``,
    `Sincerely,`,
    `[REDACTED_PATIENT_NAME]`,
    `Contact: [REDACTED_EMAIL] | [REDACTED_PHONE]`
  ].join("\n");

  return { summary: summaryParts.join(" "), disputeLetter };
}

function detectIntent(queryText) {
  const q = String(queryText || "").trim();
  const lower = q.toLowerCase();
  const mentionedCpts = Array.from(new Set((q.match(/\b(?:\d{5}|[A-V]\d{4})\b/gi) || []).map((c) => c.toUpperCase())));

  if (/\b(clear|reset|wipe|erase)\b/.test(lower) && /\b(workspace|case|bill|vault|all)\b/.test(lower)) {
    return { kind: "clear_workspace", mentionedCpts };
  }
  if (/\b(export|download)\b/.test(lower) && /\b(packet|letter|dispute|file)\b/.test(lower)) {
    return { kind: "export_packet", mentionedCpts };
  }
  if (
    /\b(only|just)\b/.test(lower) &&
    /\b(duplicate|duplicates|math|arithmetic|local)\b/.test(lower) &&
    !/\b(letter|dispute|rate|benchmark|peer|faircare|full)\b/.test(lower)
  ) {
    return { kind: "local_only_check", mentionedCpts };
  }
  if (
    /\b(ncci|bundl|unbundl)\b/.test(lower) &&
    !/\b(full\s+audit|draft|letter|export)\b/.test(lower)
  ) {
    return { kind: "ncci_focus", mentionedCpts };
  }
  if (
    /\b(right|rights|501\(r\)|no surprises|charity|protection|law|statute|fdcpa|debt)\b/.test(lower) &&
    !/\b(full\s+audit|draft|letter)\b/.test(lower)
  ) {
    return { kind: "rights_focus", mentionedCpts };
  }
  if (mentionedCpts.length > 0 && !/\b(full\s+audit|draft|letter)\b/.test(lower)) {
    return { kind: "cpt_focus", mentionedCpts };
  }
  return { kind: "full_audit", mentionedCpts };
}

export function registerClearBillLocalExecutors(runtime, controller) {
  // Specialist 1: Deterministic local duplicate & arithmetic auditor
  runtime.registerLocalExecutor("bill_auditor", async (input) => {
    const items = Array.isArray(input) ? input : Array.isArray(input?.items) ? input.items : [];
    const findings = analyzeBillLocally(items);
    return {
      ...findings,
      text: `Found ${findings.duplicates.length} duplicate(s) and ${findings.mathErrors.length} math mismatch(es) across ${findings.uniqueCpts.length} CPT/HCPCS code(s).`,
      traceDetail: `Found ${findings.duplicates.length} duplicates, ${findings.mathErrors.length} math mismatches across ${findings.uniqueCpts.length} CPT/HCPCS codes.`
    };
  });

  // Specialist 2: Formal itemized dispute letter drafter
  runtime.registerLocalExecutor("dispute_drafter", async (input) => {
    const out = composeDisputeDraft(input || {});
    return {
      ...out,
      text: out.summary,
      traceDetail: `Drafted ${out.disputeLetter.split("\n").length}-line itemized dispute letter with local sly_data placeholders.`
    };
  });

  // Front coordinator: Intent-aware multi-agent orchestrator (zero-key mode)
  runtime.registerLocalExecutor("clearbill_coordinator", async (userQuery, api) => {
    const intent = detectIntent(userQuery);

    // Intent A: Clear workspace (triggers real HITL confirmation modal)
    if (intent.kind === "clear_workspace") {
      const receipt = await api.invokeSiteAction("clear_case_workspace", {});
      const msg =
        receipt.status === "cancelled"
          ? "Workspace clear was **cancelled** at the confirmation dialog. Your bill items and local `sly_data` remain untouched."
          : receipt.ok
            ? "Workspace and local `sly_data` vault were **cleared** after your confirmation."
            : `Could not clear workspace: ${receipt.reason}`;
      controller?.renderSummary?.(msg);
      return { text: msg, summary: msg, traceDetail: `Handled clear_workspace intent (${receipt.status}).` };
    }

    // Intent B: Export finalized dispute packet (triggers real HITL confirmation modal)
    if (intent.kind === "export_packet") {
      const receipt = await api.invokeSiteAction("export_dispute_packet", { includeLocalPii: true });
      const msg =
        receipt.status === "cancelled"
          ? "Export was **cancelled** at the confirmation dialog."
          : receipt.ok
            ? "Exported your finalized dispute packet locally with `sly_data` re-hydrated in the browser."
            : `Export refused: ${receipt.reason}`;
      controller?.renderSummary?.(msg);
      return { text: msg, summary: msg, traceDetail: `Handled export_packet intent (${receipt.status}).` };
    }

    // Step 1: Grounded read of local bill workspace
    const workspaceReceipt = await api.invokeSiteAction("get_bill_workspace", {});
    if (!workspaceReceipt.ok) {
      throw new Error(workspaceReceipt.reason || "Failed to read bill workspace.");
    }
    const workspace = workspaceReceipt.result;

    if (!workspace.items || workspace.items.length === 0) {
      const emptyMsg = "No bill items are loaded yet. Pick a sample statement, paste text, or upload a PDF bill first.";
      controller?.renderSummary?.(emptyMsg);
      return { text: emptyMsg, summary: emptyMsg, traceDetail: "Workspace empty." };
    }

    // Step 2: Internal specialist agent `bill_auditor`
    const auditorOut = await api.callSubagent("bill_auditor", { items: workspace.items });
    const localFindings = auditorOut.data;

    // Intent C: Local-only duplicates/math check (no cross-origin call, keeps existing letter intact)
    if (intent.kind === "local_only_check") {
      const dupText = localFindings.duplicates.length
        ? localFindings.duplicates
            .map((d) => `Code ${d.code} ($${d.billed.toFixed(2)}) duplicates line #${d.duplicateOf + 1}`)
            .join("; ")
        : "no exact duplicate lines";
      const mathText = localFindings.mathErrors.length
        ? localFindings.mathErrors
            .map((m) => `Code ${m.code} billed $${m.billed.toFixed(2)} instead of $${m.expected.toFixed(2)}`)
            .join("; ")
        : "no quantity-times-unit arithmetic errors";
      const msg = `Local-only check complete (zero external calls): found **${localFindings.duplicates.length} duplicate(s)** (${dupText}) and **${localFindings.mathErrors.length} math mismatch(es)** (${mathText}).`;
      controller?.renderSummary?.(msg);
      return { text: msg, summary: msg, localFindings, traceDetail: "Completed local-only duplicate and math check." };
    }

    // Step 3: Cross-origin peer composition via oaw-core's generic invokePeerNetwork
    let peerOutcome = null;
    let peerError = null;
    const frontDef = api.network.tools.find((t) => t.name === "clearbill_coordinator");
    const peerRef = (frontDef?.tools || []).find(
      (t) => typeof t === "string" && (/^https?:\/\//.test(t) || t === "faircare_tariff")
    );

    const cptsToQuery =
      intent.kind === "cpt_focus" && intent.mentionedCpts.length > 0
        ? intent.mentionedCpts
        : localFindings.uniqueCpts;
    const region = workspace.region || api.firewall?.getPrivateSnapshot?.()?.region || "national";

    if (peerRef && (cptsToQuery.length > 0 || intent.kind === "rights_focus")) {
      try {
        const allowList = api.network.sly_data_policy?.destination_allow?.faircare_tariff || ["locale", "currency", "region"];
        const peerPrompt =
          intent.kind === "rights_focus"
            ? `Patient billing protections for ${workspace.facilityType || "hospital"} statement: ${userQuery}`
            : `Benchmark CPT/HCPCS codes [${cptsToQuery.join(", ")}] for region ${region} (${workspace.facilityType || "hospital"} bill) and check NCCI unbundling and patient protections.`;
        peerOutcome = await api.invokePeerNetwork(peerRef, peerPrompt, { allowSlyKeys: allowList });
      } catch (err) {
        peerError = err.message;
        api.emitTrace({
          agent: "faircare_tariff",
          kind: "peer",
          origin: "external",
          status: "skipped",
          detail: err.message
        });
      }
    }

    const peerData = extractFairCareData(peerOutcome);

    // Focused answers (NCCI / specific CPT/HCPCS / patient rights) without clobbering an existing letter
    if (intent.kind === "ncci_focus") {
      const conflicts = peerData.bundlingRules || [];
      const msg = conflicts.length
        ? `**NCCI bundling alerts (${conflicts.length}):** ` +
          conflicts.map((c) => `Code **${c.secondaryCode}** is bundled under **${c.primaryCode}** (${c.reason})`).join(" | ")
        : peerError
          ? `Could not check NCCI bundling rules against FairCare Peer (${peerError}).`
          : `No NCCI bundling conflicts detected across codes [${localFindings.uniqueCpts.join(", ")}].`;
      controller?.renderSummary?.(msg);
      return { text: msg, summary: msg, peerOutcome, traceDetail: `Returned ${conflicts.length} NCCI bundling alert(s).` };
    }

    if (intent.kind === "rights_focus") {
      const prots = peerData.rights?.protections || [];
      const msg = prots.length
        ? `**Applicable patient protections (${prots.length}):** ` +
          prots.map((p) => `**${p.title}** (${p.detail})`).join(" | ")
        : peerError
          ? `Could not fetch patient protections from FairCare Peer (${peerError}).`
          : "No statutory protections returned.";
      controller?.renderSummary?.(msg);
      return { text: msg, summary: msg, peerOutcome, traceDetail: `Returned ${prots.length} statutory protection(s).` };
    }

    if (intent.kind === "cpt_focus") {
      const lines = intent.mentionedCpts.map((code) => {
        const ref = peerData.benchmarks[code];
        const billedLines = workspace.items.filter((it) => normalizeBillingCode(it.cpt) === code);
        const billedDesc = billedLines.length
          ? `billed $${billedLines.reduce((s, it) => s + Number(it.billed || 0), 0).toFixed(2)} (${billedLines.length} line(s))`
          : "not on current statement";
        const refDesc = ref
          ? `FairCare reference $${ref.fairRate.toFixed(2)} (${peerData.regionLabel}, Medicare ~$${ref.medicareRate.toFixed(2)}, ${ref.name})`
          : peerError
            ? `peer skipped (${peerError})`
            : "no benchmark in FairCare catalog";
        const bundle = (peerData.bundlingRules || []).find((c) => c.secondaryCode === code);
        const bundleDesc = bundle ? ` [NCCI UNBUNDLED with ${bundle.primaryCode}]` : "";
        return `**Code ${code}**: ${billedDesc}; ${refDesc}${bundleDesc}`;
      });
      const msg = lines.join(" | ");
      controller?.renderSummary?.(msg);
      return { text: msg, summary: msg, peerOutcome, traceDetail: `Answered lookup for ${intent.mentionedCpts.join(", ")}.` };
    }

    // Step 4: Full audit merge + write grounded flags back into the page via site action
    const mergedAudit = mergeAuditFindings(workspace.items, localFindings, peerData);
    await api.invokeSiteAction("flag_billing_issues", {
      findings: mergedAudit.lineFindings,
      totalBilled: mergedAudit.totalBilled,
      totalBenchmark: mergedAudit.totalBenchmark,
      potentialSavings: mergedAudit.potentialSavings,
      regionLabel: mergedAudit.regionLabel,
      savingsByType: mergedAudit.savingsByType,
      benchmarkedCount: mergedAudit.benchmarkedCount,
      catalogSize: mergedAudit.catalogSize
    });

    // Step 5: Specialist agent `dispute_drafter`
    const drafterOut = await api.callSubagent("dispute_drafter", {
      query: userQuery,
      workspace,
      mergedAudit,
      peerOutcome,
      peerError
    });

    await api.invokeSiteAction("update_dispute_draft", {
      letterText: drafterOut.data.disputeLetter,
      summary: drafterOut.data.summary,
      potentialSavings: mergedAudit.potentialSavings
    });

    return {
      text: drafterOut.data.summary,
      summary: drafterOut.data.summary,
      letterDraft: drafterOut.data.disputeLetter,
      audit: mergedAudit,
      peerOutcome,
      peerError,
      traceDetail: `Audited ${workspace.items.length} lines (${mergedAudit.regionLabel}); $${mergedAudit.potentialSavings.toFixed(2)} disputable.`
    };
  });
}
