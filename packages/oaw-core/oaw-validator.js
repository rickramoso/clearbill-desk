/**
 * oaw-validator.js: Zero-dependency Open Agentic Web MVP Profile 0.3 Validator.
 * Validates agent-manifest.json and Neuro SAN HOCON-JSON network definitions
 * before any model or peer execution (Spec Sections 2.1, 3.1, 3.3, 6).
 */

export const SUPPORTED_EFFECTS = new Set(["read", "write", "irreversible"]);
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const BLOCKED_METADATA_HOSTS = new Set(["169.254.169.254", "metadata.google.internal", "metadata.goog"]);

export function assertSafeHttpUrl(rawUrl, baseHref = "https://localhost/", label = "URL") {
  let url;
  try {
    url = new URL(rawUrl, baseHref);
  } catch {
    throw new Error(`Invalid ${label}: ${rawUrl}`);
  }
  const host = url.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) {
    throw new Error(`${label} must use HTTPS (got ${url.protocol}).`);
  }
  if (url.username || url.password) {
    throw new Error(`${label} must not embed credentials.`);
  }
  if (BLOCKED_METADATA_HOSTS.has(host)) {
    throw new Error(`${label} targets a blocked metadata host '${host}'.`);
  }
  return url;
}

export function validateManifest(manifest) {
  const errors = [];
  const warnings = [];

  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return { valid: false, errors: ["Manifest must be a JSON object."], warnings };
  }

  if (!Array.isArray(manifest.networks) || manifest.networks.length === 0) {
    errors.push("Manifest must declare a non-empty 'networks' array.");
  } else {
    const seen = new Set();
    manifest.networks.forEach((net, idx) => {
      const prefix = `networks[${idx}]`;
      if (!net || typeof net !== "object") {
        errors.push(`${prefix} must be an object.`);
        return;
      }
      if (typeof net.name !== "string" || !net.name.trim()) {
        errors.push(`${prefix}.name must be a non-empty string.`);
      } else if (seen.has(net.name)) {
        errors.push(`Duplicate network name '${net.name}' in manifest.`);
      } else {
        seen.add(net.name);
      }
      if (typeof net.front_man !== "string" || !net.front_man.trim()) {
        errors.push(`${prefix}.front_man must be a non-empty string (MVP 0.3).`);
      }
      if (typeof net.hocon !== "string" || !net.hocon.trim()) {
        errors.push(`${prefix}.hocon must be a non-empty string pointing to the resolved network definition.`);
      }
    });
  }

  if (manifest.peer_policy && typeof manifest.peer_policy !== "object") {
    errors.push("peer_policy must be an object when provided.");
  }
  if (manifest.allowed_peers && !Array.isArray(manifest.allowed_peers)) {
    errors.push("allowed_peers must be an array of origins.");
  }
  if (!manifest.linking || manifest.linking.protocol !== "nsdeploy-link/v1") {
    warnings.push("Manifest does not declare linking.protocol = 'nsdeploy-link/v1'.");
  }
  if (!manifest.deployment) {
    warnings.push("Manifest omits deployment metadata.");
  }

  return { valid: errors.length === 0, errors, warnings };
}

export function validateNetwork(network, expectedFrontMan = null) {
  const errors = [];
  const warnings = [];

  if (!network || typeof network !== "object" || Array.isArray(network)) {
    return { valid: false, errors: ["Network definition must be a JSON object."], warnings };
  }

  if (!Array.isArray(network.tools) || network.tools.length === 0) {
    errors.push("Neuro SAN network must declare a non-empty 'tools' array.");
    return { valid: false, errors, warnings };
  }

  // Reject executable code or unresolved HOCON directives inside declarative data
  const serialized = JSON.stringify(network);
  if (/\binclude\s+"/.test(serialized) || /\$\{[A-Z0-9_]+\}/.test(serialized)) {
    errors.push("Published network contains unresolved HOCON include or environment substitution.");
  }

  const byName = new Map();
  for (let i = 0; i < network.tools.length; i++) {
    const entry = network.tools[i];
    if (!entry || typeof entry !== "object") {
      errors.push(`tools[${i}] must be an object.`);
      continue;
    }
    if (typeof entry.name !== "string" || !entry.name.trim()) {
      errors.push(`tools[${i}].name must be a non-empty string.`);
      continue;
    }
    if (FORBIDDEN_KEYS.has(entry.name)) {
      errors.push(`Forbidden prototype key '${entry.name}' used as agent/tool name.`);
      continue;
    }
    if (byName.has(entry.name)) {
      errors.push(`Duplicate agent/tool name '${entry.name}'.`);
      continue;
    }
    if (typeof entry.code === "string" || typeof entry.script === "string" || entry.eval) {
      errors.push(`Unsupported inline executable definition in '${entry.name}'.`);
    }
    byName.set(entry.name, entry);
  }

  const frontName = expectedFrontMan || network.tools[0]?.name;
  if (!frontName || !byName.has(frontName)) {
    errors.push(`Front agent '${frontName || "(missing)"}' is not defined in tools[].`);
  } else {
    const front = byName.get(frontName);
    if (!front.instructions && !front.toolbox) {
      errors.push(`Front agent '${frontName}' must define 'instructions'.`);
    }
  }

  // Verify internal tool references exist (external URLs & MCP descriptors are permitted)
  for (const [name, entry] of byName.entries()) {
    if (!entry.tools) continue;
    if (!Array.isArray(entry.tools)) {
      errors.push(`Agent '${name}'.tools must be an array.`);
      continue;
    }
    for (const ref of entry.tools) {
      if (typeof ref === "string") {
        const isUrl = /^https?:\/\//i.test(ref);
        const isNamedLink = Boolean(network.link_labels && Object.values(network.link_labels).length >= 0 && !ref.includes("/") && false);
        if (!isUrl && !byName.has(ref) && !isNamedLink) {
          // Allow symbolic peer link names only if declared in network.peer_links or links.json
          const declaredSymbolic = Array.isArray(network.symbolic_links) && network.symbolic_links.includes(ref);
          if (!declaredSymbolic) {
            errors.push(`Agent '${name}' references missing internal tool/agent '${ref}'.`);
          }
        }
      } else if (ref && typeof ref === "object") {
        if (typeof ref.url !== "string") {
          errors.push(`MCP tool reference in '${name}' must include a valid https 'url'.`);
        } else {
          try {
            assertSafeHttpUrl(ref.url, "https://localhost/", `MCP URL in '${name}'`);
          } catch (err) {
            errors.push(err.message);
          }
        }
        if (ref.tools && !Array.isArray(ref.tools)) {
          errors.push(`MCP tool allowlist in '${name}' must be an array of strings.`);
        }
      } else {
        errors.push(`Invalid tool reference in '${name}'.`);
      }
    }
  }

  // Check JSON Schema validity on declared function parameters
  for (const [name, entry] of byName.entries()) {
    if (entry.function && entry.function.parameters) {
      const p = entry.function.parameters;
      if (p.type !== "object" || (p.properties && typeof p.properties !== "object")) {
        errors.push(`Agent '${name}' has invalid JSON Schema parameters.`);
      }
    }
  }

  if (!network.metadata || typeof network.metadata.description !== "string") {
    warnings.push("Network omits metadata.description.");
  }

  return { valid: errors.length === 0, errors, warnings, frontAgent: frontName };
}

export function validateActionArgs(schema, args) {
  const errors = [];
  if (!schema || schema.type !== "object") return { valid: true, errors };
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { valid: false, errors: ["Arguments must be a JSON object."] };
  }
  const props = schema.properties || {};
  const required = Array.isArray(schema.required) ? schema.required : [];

  for (const key of required) {
    if (args[key] === undefined || args[key] === null || args[key] === "") {
      errors.push(`Missing required parameter '${key}'.`);
    }
  }

  if (schema.additionalProperties === false) {
    for (const key of Object.keys(args)) {
      if (!(key in props)) {
        errors.push(`Unexpected parameter '${key}'.`);
      }
    }
  }

  for (const [key, spec] of Object.entries(props)) {
    const val = args[key];
    if (val === undefined) continue;
    if (spec.type === "string") {
      if (typeof val !== "string") errors.push(`'${key}' must be a string.`);
      else {
        if (spec.maxLength && val.length > spec.maxLength) errors.push(`'${key}' exceeds maxLength ${spec.maxLength}.`);
        if (spec.enum && !spec.enum.includes(val)) errors.push(`'${key}' must be one of: ${spec.enum.join(", ")}.`);
      }
    } else if (spec.type === "integer") {
      if (typeof val !== "number" || !Number.isInteger(val)) errors.push(`'${key}' must be an integer.`);
      else {
        if (spec.minimum !== undefined && val < spec.minimum) errors.push(`'${key}' must be >= ${spec.minimum}.`);
        if (spec.maximum !== undefined && val > spec.maximum) errors.push(`'${key}' must be <= ${spec.maximum}.`);
      }
    } else if (spec.type === "number") {
      if (typeof val !== "number" || Number.isNaN(val)) errors.push(`'${key}' must be a number.`);
    } else if (spec.type === "boolean") {
      if (typeof val !== "boolean") errors.push(`'${key}' must be a boolean.`);
    } else if (spec.type === "array") {
      if (!Array.isArray(val)) errors.push(`'${key}' must be an array.`);
      else {
        if (spec.minItems !== undefined && val.length < spec.minItems) errors.push(`'${key}' requires at least ${spec.minItems} items.`);
        if (spec.maxItems !== undefined && val.length > spec.maxItems) errors.push(`'${key}' allows at most ${spec.maxItems} items.`);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Parse a peer network URL into { siteBase, manifestUrl, networkName } per Spec Section 3.2(1).
 * Example: https://peer.example/agents/transit -> base https://peer.example/agents/, networkName "transit"
 */
export function parsePeerNetworkUrl(rawUrl, baseHref = "https://localhost/") {
  const url = assertSafeHttpUrl(rawUrl, baseHref, "Peer network URL");
  const cleanPath = url.pathname.replace(/\/+$/, "");
  const segments = cleanPath.split("/").filter(Boolean);
  if (segments.length === 0) {
    throw new Error(`Peer network URL must end with a network name segment: ${rawUrl}`);
  }
  const networkName = decodeURIComponent(segments[segments.length - 1]);
  const parentPath = segments.length > 1 ? `/${segments.slice(0, -1).join("/")}/` : "/";
  const siteBase = `${url.origin}${parentPath}`;
  const manifestUrl = `${siteBase}agent-manifest.json`;
  return { origin: url.origin, siteBase, manifestUrl, networkName, canonicalUrl: url.href };
}
