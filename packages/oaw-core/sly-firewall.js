/**
 * sly-firewall.js: Zero-dependency browser-local PII redactor and sly_data boundary firewall.
 * Implements Open Agentic Web MVP 0.3 Private Context rules (Spec Sections 1.2, 2.1, 5, 6):
 * - Sensitive visitor fields live in browser-local sly_data.
 * - Outbound prompts and cross-origin peer calls are scrubbed automatically.
 * - Cross-boundary sly_data forwarding is deny-by-default; only explicitly allowed
 *   non-sensitive keys bound to a specific destination network identity may pass.
 */

const FORBIDDEN_VAULT_KEYS = new Set(["__proto__", "prototype", "constructor"]);

const PII_PATTERNS = [
  { key: "ssn", label: "[REDACTED_SSN]", regex: /\b(\d{3}[-\s]\d{2}[-\s]\d{4})\b/g },
  { key: "ssn", label: "[REDACTED_SSN]", regex: /\b(?:SSN|Social\s+Security(?:\s+#)?)\s*[:#-]?\s*(\d{9})\b/gi },
  { key: "card_number", label: "[REDACTED_CARD]", regex: /\b(?:\d{4}[-\s]?){3}\d{4}\b/g },
  { key: "email", label: "[REDACTED_EMAIL]", regex: /\b([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})\b/gi },
  { key: "phone", label: "[REDACTED_PHONE]", regex: /((?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4})\b/g },
  { key: "dob", label: "[REDACTED_DOB]", regex: /\b(?:DOB|Date\s+of\s+Birth|Birth\s*Date)\s*[:#-]?\s*(\d{1,4}[/-]\d{1,2}[/-]\d{1,4})\b/gi },
  { key: "member_id", label: "[REDACTED_MEMBER_ID]", regex: /\b(?:Member\s*ID|Policy\s*#?|Insurance\s*ID|Subscriber\s*ID)\s*[:#-]?\s*([A-Z0-9-]{5,20})\b/gi },
  { key: "account_number", label: "[REDACTED_ACCOUNT_NUMBER]", regex: /\b(?:Account\s*#?|Acct\s*#?|MRN|Patient\s*ID)\s*[:#-]?\s*([A-Z0-9-]{4,20})\b/gi },
  {
    key: "patient_name",
    label: "[REDACTED_PATIENT_NAME]",
    regex: /\b(?:Patient(?:\s+Name)?|Subscriber)\s*[:#-]\s*([A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ'.-]*(?:[ \t]+[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ'.-]*){1,3})/gi
  }
];

export class SlyDataFirewall {
  constructor(initialSlyData = {}) {
    this._vault = Object.create(null);
    this._auditLog = [];
    this.setPrivateFields(initialSlyData);
  }

  setPrivateFields(fields = {}) {
    if (!fields || typeof fields !== "object") return;
    for (const [k, v] of Object.entries(fields)) {
      if (FORBIDDEN_VAULT_KEYS.has(k)) continue;
      if (v !== undefined && v !== null && String(v).trim() !== "") {
        this._vault[k] = String(v).trim();
      }
    }
  }

  getPrivateSnapshot() {
    return Object.assign({}, this._vault);
  }

  clear() {
    this._vault = Object.create(null);
    this._auditLog = [];
  }

  getAuditLog() {
    return [...this._auditLog];
  }

  /**
   * Scrub sensitive PII/PHI from arbitrary text before sending to an LLM or peer network.
   * Extracted values are captured in browser-local sly_data and never echoed outbound.
   */
  scrubText(rawText) {
    if (typeof rawText !== "string") return { sanitized: "", redactedFields: [] };
    let sanitized = rawText;
    const redactedFields = [];

    const NON_SECRET_KEYS = new Set(["locale", "currency", "region", "state_code", "insurance_type"]);
    const scrubPairs = (entries) => {
      // Longest secrets first so full names/IDs are replaced before any shorter substring
      const sorted = [...entries].sort((a, b) => b[1].length - a[1].length);
      for (const [field, secretVal] of sorted) {
        if (!secretVal || secretVal.length < 3) continue;
        if (NON_SECRET_KEYS.has(field)) continue;
        const escaped = secretVal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const re = new RegExp(escaped, "gi");
        if (re.test(sanitized)) {
          sanitized = sanitized.replace(re, `[REDACTED_${field.toUpperCase()}]`);
          if (!redactedFields.includes(field)) redactedFields.push(field);
        }
      }
    };

    // 1. Redact explicit vault values first (patient name, member ID, account #, DOB, email, phone)
    scrubPairs(Object.entries(this._vault));

    // 2. Redact pattern-matched PHI/PII and capture all discovered values
    const newlyDiscovered = [];
    for (const rule of PII_PATTERNS) {
      const scanRe = new RegExp(rule.regex.source, rule.regex.flags);
      let m;
      let matched = false;
      while ((m = scanRe.exec(sanitized)) !== null) {
        matched = true;
        const captured = (m[1] || m[0]).trim();
        if (captured.length >= 3) {
          if (!this._vault[rule.key]) {
            this._vault[rule.key] = captured;
          }
          newlyDiscovered.push([rule.key, captured]);
        }
        if (m.index === scanRe.lastIndex) scanRe.lastIndex++;
      }
      if (matched) {
        sanitized = sanitized.replace(new RegExp(rule.regex.source, rule.regex.flags), rule.label);
        if (!redactedFields.includes(rule.key)) redactedFields.push(rule.key);
      }
    }

    // 3. Re-scrub the document with any newly discovered secrets so repeated unlabelled mentions
    //    (e.g. a patient's name or account number appearing again later in notes) are also removed.
    if (newlyDiscovered.length > 0) {
      scrubPairs(newlyDiscovered);
    }

    return { sanitized, redactedFields };
  }

  /**
   * Filter sly_data across an agent-site boundary (Spec Section 2.1 & 5: deny-by-default).
   * Only fields explicitly listed in destinationAllowList (scoped to destinationNetwork) pass.
   */
  filterForDestination(destinationNetwork, destinationAllowList = []) {
    const allowedSet = new Set(Array.isArray(destinationAllowList) ? destinationAllowList : []);
    // Hard safety guard: never allow known credential/PHI keys even if misconfigured
    const neverForward = new Set([
      "api_key",
      "authorization",
      "ssn",
      "card_number",
      "patient_name",
      "member_id",
      "account_number",
      "dob",
      "email",
      "phone"
    ]);

    const forwarded = {};
    const blocked = [];

    for (const [key, val] of Object.entries(this._vault)) {
      if (allowedSet.has(key) && !neverForward.has(key)) {
        forwarded[key] = val;
      } else {
        blocked.push(key);
      }
    }

    this._auditLog.push({
      timestamp: new Date().toISOString(),
      destination: destinationNetwork,
      forwardedKeys: Object.keys(forwarded),
      blockedKeys: blocked
    });

    return { forwarded, blocked };
  }

  /**
   * Re-hydrate placeholders locally inside the visitor's browser (e.g., for local export).
   * Never sent back to any model or peer.
   */
  rehydrateLocally(text) {
    if (typeof text !== "string") return "";
    let out = text;
    for (const [field, val] of Object.entries(this._vault)) {
      out = out.replaceAll(`[REDACTED_${field.toUpperCase()}]`, val);
    }
    return out;
  }
}
