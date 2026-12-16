import { OpenAgenticRuntime } from "./packages/oaw-core/oaw-runtime.js?v=4";
import { SlyDataFirewall } from "./packages/oaw-core/sly-firewall.js?v=4";
import { registerActions } from "./site-actions.js?v=4";
import { registerClearBillLocalExecutors } from "./clearbill-engine.js?v=4";
import {
  extractTextFromPdfBytes,
  parseBillText,
  generateSampleHospitalBillPdfBytes
} from "./bill-parser.js?v=4";
import { SAMPLE_BILLS } from "./sample-bills.js";

const $ = (id) => document.getElementById(id);

const fmtMoney = (n) =>
  typeof n === "number" && !Number.isNaN(n)
    ? `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : "--";

class ClearBillController {
  constructor() {
    this.firewall = new SlyDataFirewall();
    this.state = {
      sampleId: "er_chest_pain",
      providerName: "",
      facilityType: "",
      serviceDate: "",
      items: [],
      excludedIndices: new Set(),
      findings: null,
      totalBilled: 0,
      totalBenchmark: null,
      potentialSavings: null,
      letterTemplate: "",
      summary: ""
    };

    this.runtime = new OpenAgenticRuntime({
      manifestUrl: "./agent-manifest.json",
      linksUrl: "./links.json",
      firewall: this.firewall,
      onTrace: (ev) => {
        this.appendTraceItem(ev);
        this.updatePipelineFromTrace(ev);
      },
      onConsentRequired: (req) => this.promptOriginConsent(req),
      onActionConfirm: (req) => this.promptActionConfirm(req)
    });

    registerActions(this.runtime.getActionRegistryFacade(), this);
    registerClearBillLocalExecutors(this.runtime, this);
    this._lastInspectedPeerUrl = null;
  }

  async boot() {
    this.bindTabs();
    this.renderSampleButtons();
    this.bindInputs();
    this.bindPasteModal();
    this.bindBYOKControls();
    this.bindConformanceLab();
    this.loadSample("er_chest_pain");

    try {
      await this.runtime.init();
      this.syncBYOKUI();
    } catch (err) {
      this.showToast(`Runtime init error: ${err.message}`);
    }
  }

  // ---------- Pipeline Stepper Visual Sync ----------
  resetPipeline() {
    document.querySelectorAll("#agentPipeline .pipe-step").forEach((el) => {
      el.classList.remove("running", "done", "skipped");
    });
  }

  setPipelineStep(stepKey, state) {
    const el = document.querySelector(`#agentPipeline .pipe-step[data-step="${stepKey}"]`);
    if (!el) return;
    el.classList.remove("running", "done", "skipped");
    if (state) el.classList.add(state);
  }

  updatePipelineFromTrace(ev) {
    const name = String(ev.agent || "");
    const status = String(ev.status || "");
    const done = status === "succeeded" || status === "done";
    const running = status === "running" || status === "loading" || status === "started";

    if (name === "website_get_bill_workspace") {
      this.setPipelineStep("read", done ? "done" : "running");
    } else if (name === "bill_auditor") {
      this.setPipelineStep("auditor", done ? "done" : "running");
    } else if (name.includes("faircare") || name.startsWith("mcp:")) {
      if (status === "skipped") this.setPipelineStep("peer", "skipped");
      else this.setPipelineStep("peer", done ? "done" : running ? "running" : "done");
    } else if (name === "dispute_drafter" || name === "website_update_dispute_draft") {
      this.setPipelineStep("drafter", done ? "done" : "running");
    }
  }

  // ---------- Site Action Handlers (called by OAW Runtime) ----------
  getSanitizedWorkspace() {
    return {
      providerName: this.state.providerName,
      facilityType: this.state.facilityType,
      serviceDate: this.state.serviceDate,
      items: this.state.items.map((it) => ({
        cpt: it.cpt,
        description: it.description,
        qty: it.qty,
        unitPrice: it.unitPrice,
        billed: it.billed,
        serviceDate: it.serviceDate
      })),
      summary: `Loaded ${this.state.items.length} sanitized CPT lines (zero PHI).`
    };
  }

  _normalizeFlags(rawFlags, fallbackIssue) {
    const out = [];
    if (Array.isArray(rawFlags)) {
      for (const fl of rawFlags) {
        if (typeof fl === "string" && fl.trim()) {
          out.push({ type: "ISSUE", severity: "medium", message: fl.trim() });
        } else if (fl && typeof fl === "object") {
          const msg = String(fl.message || fl.detail || fl.reason || fl.description || "").trim();
          const type = String(fl.type || fl.code || "ISSUE").trim();
          const sev = ["high", "medium", "low"].includes(String(fl.severity || "").toLowerCase())
            ? String(fl.severity).toLowerCase()
            : "medium";
          if (msg || type) {
            out.push({ type, severity: sev, message: msg || type });
          }
        }
      }
    } else if (typeof rawFlags === "string" && rawFlags.trim()) {
      out.push({ type: "ISSUE", severity: "medium", message: rawFlags.trim() });
    }
    if (out.length === 0 && typeof fallbackIssue === "string" && fallbackIssue.trim()) {
      out.push({ type: "ISSUE", severity: "medium", message: fallbackIssue.trim() });
    }
    return out;
  }

  _normalizeAuditFindings(rawFindings) {
    const list = Array.isArray(rawFindings) ? rawFindings : [];
    const items = this.state.items || [];

    if (items.length === 0) {
      return list.map((f) => {
        const billed = Number(f?.billed ?? 0) || 0;
        const fairRaw = f?.fairEstimate ?? f?.benchmark ?? f?.referenceRate;
        const fairEstimate = Number.isFinite(Number(fairRaw)) ? Number(fairRaw) : billed;
        const lineSavings = Number.isFinite(Number(f?.lineSavings ?? f?.disputable))
          ? Math.max(0, Number(f.lineSavings ?? f.disputable))
          : Math.max(0, Number((billed - fairEstimate).toFixed(2)));
        return {
          cpt: String(f?.cpt || "00000"),
          description: String(f?.description || ""),
          billed,
          referenceRate: f?.referenceRate !== undefined ? f.referenceRate : (Number.isFinite(Number(fairRaw)) ? Number(fairRaw) : null),
          fairEstimate,
          lineSavings,
          flags: this._normalizeFlags(f?.flags, f?.issue || f?.reason)
        };
      });
    }

    const used = new Set();
    return items.map((item, idx) => {
      let match = null;
      if (list.length === items.length && list[idx] && (!list[idx].cpt || String(list[idx].cpt) === String(item.cpt))) {
        match = list[idx];
        used.add(idx);
      } else {
        const foundIdx = list.findIndex((f, i) => !used.has(i) && f && String(f.cpt || "").trim() === String(item.cpt).trim());
        if (foundIdx >= 0) {
          match = list[foundIdx];
          used.add(foundIdx);
        }
      }
      const billed = Number(match?.billed ?? item.billed ?? 0) || 0;
      const fairRaw = match?.fairEstimate ?? match?.benchmark ?? match?.referenceRate;
      const hasFair = fairRaw !== null && fairRaw !== undefined && Number.isFinite(Number(fairRaw));
      const flags = this._normalizeFlags(match?.flags, match?.issue || match?.reason);
      let fairEstimate = hasFair ? Number(fairRaw) : billed;
      let lineSavings = Number.isFinite(Number(match?.lineSavings ?? match?.disputable))
        ? Math.max(0, Number(match.lineSavings ?? match.disputable))
        : Math.max(0, Number((billed - fairEstimate).toFixed(2)));
      if (!hasFair && lineSavings > 0) {
        fairEstimate = Math.max(0, Number((billed - lineSavings).toFixed(2)));
      }
      return {
        cpt: String(item.cpt),
        description: String(item.description || match?.description || ""),
        billed,
        referenceRate: match?.referenceRate !== undefined ? match.referenceRate : (hasFair ? Number(fairRaw) : null),
        fairEstimate,
        lineSavings,
        flags
      };
    });
  }

  applyAuditFindings({ findings, totalBilled, totalBenchmark, potentialSavings }) {
    const normalized = this._normalizeAuditFindings(findings);
    const computedBilled = Number(normalized.reduce((s, f) => s + Number(f.billed || 0), 0).toFixed(2));
    const computedBenchmark = Number(normalized.reduce((s, f) => s + Number(f.fairEstimate ?? f.billed ?? 0), 0).toFixed(2));
    const computedSavings = Number(normalized.reduce((s, f) => s + Number(f.lineSavings || 0), 0).toFixed(2));

    this.state.findings = normalized;
    this.state.excludedIndices.clear();
    this.state.totalBilled = Number.isFinite(Number(totalBilled)) && Number(totalBilled) > 0 ? Number(totalBilled) : computedBilled;
    this.state.totalBenchmark = Number.isFinite(Number(totalBenchmark)) ? Number(totalBenchmark) : computedBenchmark;
    this.state.potentialSavings = Number.isFinite(Number(potentialSavings)) ? Number(potentialSavings) : computedSavings;
    this.renderTable();
    this.renderKPIs();
    this.renderCRUSEChart();
    this.renderPrivacyDiff();
    return {
      ok: true,
      summary: `Flagged ${normalized.filter((f) => f.flags.length > 0).length} lines; potential savings ${fmtMoney(this.state.potentialSavings)}.`
    };
  }

  updateDisputeDraft({ letterText, summary }) {
    this.state.letterTemplate = letterText;
    this.state.summary = summary;
    this.renderSummary(summary);
    this.renderLetterBox();
    return { ok: true, summary: "Dispute letter draft updated in browser." };
  }

  exportDisputePacket({ includeLocalPii }) {
    const content = includeLocalPii
      ? this.firewall.rehydrateLocally(this.state.letterTemplate)
      : this.state.letterTemplate;

    if (!content.trim()) {
      return { ok: false, reason: "No dispute letter drafted yet. Run an audit first." };
    }

    const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `clearbill-dispute-packet-${new Date().toISOString().slice(0, 10)}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);

    this.showToast("Exported finalized dispute packet locally.");
    return {
      ok: true,
      exportedAt: new Date().toISOString(),
      includeLocalPii,
      summary: "Downloaded dispute packet locally (zero server upload)."
    };
  }

  clearWorkspace() {
    this.firewall.clear();
    this.state.providerName = "";
    this.state.items = [];
    this.state.excludedIndices.clear();
    this.state.findings = null;
    this.state.totalBilled = 0;
    this.state.totalBenchmark = null;
    this.state.potentialSavings = null;
    this.state.letterTemplate = "";
    this.state.summary = "Workspace cleared. Load a sample statement, paste a raw bill, or add CPT items.";

    this.resetPipeline();
    $("providerInput").value = "";
    $("patientNameInput").value = "";
    $("memberIdInput").value = "";
    this.renderTable();
    this.renderKPIs();
    this.renderCRUSEChart();
    this.renderSummary(this.state.summary);
    this.renderLetterBox();
    this.renderPrivacyDiff();
    this.showToast("Workspace and local sly_data vault cleared.");
    return { ok: true, summary: "Cleared all bill items and local sly_data." };
  }

  // ---------- Sample Loading & Recalculation ----------
  loadSample(sampleId) {
    const sample = SAMPLE_BILLS[sampleId];
    if (!sample) return;
    this.state.sampleId = sampleId;
    this.state.providerName = sample.providerName;
    this.state.facilityType = sample.facilityType;
    this.state.serviceDate = sample.serviceDate;
    this.state.items = sample.items.map((it) => ({ ...it }));
    this.state.excludedIndices.clear();
    this.state.findings = null;
    this.state.totalBilled = sample.items.reduce((acc, it) => acc + Number(it.billed || 0), 0);
    this.state.totalBenchmark = null;
    this.state.potentialSavings = null;
    this.state.letterTemplate = "";
    this.state.summary = `Loaded **${sample.label}**. Select **Run audit** to check duplicates locally and request consent to query FairCare Reference Peer.`;

    this.resetPipeline();
    this.firewall.clear();
    this.firewall.setPrivateFields(sample.privatePatient);

    $("providerInput").value = sample.providerName;
    $("patientNameInput").value = sample.privatePatient.patient_name;
    $("memberIdInput").value = sample.privatePatient.member_id;

    document.querySelectorAll("#sampleButtons .chip").forEach((b) => {
      b.classList.toggle("active", b.dataset.sample === sampleId);
    });

    this.renderTable();
    this.renderKPIs();
    this.renderCRUSEChart();
    this.renderSummary(this.state.summary);
    this.renderLetterBox();
    this.renderPrivacyDiff();
  }

  recalculateActiveSavings() {
    if (!this.state.findings) return;
    let savings = 0;
    let benchmark = 0;
    this.state.findings.forEach((f, idx) => {
      if (this.state.excludedIndices.has(idx)) {
        benchmark += f.billed;
      } else {
        benchmark += f.fairEstimate;
        savings += f.lineSavings;
      }
    });
    this.state.totalBenchmark = Number(benchmark.toFixed(2));
    this.state.potentialSavings = Number(savings.toFixed(2));
    this.renderKPIs();
    $("chartBadge").textContent = `Savings: ${fmtMoney(this.state.potentialSavings)}`;
  }

  renderSampleButtons() {
    const container = $("sampleButtons");
    container.innerHTML = "";
    Object.values(SAMPLE_BILLS).forEach((s) => {
      const btn = document.createElement("button");
      btn.className = "btn chip";
      btn.dataset.sample = s.id;
      btn.textContent = s.label;
      btn.addEventListener("click", () => this.loadSample(s.id));
      container.appendChild(btn);
    });
  }

  renderKPIs() {
    const billed = this.state.items.reduce((acc, it) => acc + Number(it.billed || 0), 0);
    $("kpiBilled").textContent = fmtMoney(billed);
    $("kpiLineCount").textContent = `${this.state.items.length} CPT lines`;

    const pctEl = $("kpiSavingsPct");
    if (this.state.totalBenchmark !== null) {
      $("kpiBenchmark").textContent = fmtMoney(this.state.totalBenchmark);
      $("kpiPeerStatus").textContent = "Benchmarked via FairCare Peer";
      $("kpiSavings").textContent = fmtMoney(this.state.potentialSavings);
      const pct = billed > 0 ? Math.round((this.state.potentialSavings / billed) * 100) : 0;
      pctEl.textContent = `${pct}% off`;
      pctEl.style.display = pct > 0 ? "inline-flex" : "none";

      const activeFlags = (this.state.findings || []).filter(
        (f, idx) => f.flags.length > 0 && !this.state.excludedIndices.has(idx)
      ).length;
      $("kpiFlagCount").textContent = `${activeFlags} active disputed line${activeFlags === 1 ? "" : "s"}`;
    } else {
      $("kpiBenchmark").textContent = "--";
      $("kpiPeerStatus").textContent = "Run audit to fetch rates";
      $("kpiSavings").textContent = "--";
      pctEl.style.display = "none";
      $("kpiFlagCount").textContent = "Duplicates, unbundling, and markups";
    }

    const privateKeys = Object.keys(this.firewall.getPrivateSnapshot()).filter(
      (k) => !["locale", "currency"].includes(k)
    );
    $("kpiPrivateCount").textContent = `${privateKeys.length} fields`;
  }

  renderTable() {
    const tbody = $("billTableBody");
    tbody.innerHTML = "";

    if (this.state.items.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 7;
      td.className = "muted";
      td.textContent = "No line items in workspace. Load a sample statement, paste a raw bill, or add a CPT charge below.";
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    this.state.items.forEach((item, idx) => {
      const finding = this.state.findings?.[idx];
      const hasFlags = finding && finding.flags.length > 0;
      const excluded = this.state.excludedIndices.has(idx);
      const tr = document.createElement("tr");
      if (hasFlags && !excluded) tr.className = "flagged-row";
      if (excluded) tr.classList.add("excluded-row");

      const tdCheck = document.createElement("td");
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = !excluded;
      cb.title = "Include this charge in dispute calculations";
      cb.addEventListener("change", () => {
        if (cb.checked) this.state.excludedIndices.delete(idx);
        else this.state.excludedIndices.add(idx);
        this.recalculateActiveSavings();
        this.renderTable();
      });
      tdCheck.appendChild(cb);

      const tdCpt = document.createElement("td");
      const badge = document.createElement("span");
      badge.className = "cpt-badge";
      badge.textContent = item.cpt;
      tdCpt.appendChild(badge);

      const tdDesc = document.createElement("td");
      const descText = document.createElement("div");
      descText.style.fontWeight = "600";
      descText.textContent = item.description;
      tdDesc.appendChild(descText);

      if (hasFlags) {
        const flagLabels = {
          HIGH_MARKUP: "High markup",
          DUPLICATE: "Duplicate charge",
          UNBUNDLED: "NCCI unbundled",
          ARITHMETIC: "Math error",
          ISSUE: "Billing note"
        };
        const flagList = document.createElement("div");
        flagList.className = "flag-list";
        finding.flags.forEach((fl) => {
          const span = document.createElement("span");
          span.className = `flag-tag ${fl.severity}`;
          const kind = document.createElement("span");
          kind.className = "flag-kind";
          kind.textContent = flagLabels[fl.type] || String(fl.type || "Review").replace(/_/g, " ");
          const sep = document.createElement("span");
          sep.className = "flag-sep";
          sep.textContent = "·";
          const msg = document.createElement("span");
          const cleanMsg = String(fl.message || "")
            .replace(/^NCCI bundling alert:\s*/i, "")
            .replace(/^Exact duplicate\s*/i, "Duplicate ")
            .replace(/\s*\(Routine venipuncture[\s\S]*\)\.?$/i, " (routinely bundled into lab panel).");
          msg.textContent = cleanMsg;
          span.append(kind, sep, msg);
          flagList.appendChild(span);
        });
        tdDesc.appendChild(flagList);
      }

      const tdQty = document.createElement("td");
      tdQty.className = "num";
      tdQty.textContent = String(item.qty || 1);

      const tdBilled = document.createElement("td");
      tdBilled.className = "num";
      tdBilled.textContent = fmtMoney(Number(item.billed));

      const tdRef = document.createElement("td");
      tdRef.className = "num";
      tdRef.textContent = finding && finding.referenceRate !== null ? fmtMoney(finding.fairEstimate) : "--";

      const tdSave = document.createElement("td");
      tdSave.className = "num";
      if (finding && finding.lineSavings > 0 && !excluded) {
        tdSave.style.color = "#0d6846";
        tdSave.style.fontWeight = "600";
        tdSave.textContent = `-${fmtMoney(finding.lineSavings)}`;
      } else {
        tdSave.textContent = "--";
      }

      tr.append(tdCheck, tdCpt, tdDesc, tdQty, tdBilled, tdRef, tdSave);
      tbody.appendChild(tr);
    });
  }

  renderCRUSEChart() {
    const chart = $("cruseChart");
    chart.innerHTML = "";
    const findings = this.state.findings;
    if (!findings || findings.length === 0) {
      $("chartBadge").textContent = "Ready";
      const p = document.createElement("p");
      p.className = "muted";
      p.textContent = "Run the audit to compare each CPT line against public reference rates.";
      chart.appendChild(p);
      return;
    }

    $("chartBadge").textContent = `Savings: ${fmtMoney(this.state.potentialSavings)}`;
    const maxVal = Math.max(...findings.map((f) => Math.max(f.billed, f.fairEstimate || 0)), 1);

    findings.forEach((f) => {
      const row = document.createElement("div");
      row.className = "chart-row";

      const code = document.createElement("div");
      code.className = "mono";
      code.style.fontWeight = "700";
      code.textContent = `CPT ${f.cpt}`;

      const track = document.createElement("div");
      track.className = "bar-track";

      const barBilled = document.createElement("div");
      barBilled.className = "bar-billed";
      barBilled.style.width = `${Math.max(4, Math.round((f.billed / maxVal) * 100))}%`;
      barBilled.title = `Billed: ${fmtMoney(f.billed)}`;

      const barFair = document.createElement("div");
      barFair.className = "bar-fair";
      barFair.style.width = `${Math.max(2, Math.round(((f.fairEstimate || 0) / maxVal) * 100))}%`;
      barFair.title = `FairCare Reference: ${fmtMoney(f.fairEstimate)}`;

      track.append(barBilled, barFair);

      const vals = document.createElement("div");
      vals.className = "num";
      vals.style.fontSize = "11px";
      vals.textContent = `${fmtMoney(f.billed)} vs. ${fmtMoney(f.fairEstimate)}`;

      row.append(code, track, vals);
      chart.appendChild(row);
    });
  }

  renderSummary(text) {
    const box = $("agentSummaryBox");
    box.innerHTML = "";
    const parts = String(text || "").split(/(\*\*[^*]+\*\*)/g);
    parts.forEach((p) => {
      if (p.startsWith("**") && p.endsWith("**")) {
        const strong = document.createElement("strong");
        strong.textContent = p.slice(2, -2);
        box.appendChild(strong);
      } else {
        box.appendChild(document.createTextNode(p.replace(/<\/?strong>/g, "")));
      }
    });
  }

  renderLetterBox() {
    const showLocal = $("rehydrateToggle").checked;
    const raw = this.state.letterTemplate || "";
    $("disputeLetterArea").value = showLocal ? this.firewall.rehydrateLocally(raw) : raw;
  }

  renderPrivacyDiff() {
    $("slyVaultPre").textContent = JSON.stringify(this.firewall.getPrivateSnapshot(), null, 2);
    const log = this.firewall.getAuditLog();
    $("slyBoundaryPre").textContent = log.length
      ? JSON.stringify(log, null, 2)
      : "No cross-origin transfers yet. Run an audit to inspect live boundary filtering.";
  }

  appendTraceItem(ev) {
    const list = $("traceList");
    if (list.querySelector("p.muted")) list.innerHTML = "";

    const item = document.createElement("div");
    item.className = `trace-item ${ev.kind || "agent"}`;

    const top = document.createElement("div");
    top.className = "trace-top";

    const left = document.createElement("strong");
    left.className = "mono";
    left.textContent = `${ev.agent} [${ev.status}]`;

    const right = document.createElement("span");
    right.className = "status-tag neutral";
    right.textContent = ev.origin || this.runtime.origin;

    top.append(left, right);

    const detail = document.createElement("div");
    detail.style.color = "#334155";
    detail.textContent = ev.detail;

    item.append(top, detail);
    list.appendChild(item);
    list.scrollTop = list.scrollHeight;
  }

  // ---------- Import PDF/CSV/Text Modal + Automatic Local PHI Scrubber ----------
  bindPasteModal() {
    const modal = $("pasteModal");
    const dropzone = $("pdfDropzone");
    const fileInput = $("billFileInput");
    const dropStatus = $("dropzoneStatus");

    const loadParsedResult = (parsed, sourceLabel) => {
      if (!parsed.items || parsed.items.length === 0) {
        this.showToast("No CPT + price lines found. Include a 5-digit CPT code and dollar amount per line.");
        return false;
      }

      this.state.providerName = parsed.providerName || sourceLabel || "Uploaded Medical Statement";
      this.state.facilityType = "Healthcare Facility";
      this.state.serviceDate = parsed.serviceDate || new Date().toISOString().slice(0, 10);
      this.state.items = parsed.items;
      this.state.excludedIndices.clear();
      this.state.findings = null;
      this.state.totalBenchmark = null;
      this.state.potentialSavings = null;
      this.state.letterTemplate = "";

      const vault = this.firewall.getPrivateSnapshot();
      $("providerInput").value = this.state.providerName;
      $("patientNameInput").value = vault.patient_name || "";
      $("memberIdInput").value = vault.member_id || "";

      this.resetPipeline();
      this.renderTable();
      this.renderKPIs();
      this.renderCRUSEChart();
      this.renderPrivacyDiff();
      this.renderLetterBox();
      modal.classList.remove("open");
      this.showToast(
        `Loaded ${parsed.items.length} CPT line(s) from ${sourceLabel} and scrubbed ${parsed.redactedFields.length} PII field(s) into local sly_data.`
      );
      return true;
    };

    const handleFile = async (file) => {
      if (!file) return;
      dropStatus.textContent = `Reading ${file.name} locally in browser memory...`;
      try {
        let extractedText = "";
        const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
        if (isPdf) {
          const buf = await file.arrayBuffer();
          extractedText = await extractTextFromPdfBytes(new Uint8Array(buf));
          if (!extractedText) {
            throw new Error("No extractable text found in this PDF (scanned image PDFs need OCR first).");
          }
        } else {
          extractedText = await file.text();
        }
        $("rawBillTextarea").value = extractedText;
        const parsed = parseBillText(extractedText, this.firewall);
        if (parsed.items.length > 0) {
          dropStatus.textContent = `${file.name}: extracted ${parsed.items.length} CPT lines, scrubbed ${parsed.redactedFields.length} PII fields locally.`;
          loadParsedResult(parsed, file.name);
        } else {
          dropStatus.textContent = `${file.name} extracted into text box below; review lines and click load.`;
          this.showToast("Text extracted locally. Check CPT + dollar formatting below, then click load.");
        }
      } catch (err) {
        dropStatus.textContent = `Local read error: ${err.message}`;
        this.showToast(`Could not parse ${file.name}: ${err.message}`);
      } finally {
        fileInput.value = "";
      }
    };

    $("openPasteBtn").addEventListener("click", () => {
      dropStatus.textContent = "Parsed locally in your browser (0 bytes uploaded)";
      modal.classList.add("open");
      $("rawBillTextarea").focus();
    });

    dropzone.addEventListener("click", () => fileInput.click());
    dropzone.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        fileInput.click();
      }
    });
    fileInput.addEventListener("change", (e) => handleFile(e.target.files?.[0]));

    dropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropzone.classList.add("dragover");
    });
    dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
    dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropzone.classList.remove("dragover");
      const file = e.dataTransfer?.files?.[0];
      if (file) handleFile(file);
    });

    $("downloadSamplePdfBtn").addEventListener("click", () => {
      const pdfBytes = generateSampleHospitalBillPdfBytes();
      const blob = new Blob([pdfBytes], { type: "application/pdf" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "sample-hospital-bill.pdf";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      dropStatus.textContent = "Downloaded sample-hospital-bill.pdf. Drop it here to test local PDF extraction.";
      this.showToast("Generated sample-hospital-bill.pdf locally.");
    });

    $("pasteCancelBtn").addEventListener("click", () => modal.classList.remove("open"));
    $("pasteImportBtn").addEventListener("click", () => {
      const raw = $("rawBillTextarea").value.trim();
      if (!raw) {
        this.showToast("Drop a PDF or paste bill lines first (e.g. 99284 Emergency Visit $3200).");
        return;
      }
      const parsed = parseBillText(raw, this.firewall);
      loadParsedResult(parsed, "pasted text");
    });
  }

  // ---------- Modals (Origin Consent + HITL Irreversible Confirm) ----------
  promptOriginConsent({ origin, purpose, preview, destinationNetwork }) {
    return new Promise((resolve) => {
      const modal = $("consentModal");
      $("consentOrigin").textContent = origin;
      $("consentTarget").textContent = destinationNetwork;
      $("consentPurpose").textContent = purpose;
      $("consentPreview").textContent = preview || "(no text payload)";

      const blocked = Object.keys(this.firewall.getPrivateSnapshot()).filter(
        (k) => !["locale", "currency"].includes(k)
      );
      $("consentStripped").textContent = blocked.length
        ? `Blocked: ${blocked.join(", ")}`
        : "Zero PII fields";

      modal.classList.add("open");

      const cleanup = (result) => {
        modal.classList.remove("open");
        $("consentDenyBtn").onclick = null;
        $("consentOnceBtn").onclick = null;
        $("consentSessionBtn").onclick = null;
        resolve(result);
      };

      $("consentDenyBtn").onclick = () => cleanup({ approved: false, remember: false });
      $("consentOnceBtn").onclick = () => cleanup({ approved: true, remember: false });
      $("consentSessionBtn").onclick = () => cleanup({ approved: true, remember: true });
    });
  }

  promptActionConfirm({ action, description, origin, args, requestId }) {
    return new Promise((resolve) => {
      const modal = $("confirmModal");
      $("confirmActionName").textContent = action;
      $("confirmDesc").textContent = description;
      $("confirmOrigin").textContent = origin;
      $("confirmReqId").textContent = requestId;
      $("confirmArgs").textContent = JSON.stringify(args);
      modal.classList.add("open");

      const cleanup = (approved) => {
        modal.classList.remove("open");
        $("confirmCancelBtn").onclick = null;
        $("confirmApproveBtn").onclick = null;
        resolve(approved);
      };

      $("confirmCancelBtn").onclick = () => cleanup(false);
      $("confirmApproveBtn").onclick = () => cleanup(true);
    });
  }

  // ---------- Event Wiring ----------
  bindTabs() {
    document.querySelectorAll(".nav-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        const target = tab.dataset.tab;
        document.querySelectorAll(".nav-tab").forEach((t) => {
          const active = t.dataset.tab === target;
          t.classList.toggle("active", active);
          t.setAttribute("aria-selected", String(active));
        });
        document.querySelectorAll(".tab-panel").forEach((p) => {
          p.classList.toggle("active", p.id === `tab-${target}`);
        });
      });
    });
  }

  bindInputs() {
    $("providerInput").addEventListener("input", (e) => {
      this.state.providerName = e.target.value;
    });
    $("patientNameInput").addEventListener("input", (e) => {
      this.firewall.setPrivateFields({ patient_name: e.target.value });
      this.renderKPIs();
      this.renderPrivacyDiff();
      this.renderLetterBox();
    });
    $("memberIdInput").addEventListener("input", (e) => {
      this.firewall.setPrivateFields({ member_id: e.target.value });
      this.renderKPIs();
      this.renderPrivacyDiff();
      this.renderLetterBox();
    });

    $("addLineBtn").addEventListener("click", () => {
      const cpt = $("newCptInput").value.trim().replace(/[^0-9]/g, "");
      const desc = $("newDescInput").value.trim();
      const amt = Number($("newAmtInput").value);
      if (cpt.length !== 5 || !desc || !(amt > 0)) {
        this.showToast("Enter a 5-digit CPT code, description, and billed amount.");
        return;
      }
      this.state.items.push({
        cpt,
        description: desc,
        qty: 1,
        unitPrice: amt,
        billed: amt,
        serviceDate: this.state.serviceDate || new Date().toISOString().slice(0, 10)
      });
      this.state.findings = null;
      $("newCptInput").value = "";
      $("newDescInput").value = "";
      $("newAmtInput").value = "";
      this.renderTable();
      this.renderKPIs();
      this.showToast(`Added CPT ${cpt} (${fmtMoney(amt)}).`);
    });

    const executeAudit = async (queryText) => {
      const runBtn = $("runAuditBtn");
      const runLbl = runBtn.querySelector(".btn-label") || runBtn;
      runBtn.disabled = true;
      runLbl.textContent = "Running audit...";
      this.resetPipeline();
      $("traceList").innerHTML = "";
      try {
        const outcome = await this.runtime.run(queryText);
        if (outcome?.text && this.runtime.isBYOKEnabled()) {
          this.renderSummary(outcome.text);
        }
        this.renderPrivacyDiff();
        this.showToast("Audit complete.");
      } catch (err) {
        this.renderSummary(`Audit error: ${err.message}`);
        this.showToast(`Error: ${err.message}`);
      } finally {
        runBtn.disabled = false;
        runLbl.textContent = "Run audit";
      }
    };

    const runDefaultAudit = () =>
      executeAudit("Run a full audit on this bill, benchmark CPT codes via FairCare Reference Peer, and draft a formal dispute letter.");

    $("runAuditBtn").addEventListener("click", () => {
      document.querySelector('.nav-tab[data-tab="desk"]')?.click();
      runDefaultAudit();
    });

    $("askAgentBtn").addEventListener("click", () => {
      const q = $("queryInput").value.trim();
      if (!q) return;
      executeAudit(q);
    });

    $("queryInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        const q = $("queryInput").value.trim();
        if (q) executeAudit(q);
      }
    });

    document.querySelectorAll(".prompt-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        const prompt = chip.dataset.prompt || "";
        if (!prompt) return;
        $("queryInput").value = prompt;
        executeAudit(prompt);
      });
    });

    $("rehydrateToggle").addEventListener("change", () => this.renderLetterBox());

    $("copyLetterBtn").addEventListener("click", async () => {
      const text = $("disputeLetterArea").value;
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        this.showToast("Dispute letter copied to clipboard.");
      } catch {
        this.showToast("Copy unavailable in this context; select text manually.");
      }
    });

    $("exportPacketBtn").addEventListener("click", async () => {
      const ctx = { trace: [] };
      const receipt = await this.runtime.invokeSiteAction(
        "export_dispute_packet",
        { includeLocalPii: true },
        ctx
      );
      if (receipt.status === "cancelled") {
        this.showToast("Export cancelled by visitor.");
      } else if (!receipt.ok) {
        this.showToast(receipt.reason || "Export refused.");
      }
    });

    $("clearWorkspaceBtn").addEventListener("click", async () => {
      const ctx = { trace: [] };
      const receipt = await this.runtime.invokeSiteAction("clear_case_workspace", {}, ctx);
      if (receipt.status === "cancelled") {
        this.showToast("Workspace clear cancelled.");
      }
    });

    $("resetConsentBtn").addEventListener("click", () => {
      this.runtime.approvedOrigins = new Set([this.runtime.origin]);
      this.showToast("Session peer consents cleared. Next external call will ask again.");
    });
  }

  bindBYOKControls() {
    $("byokPresetSelect").addEventListener("change", (e) => {
      const [url, model] = e.target.value.split("|");
      $("byokBaseUrl").value = url;
      $("byokModel").value = model;
    });

    $("saveByokBtn").addEventListener("click", () => {
      const mode = $("byokModeSelect").value;
      const baseUrl = $("byokBaseUrl").value.trim();
      const model = $("byokModel").value.trim();
      const apiKey = $("byokApiKey").value.trim();
      if (mode === "byok" && !apiKey && !baseUrl.includes("localhost")) {
        this.showToast("BYOK mode requires an API key (or switch back to Zero-Key Local Engine).");
        return;
      }
      this.runtime.setBYOKProfile({ mode, baseUrl, model, apiKey }, true);
      this.syncBYOKUI();
      this.showToast(mode === "byok" ? `BYOK router saved (${model}).` : "Switched to Zero-Key Local Engine.");
    });

    $("deleteByokBtn").addEventListener("click", () => {
      this.runtime.clearBYOKProfile();
      $("byokApiKey").value = "";
      this.syncBYOKUI();
      this.showToast("Stored BYOK profile and key deleted from browser.");
    });
  }

  syncBYOKUI() {
    const p = this.runtime.byok;
    $("byokModeSelect").value = p.mode;
    $("byokBaseUrl").value = p.baseUrl;
    $("byokModel").value = p.model;
    $("byokApiKey").value = p.apiKey;
    const isByok = p.mode === "byok" && Boolean(p.apiKey);
    $("runtimeModePill").textContent = isByok ? `BYOK: ${p.model}` : "Zero-key local";
    $("byokSummaryTag").textContent = isByok ? `BYOK active (${p.model})` : "Zero-key active";
  }

  bindConformanceLab() {
    $("runConformanceBtn").addEventListener("click", async () => {
      const box = $("conformanceResults");
      const loadingMsg = document.createElement("p");
      loadingMsg.className = "muted";
      loadingMsg.textContent = "Running Section 6 positive and negative checks...";
      box.replaceChildren(loadingMsg);
      const report = await this.runtime.runSection6SelfTests();
      box.replaceChildren();

      const header = document.createElement("div");
      header.className = "summary-box";
      const strong = document.createElement("strong");
      strong.textContent = `${report.passed} / ${report.total} MVP 0.3 checks passed.`;
      header.append(strong, document.createTextNode(" Verified live in this browser runtime."));
      box.appendChild(header);

      report.checks.forEach((c) => {
        const row = document.createElement("div");
        row.className = `check-row ${c.passed ? "pass" : "fail"}`;

        const info = document.createElement("div");
        const title = document.createElement("div");
        title.style.fontWeight = "600";
        title.textContent = `${c.id}. ${c.name}`;
        const ev = document.createElement("div");
        ev.className = "muted mono";
        ev.style.fontSize = "11px";
        ev.style.marginTop = "3px";
        ev.textContent = c.evidence;
        info.append(title, ev);

        const badge = document.createElement("span");
        badge.className = `status-tag ${c.passed ? "" : "danger"}`;
        badge.textContent = c.passed ? "PASS" : "FAIL";

        row.append(info, badge);
        box.appendChild(row);
      });
    });

    const inspectManifest = async (url) => {
      const out = $("peerInspectOutput");
      const badge = $("peerValidationBadge");
      const liveBox = $("peerLiveBox");
      out.textContent = `Fetching ${url}...`;
      badge.innerHTML = "";
      liveBox.style.display = "none";
      this._lastInspectedPeerUrl = null;
      try {
        const report = await this.runtime.inspectPeerManifest(url, { discoverMcp: true });
        const allOk =
          report.manifestValidation.valid &&
          (!report.networkValidation || report.networkValidation.valid);

        const pill = document.createElement("span");
        pill.className = `status-tag ${allOk ? "" : "danger"}`;
        const mcpCount = report.mcpEndpoints.reduce(
          (sum, ep) => sum + (ep.discoveredTools?.length || 0),
          0
        );
        pill.textContent = allOk
          ? `Conforming OAW MVP 0.3 (${report.manifest.networks?.[0]?.name || "ok"}, ${mcpCount} MCP tools)`
          : `Non-conforming (${report.manifestValidation.errors.length} errors)`;
        badge.appendChild(pill);

        if (allOk && report.peerNetworkUrl) {
          this._lastInspectedPeerUrl = report.peerNetworkUrl;
          const sampleQ =
            report.manifest.networks?.[0]?.sample_queries?.[0] ||
            report.network?.metadata?.sample_queries?.[0] ||
            "Run a read-only check on this peer network.";
          $("peerLiveQuery").value = sampleQ;
          liveBox.style.display = "block";
        }

        out.textContent = JSON.stringify(
          {
            manifestValidation: report.manifestValidation,
            networkValidation: report.networkValidation,
            peerNetworkUrl: report.peerNetworkUrl,
            mcpEndpoints: report.mcpEndpoints,
            manifest: report.manifest
          },
          null,
          2
        );
      } catch (err) {
        const pill = document.createElement("span");
        pill.className = "status-tag danger";
        pill.textContent = "Fetch or CORS error";
        badge.appendChild(pill);
        out.textContent = `Error: ${err.message}`;
      }
    };

    $("peerRunLiveBtn").addEventListener("click", async () => {
      if (!this._lastInspectedPeerUrl) return;
      const query = $("peerLiveQuery").value.trim() || "Test peer network";
      const out = $("peerInspectOutput");
      const btn = $("peerRunLiveBtn");
      btn.disabled = true;
      btn.textContent = "Running...";
      try {
        const res = await this.runtime.runArbitraryPeer(this._lastInspectedPeerUrl, query);
        this.renderPrivacyDiff();
        out.textContent = JSON.stringify(
          {
            status: "executed_locally_in_browser",
            peerOrigin: res.peerOrigin,
            networkName: res.networkName,
            frontMan: res.frontMan,
            elapsedMs: res.elapsedMs,
            slyDataBoundary: res.slyBoundary,
            summary: res.summary,
            mcpResults: res.mcpResults,
            trace: res.trace
          },
          null,
          2
        );
        this.showToast(`Executed peer '${res.networkName}' live across origins.`);
      } catch (err) {
        out.textContent = `Live peer execution stopped: ${err.message}`;
        this.showToast(err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = "Test peer live";
      }
    });

    $("peerInspectBtn").addEventListener("click", () => inspectManifest($("peerInspectUrl").value.trim()));
    document.querySelectorAll(".peer-quick").forEach((btn) => {
      btn.addEventListener("click", () => {
        $("peerInspectUrl").value = btn.dataset.url;
        inspectManifest(btn.dataset.url);
      });
    });
  }

  showToast(msg) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => t.classList.remove("show"), 3200);
  }
}

const app = new ClearBillController();
app.boot();
window.ClearBillApp = app;
