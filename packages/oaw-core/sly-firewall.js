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
  { key: "dob", label: "[REDACTED_DOB]", regex: /\b(?:DOB|Date of Birth|Birthdate)\s*[:#-]?\s*(\d{1,4}[/-]\d{1,2}[/-]\d{1,4})\b/gi },
  { key: "member_id", label: "[REDACTED_MEMBER_ID]", regex: /\b(?:Member\s*ID|Policy\s*#?|Insurance\s*ID|Subscriber\s*ID)\s*[:#-]?\s*([A-Z0-9-]{5,20})\b/gi },
  { key: "account_number", label: "[REDACTED_ACCOUNT_NUMBER]", regex: /\b(?:Account\s*#?|Acct\s*#?|MRN|Patient\s*ID)\s*[:#-]?\s*([A-Z0-9-]{4,20})\b/gi },
  { key: "patient_name", label: "[REDACTED_PATIENT_NAME]", regex: /\b(?:Patient(?:\s+Name)?|Subscriber)\s*[:#-]\s*([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,3})/g }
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

    // 1. Redact explicit vault values first (patient name, member ID, account #, DOB, email, phone)
    for (const [field, secretVal] of Object.entries(this._vault)) {
      if (!secretVal || secretVal.length < 3) continue;
      if (["locale", "currency", "state_code", "insurance_type"].includes(field)) continue;
      const escaped = secretVal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(escaped, "gi");
      if (re.test(sanitized)) {
        sanitized = sanitized.replace(re, `[REDACTED_${field.toUpperCase()}]`);
        redactedFields.push(field);
      }
    }

    // 2. Redact pattern-matched PHI/PII
    for (const rule of PII_PATTERNS) {
      const execRe = new RegExp(rule.regex.source, rule.regex.flags);
      const firstMatch = execRe.exec(sanitized);
      if (firstMatch) {
        if (!this._vault[rule.key]) {
          this._vault[rule.key] = (firstMatch[1] || firstMatch[0]).trim();
        }
        sanitized = sanitized.replace(rule.regex, rule.label);
        if (!redactedFields.includes(rule.key)) redactedFields.push(rule.key);
      }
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
