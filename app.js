import { OpenAgenticRuntime } from "./packages/oaw-core/oaw-runtime.js";
import { validateManifest, validateNetwork } from "./packages/oaw-core/oaw-validator.js";
import { SlyDataFirewall } from "./packages/oaw-core/sly-firewall.js";
import { registerActions } from "./site-actions.js";
import { SAMPLE_BILLS } from "./sample-bills.js";

const $ = (id) => document.getElementById(id);

const fmtMoney = (n) =>
  typeof n === "number" && !Number.isNaN(n)
    ? `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : "—";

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

  applyAuditFindings({ findings, totalBilled, totalBenchmark, potentialSavings }) {
    this.state.findings = findings;
    this.state.excludedIndices.clear();
    this.state.totalBilled = totalBilled;
    this.state.totalBenchmark = totalBenchmark;
    this.state.potentialSavings = potentialSavings;
    this.renderTable();
    this.renderKPIs();
    this.renderCRUSEChart();
    this.renderPrivacyDiff();
    return {
      ok: true,
      summary: `Flagged ${findings.filter((f) => f.flags.length > 0).length} lines; potential savings ${fmtMoney(potentialSavings)}.`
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
    this.state.summary = `Loaded **${sample.label}**. Click **Run Multi-Agent Audit** to inspect duplicates locally and query FairCare Reference Peer across origins.`;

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
    $("kpiLineCount").textContent = `${this.state.items.length} CPT line items`;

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
      $("kpiBenchmark").textContent = "—";
      $("kpiPeerStatus").textContent = "Awaiting cross-origin peer audit";
      $("kpiSavings").textContent = "—";
      pctEl.style.display = "none";
      $("kpiFlagCount").textContent = "Duplicates, unbundling & markups";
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
        const flagList = document.createElement("div");
        flagList.className = "flag-list";
        finding.flags.forEach((fl) => {
          const span = document.createElement("span");
          span.className = `flag-tag ${fl.severity}`;
          span.textContent = `${fl.type}: ${fl.message}`;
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
      tdRef.textContent = finding && finding.referenceRate !== null ? fmtMoney(finding.fairEstimate) : "—";

      const tdSave = document.createElement("td");
      tdSave.className = "num";
      if (finding && finding.lineSavings > 0 && !excluded) {
        tdSave.style.color = "#047857";
        tdSave.style.fontWeight = "700";
        tdSave.textContent = `-${fmtMoney(finding.lineSavings)}`;
      } else {
        tdSave.textContent = "—";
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
      p.textContent = "Run the multi-agent audit to render the live line-by-line rate comparison.";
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
      vals.textContent = `${fmtMoney(f.billed)} → ${fmtMoney(f.fairEstimate)}`;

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
    right.className = "pill neutral";
    right.textContent = ev.origin || this.runtime.origin;

    top.append(left, right);

    const detail = document.createElement("div");
    detail.style.color = "#334155";
    detail.textContent = ev.detail;

    item.append(top, detail);
    list.appendChild(item);
    list.scrollTop = list.scrollHeight;
  }

  // ---------- Paste Raw Bill Modal + Automatic Local PHI Scrubber ----------
  bindPasteModal() {
    const modal = $("pasteModal");
    $("openPasteBtn").addEventListener("click", () => {
      modal.classList.add("open");
      $("rawBillTextarea").focus();
    });
    $("pasteCancelBtn").addEventListener("click", () => modal.classList.remove("open"));
    $("pasteImportBtn").addEventListener("click", () => {
      const raw = $("rawBillTextarea").value.trim();
      if (!raw) {
        this.showToast("Paste bill lines first (e.g. 99284 Emergency Visit $3200).");
        return;
      }

      // Scrub PII/PHI automatically into browser-local sly_data!
      this.firewall.clear();
      this.firewall.setPrivateFields({ locale: "en-US", currency: "USD" });
      const { sanitized, redactedFields } = this.firewall.scrubText(raw);

      // Parse 5-digit CPT codes + prices from each line
      const parsedItems = [];
      const lines = sanitized.split(/\r?\n/);
      for (const line of lines) {
        const cptMatch = line.match(/\b(\d{5})\b/);
        const priceMatch = line.match(/\$?\s*([0-9]{1,3}(?:,[0-9]{3})*(?:\.\d{2})?|[0-9]+(?:\.\d{2})?)\s*$/);
        if (cptMatch && priceMatch) {
          const cpt = cptMatch[1];
          const amt = Number(priceMatch[1].replace(/,/g, ""));
          if (amt > 0) {
            const desc = line
              .replace(cptMatch[0], "")
              .replace(priceMatch[0], "")
              .replace(/^[-:|,\s]+|[-:|,\s]+$/g, "")
              .trim() || `Medical Service CPT ${cpt}`;
            parsedItems.push({
              cpt,
              description: desc,
              qty: 1,
              unitPrice: amt,
              billed: amt,
              serviceDate: new Date().toISOString().slice(0, 10)
            });
          }
        }
      }

      if (parsedItems.length === 0) {
        this.showToast("No CPT + price lines found. Include a 5-digit CPT code and dollar amount per line.");
        return;
      }

      this.state.providerName = "Custom Uploaded Statement";
      this.state.facilityType = "Healthcare Facility";
      this.state.serviceDate = new Date().toISOString().slice(0, 10);
      this.state.items = parsedItems;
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
      this.showToast(`Loaded ${parsedItems.length} CPT lines and scrubbed ${redactedFields.length} PII field(s) into local sly_data.`);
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
      const heroBtn = $("heroRunBtn");
      const runLbl = runBtn.querySelector(".btn-label") || runBtn;
      const heroLbl = heroBtn.querySelector(".btn-label") || heroBtn;
      runBtn.disabled = true;
      heroBtn.disabled = true;
      runLbl.textContent = "Running Multi-Agent Pipeline...";
      heroLbl.textContent = "Auditing...";
      this.resetPipeline();
      $("traceList").innerHTML = "";
      try {
        await this.runtime.run(queryText);
        this.renderPrivacyDiff();
        this.showToast("Multi-agent audit complete.");
      } catch (err) {
        this.renderSummary(`Audit error: ${err.message}`);
        this.showToast(`Error: ${err.message}`);
      } finally {
        runBtn.disabled = false;
        heroBtn.disabled = false;
        runLbl.textContent = "Run Full Multi-Agent Audit & Peer Benchmark";
        heroLbl.textContent = "Run Multi-Agent Audit";
      }
    };

    const runDefaultAudit = () =>
      executeAudit("Run a full audit on this bill, benchmark CPT codes via FairCare Reference Peer, and draft a formal dispute letter.");

    $("runAuditBtn").addEventListener("click", runDefaultAudit);
    $("heroRunBtn").addEventListener("click", () => {
      // Ensure Bill Audit Desk tab is active if triggered from another tab
      document.querySelector('.nav-tab[data-tab="desk"]')?.click();
      runDefaultAudit();
    });

    $("askAgentBtn").addEventListener("click", () => {
      const q = $("queryInput").value.trim();
      if (!q) return;
      executeAudit(q);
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
    $("runtimeModePill").textContent = isByok ? `BYOK: ${p.model}` : "Zero-Key Local";
    $("byokSummaryTag").textContent = isByok ? `BYOK Active (${p.model})` : "Zero-Key Active";
  }

  bindConformanceLab() {
    $("runConformanceBtn").addEventListener("click", async () => {
      const box = $("conformanceResults");
      box.innerHTML = "<p class='muted'>Running Section 6 positive &amp; negative checks...</p>";
      const report = await this.runtime.runSection6SelfTests();
      box.innerHTML = "";

      const header = document.createElement("div");
      header.className = "summary-box";
      header.innerHTML = `<strong>${report.passed} / ${report.total} MVP Profile 0.3 Checks Passed</strong> — Verified live inside the browser runtime.`;
      box.appendChild(header);

      report.checks.forEach((c) => {
        const row = document.createElement("div");
        row.className = `check-row ${c.passed ? "pass" : "fail"}`;

        const info = document.createElement("div");
        const title = document.createElement("div");
        title.style.fontWeight = "700";
        title.textContent = `${c.id} · ${c.name}`;
        const ev = document.createElement("div");
        ev.className = "muted mono";
        ev.style.fontSize = "11px";
        ev.style.marginTop = "3px";
        ev.textContent = c.evidence;
        info.append(title, ev);

        const badge = document.createElement("span");
        badge.className = `pill ${c.passed ? "ok" : "danger"}`;
        badge.textContent = c.passed ? "PASS" : "FAIL";

        row.append(info, badge);
        box.appendChild(row);
      });
    });

    const inspectManifest = async (url) => {
      const out = $("peerInspectOutput");
      const badge = $("peerValidationBadge");
      out.textContent = `Fetching ${url}...`;
      badge.innerHTML = "";
      try {
        const res = await fetch(url, { mode: "cors", credentials: "omit" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const manifest = await res.json();
        const mCheck = validateManifest(manifest);

        let netSummary = null;
        if (mCheck.valid && manifest.networks?.[0]?.hocon) {
          const base = new URL(url, window.location.href);
          const netUrl = new URL(manifest.networks[0].hocon, base).href;
          const nRes = await fetch(netUrl, { mode: "cors", credentials: "omit" });
          if (nRes.ok) {
            const netJson = await nRes.json();
            const nCheck = validateNetwork(netJson, manifest.networks[0].front_man);
            netSummary = {
              networkUrl: netUrl,
              valid: nCheck.valid,
              frontAgent: nCheck.frontAgent,
              toolCount: netJson.tools?.length || 0,
              errors: nCheck.errors
            };
          }
        }

        const pill = document.createElement("span");
        const allOk = mCheck.valid && (!netSummary || netSummary.valid);
        pill.className = `pill ${allOk ? "ok" : "danger"}`;
        pill.textContent = allOk
          ? `CONFORMING OAW MVP 0.3 (${manifest.networks?.[0]?.name || "ok"})`
          : `NON-CONFORMING (${mCheck.errors.length} errors)`;
        badge.appendChild(pill);

        out.textContent = JSON.stringify({ manifestValidation: mCheck, networkValidation: netSummary, manifest }, null, 2);
      } catch (err) {
        const pill = document.createElement("span");
        pill.className = "pill danger";
        pill.textContent = `FETCH / CORS ERROR`;
        badge.appendChild(pill);
        out.textContent = `Error: ${err.message}`;
      }
    };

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
