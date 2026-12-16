/**
 * bill-parser.js: 100% browser-local PDF, CSV, and plain-text medical bill parser.
 * Zero external libraries and zero server uploads.
 *
 * - Extracts text from uncompressed and FlateDecode-compressed PDF streams using
 *   the standard Web DecompressionStream API (Chrome, Firefox, Safari, Edge, Node 20+).
 * - Scrubs patient PII/PHI straight into browser-local sly_data before parsing lines.
 * - Generates a valid sample hospital bill .pdf locally so judges can test drag-and-drop
 *   PDF auditing end to end without uploading real personal records.
 */

function decodePdfEscapes(str) {
  let out = "";
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = str[++i];
    if (next === undefined) break;
    if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "t") out += "\t";
    else if (next === "b") out += "\b";
    else if (next === "f") out += "\f";
    else if (next === "(" || next === ")" || next === "\\") out += next;
    else if (next >= "0" && next <= "7") {
      let oct = next;
      if (str[i + 1] >= "0" && str[i + 1] <= "7") oct += str[++i];
      if (str[i + 1] >= "0" && str[i + 1] <= "7") oct += str[++i];
      out += String.fromCharCode(parseInt(oct, 8));
    } else if (next === "\r" || next === "\n") {
      // Line continuation inside PDF literal string
    } else {
      out += next;
    }
  }
  return out;
}

function decodePdfHex(hex) {
  const clean = hex.replace(/\s+/g, "");
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  let out = "";
  for (let i = 0; i < padded.length; i += 2) {
    const code = parseInt(padded.slice(i, i + 2), 16);
    if (code >= 32 && code <= 126) out += String.fromCharCode(code);
    else if (code === 10 || code === 13) out += "\n";
  }
  return out;
}

const MAX_PDF_BYTES = 10 * 1024 * 1024; // 10 MB upload cap
const MAX_STREAM_INFLATE_BYTES = 2 * 1024 * 1024; // 2 MB per stream (anti zip-bomb)
const MAX_TOTAL_INFLATE_BYTES = 5 * 1024 * 1024; // 5 MB total decompressed text cap
const MAX_STREAMS_SCANNED = 200;

async function inflateBytes(compressedBytes, maxBytes = MAX_STREAM_INFLATE_BYTES) {
  if (typeof DecompressionStream === "undefined") {
    return null;
  }
  for (const format of ["deflate", "deflate-raw"]) {
    try {
      const ds = new DecompressionStream(format);
      const writer = ds.writable.getWriter();
      writer.write(compressedBytes).catch(() => {});
      writer.close().catch(() => {});
      const reader = ds.readable.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new Error(`PDF stream exceeds safe decompression cap (${maxBytes} bytes).`);
        }
        chunks.push(value);
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      return merged;
    } catch (err) {
      if (err && /decompression cap/i.test(err.message)) throw err;
      // Try alternate deflate header mode
    }
  }
  return null;
}

function parseContentStreamText(streamStr) {
  const lines = [];
  const btRegex = /BT\b([\s\S]*?)\bET\b/g;
  let match;

  while ((match = btRegex.exec(streamStr)) !== null) {
    const block = match[1];
    let currentLine = "";
    let lastY = null;

    // Tokenize PDF text operators and operands inside BT...ET
    const opRegex =
      /(\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]+>|\[(?:[^\[\]]|\((?:\\.|[^\\()])*\))*\]|[-+]?\d*\.?\d+\s+[-+]?\d*\.?\d+\s+T[dD]|[-+]?\d*\.?\d+\s+[-+]?\d*\.?\d+\s+[-+]?\d*\.?\d+\s+[-+]?\d*\.?\d+\s+[-+]?\d*\.?\d+\s+[-+]?\d*\.?\d+\s+Tm|T\*|Tj|TJ|'|\")/g;

    let tok;
    let pendingText = "";

    const flushLine = () => {
      const trimmed = currentLine.replace(/\s+/g, " ").trim();
      if (trimmed) lines.push(trimmed);
      currentLine = "";
    };

    while ((tok = opRegex.exec(block)) !== null) {
      const raw = tok[1];
      if (raw.startsWith("(") && raw.endsWith(")")) {
        pendingText = decodePdfEscapes(raw.slice(1, -1));
      } else if (raw.startsWith("<") && raw.endsWith(">")) {
        pendingText = decodePdfHex(raw.slice(1, -1));
      } else if (raw.startsWith("[") && raw.endsWith("]")) {
        // Array operand for TJ operator
        const inner = raw.slice(1, -1);
        const parts = [];
        const partRe = /(\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]+>|[-+]?\d*\.?\d+)/g;
        let p;
        while ((p = partRe.exec(inner)) !== null) {
          const item = p[1];
          if (item.startsWith("(")) parts.push(decodePdfEscapes(item.slice(1, -1)));
          else if (item.startsWith("<")) parts.push(decodePdfHex(item.slice(1, -1)));
          else if (Number(item) < -120) parts.push(" ");
        }
        pendingText = parts.join("");
      } else if (raw === "Tj" || raw === "TJ") {
        if (pendingText) {
          currentLine += (currentLine && !currentLine.endsWith(" ") && !pendingText.startsWith(" ") ? " " : "") + pendingText;
          pendingText = "";
        }
      } else if (raw === "'" || raw === '"') {
        flushLine();
        if (pendingText) {
          currentLine = pendingText;
          pendingText = "";
        }
      } else if (raw === "T*") {
        flushLine();
      } else if (/T[dD]$/.test(raw)) {
        const nums = raw.match(/[-+]?\d*\.?\d+/g);
        const dy = nums && nums.length >= 2 ? Number(nums[1]) : 0;
        if (Math.abs(dy) > 1) flushLine();
        else if (currentLine && !currentLine.endsWith(" ")) currentLine += " ";
      } else if (/Tm$/.test(raw)) {
        const nums = raw.match(/[-+]?\d*\.?\d+/g);
        const y = nums && nums.length >= 6 ? Number(nums[5]) : null;
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 2) {
          flushLine();
        } else if (currentLine && !currentLine.endsWith(" ")) {
          currentLine += " ";
        }
        if (y !== null) lastY = y;
      }
    }
    flushLine();
  }

  return lines.join("\n");
}

/**
 * Inspect and extract readable text lines from a PDF byte buffer strictly in browser memory.
 * Distinguishes text PDFs from scanned image-only PDFs without uploading anything.
 */
export async function inspectPdfBytes(inputBytes) {
  const bytes = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes);
  if (bytes.byteLength > MAX_PDF_BYTES) {
    throw new Error(`PDF exceeds the ${Math.round(MAX_PDF_BYTES / (1024 * 1024))} MB local browser safety limit.`);
  }
  const latin1 = new TextDecoder("latin1").decode(bytes);
  if (!latin1.includes("%PDF-")) {
    throw new Error("File does not start with a valid PDF header.");
  }

  const extractedChunks = [];
  let cursor = 0;
  let streamsScanned = 0;
  let totalInflated = 0;
  let imageStreamCount = 0;
  let textStreamCount = 0;

  while (cursor < latin1.length && streamsScanned < MAX_STREAMS_SCANNED) {
    const streamIdx = latin1.indexOf("stream", cursor);
    if (streamIdx === -1) break;
    streamsScanned++;

    // Inspect preceding dictionary for /Filter /FlateDecode
    const dictStart = Math.max(0, latin1.lastIndexOf("<<", streamIdx));
    const dictSlice = latin1.slice(dictStart, streamIdx);

    let dataStart = streamIdx + 6;
    if (latin1[dataStart] === "\r" && latin1[dataStart + 1] === "\n") dataStart += 2;
    else if (latin1[dataStart] === "\n" || latin1[dataStart] === "\r") dataStart += 1;

    const endIdx = latin1.indexOf("endstream", dataStart);
    if (endIdx === -1) break;

    let dataEnd = endIdx;
    while (dataEnd > dataStart && (latin1[dataEnd - 1] === "\n" || latin1[dataEnd - 1] === "\r")) {
      dataEnd--;
    }

    const isFlate = /\/Filter\s*(?:\[[^\]]*\/FlateDecode[^\]]*\]|\/FlateDecode)/.test(dictSlice);
    const isImage = /\/Subtype\s*\/Image/.test(dictSlice);
    if (isImage) imageStreamCount++;

    if (!isImage && dataEnd > dataStart) {
      let decodedStr = null;
      if (isFlate) {
        const remainingBudget = MAX_TOTAL_INFLATE_BYTES - totalInflated;
        if (remainingBudget <= 0) {
          throw new Error("PDF exceeds total safe decompression budget.");
        }
        const inflated = await inflateBytes(
          bytes.subarray(dataStart, dataEnd),
          Math.min(MAX_STREAM_INFLATE_BYTES, remainingBudget)
        );
        if (inflated) {
          totalInflated += inflated.byteLength;
          decodedStr = new TextDecoder("latin1").decode(inflated);
        }
      } else {
        decodedStr = latin1.slice(dataStart, dataEnd);
      }

      if (decodedStr && decodedStr.includes("BT") && decodedStr.includes("ET")) {
        const text = parseContentStreamText(decodedStr);
        if (text.trim()) {
          textStreamCount++;
          extractedChunks.push(text);
        }
      }
    }

    cursor = endIdx + 9;
  }

  const text = extractedChunks.join("\n").trim();
  return {
    text,
    imageStreamCount,
    textStreamCount,
    scannedPdfDetected: !text && imageStreamCount > 0
  };
}

/**
 * Extract readable text lines from a PDF byte buffer strictly in browser memory.
 */
export async function extractTextFromPdfBytes(inputBytes) {
  const { text } = await inspectPdfBytes(inputBytes);
  return text;
}

function parseCsvRow(line) {
  const cols = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === "," && !inQuotes) {
      cols.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cols.push(cur.trim());
  return cols;
}

/**
 * Scrub PII into browser-local sly_data first, then parse CPT line items from text or CSV.
 */
export function parseBillText(rawText, firewall) {
  const input = String(rawText || "").trim();
  if (!input) {
    return { providerName: "", serviceDate: "", items: [], redactedFields: [], sanitizedText: "" };
  }

  // Always scrub PHI into local sly_data BEFORE parsing
  firewall.clear();
  firewall.setPrivateFields({ locale: "en-US", currency: "USD" });
  const { sanitized, redactedFields } = firewall.scrubText(input);

  const lines = sanitized.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  // Extract optional facility name & service date from non-PII headers
  let providerName = "";
  let fallbackProvider = "";
  let serviceDate = "";

  for (const line of lines.slice(0, 8)) {
    const provMatch = line.match(/^(?:Hospital|Provider|Facility|Clinic)\s*[:#-]\s*(.+)$/i);
    if (provMatch && !providerName) {
      providerName = provMatch[1].trim();
    } else if (!fallbackProvider && /\b(hospital|medical center|clinic|health|memorial|general)\b/i.test(line) && !/\b\d{5}\b/.test(line)) {
      fallbackProvider = line.slice(0, 80);
    }

    const dateMatch = line.match(/(?:Service\s*Date|Date\s*of\s*Service|Statement\s*Date)\s*[:#-]?\s*(\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{2,4})/i);
    if (dateMatch && !serviceDate) {
      serviceDate = dateMatch[1];
    }
  }
  if (!providerName && fallbackProvider) providerName = fallbackProvider;

  const parsedItems = [];
  const defaultDate = serviceDate || new Date().toISOString().slice(0, 10);

  for (const line of lines) {
    // Skip obvious total/subtotal footer rows
    if (/^\s*(total|subtotal|balance\s*due|amount\s*due|patient\s*responsibility)\b/i.test(line)) {
      continue;
    }

    // Attempt structured CSV row if line has 2+ commas and a 5-digit CPT or HCPCS Level II token
    if ((line.match(/,/g) || []).length >= 2) {
      const cols = parseCsvRow(line);
      const cptIdx = cols.findIndex((c) => /^(?:\d{5}|[A-V]\d{4})$/i.test(c));
      if (cptIdx !== -1) {
        const cpt = cols[cptIdx].toUpperCase();
        const moneyCols = cols
          .map((c, idx) => ({ idx, raw: c, hasDollar: c.includes("$"), num: Number(c.replace(/[$,\s]/g, "")) }))
          .filter((x) => x.idx !== cptIdx && !Number.isNaN(x.num) && x.num > 0);
        if (moneyCols.length > 0) {
          const billed = moneyCols[moneyCols.length - 1].num;
          let qty = 1;
          let unitPrice = billed;
          if (moneyCols.length >= 3 && !moneyCols[0].hasDollar && Number.isInteger(moneyCols[0].num) && moneyCols[0].num <= 20) {
            qty = moneyCols[0].num;
            unitPrice = moneyCols[1].num;
          } else if (
            moneyCols.length === 2 &&
            !moneyCols[0].hasDollar &&
            Number.isInteger(moneyCols[0].num) &&
            moneyCols[0].num >= 1 &&
            moneyCols[0].num <= 20 &&
            billed >= moneyCols[0].num
          ) {
            qty = moneyCols[0].num;
            unitPrice = Number((billed / qty).toFixed(2));
          }
          const desc =
            cols.find((c, idx) => idx !== cptIdx && !/^\$?[\d,.]+$/.test(c) && !/^\d{4}-\d{2}-\d{2}$/.test(c)) ||
            `Medical Service ${cpt}`;
          parsedItems.push({ cpt, description: desc, qty, unitPrice, billed, serviceDate: defaultDate });
          continue;
        }
      }
    }

    // Free-form hospital statement line: CPT 5-digit or HCPCS Level II code + description + optional Qty + amount(s)
    // Strip dollar amounts and decimal numbers before detecting a billing code so values like $12500.00 are never mistaken for CPT codes.
    const lineForCpt = line
      .replace(/\$\s*(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.\d{2})?/g, " ")
      .replace(/\b\d{5}\.\d{2}\b/g, " ");
    const cptMatch = lineForCpt.match(/\b(\d{5}|[A-V]\d{4})\b/i);
    if (!cptMatch) continue;
    const normalizedCode = cptMatch[1].toUpperCase();

    // Ignore ZIP codes on address lines (e.g., "Boston, MA 02114")
    if (/\b[A-Z]{2}\s+\d{5}\b/.test(line) && !/\$/.test(line)) continue;

    const moneyMatches = Array.from(line.matchAll(/\$\s*((?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.\d{2})?)/g));
    let billed = 0;
    let unitPrice = 0;
    let qty = 1;
    let lastMoneyRaw = "";

    if (moneyMatches.length > 0) {
      const last = moneyMatches[moneyMatches.length - 1];
      billed = Number(last[1].replace(/,/g, ""));
      lastMoneyRaw = last[0];
      if (moneyMatches.length >= 2) {
        unitPrice = Number(moneyMatches[moneyMatches.length - 2][1].replace(/,/g, ""));
      } else {
        unitPrice = billed;
      }
    } else {
      const trailingAmt = line.match(/\b([0-9]{1,3}(?:,[0-9]{3})*(?:\.\d{2})|[0-9]{2,}(?:\.\d{2})?)\s*$/);
      if (trailingAmt) {
        billed = Number(trailingAmt[1].replace(/,/g, ""));
        unitPrice = billed;
        lastMoneyRaw = trailingAmt[0];
      }
    }

    if (!(billed > 0)) continue;

    const qtyMatch = line.match(/\b(?:qty|x)\s*[:=]?\s*(\d{1,2})\b/i);
    if (qtyMatch) {
      qty = Math.max(1, parseInt(qtyMatch[1], 10));
    } else if (unitPrice > 0 && billed > unitPrice && Math.abs(Math.round(billed / unitPrice) * unitPrice - billed) < 0.05) {
      const inferred = Math.round(billed / unitPrice);
      if (inferred >= 2 && inferred <= 12) qty = inferred;
    }

    let desc = line
      .replace(cptMatch[0], "")
      .replace(/\b(?:qty|x)\s*[:=]?\s*\d{1,2}\b/gi, "");
    for (const mm of moneyMatches) desc = desc.replace(mm[0], "");
    if (lastMoneyRaw) desc = desc.replace(lastMoneyRaw, "");
    desc = desc.replace(/^[-:|,\s]+|[-:|,\s]+$/g, "").replace(/\s{2,}/g, " ").trim();

    parsedItems.push({
      cpt: normalizedCode,
      description: desc || `Medical Service ${normalizedCode}`,
      qty,
      unitPrice: unitPrice || billed,
      billed,
      serviceDate: defaultDate
    });
  }

  return {
    providerName: providerName || "Uploaded Medical Statement",
    serviceDate: defaultDate,
    items: parsedItems,
    redactedFields,
    sanitizedText: sanitized
  };
}

/**
 * Generate a real, spec-valid PDF 1.4 hospital bill in browser memory so any user or judge
 * can download it and immediately test local drag-and-drop PDF parsing + PHI scrubbing.
 */
export function generateSampleHospitalBillPdfBytes() {
  const pdfLines = [
    "MERCY GENERAL HOSPITAL - ITEMIZED PATIENT STATEMENT",
    "Hospital: Mercy General Hospital (Emergency Dept)",
    "Service Date: 2026-11-18",
    "Patient Name: Jordan Rivera",
    "DOB: 04/19/1988 | SSN: 412-88-1904",
    "Member ID: UHC-77410288 | Account #: MGH-903812",
    "Email: jordan.rivera@example.org | Phone: (555) 290-8841",
    "------------------------------------------------------------------",
    "CPT    SERVICE DESCRIPTION                          QTY    BILLED",
    "99284  Emergency Dept Visit Level 4                 Qty 1  $3,650.00",
    "70450  CT Head/Brain without Contrast               Qty 1  $2,240.00",
    "93000  Electrocardiogram (ECG/EKG) Complete         Qty 1  $440.00",
    "93000  Electrocardiogram (ECG/EKG) Complete         Qty 1  $440.00",
    "80053  Comprehensive Metabolic Panel (CMP)          Qty 1  $410.00",
    "85025  Complete Blood Count (CBC) w/ Diff           Qty 1  $320.00",
    "36415  Routine Venipuncture (Blood Draw)            Qty 1  $195.00",
    "------------------------------------------------------------------",
    "TOTAL BILLED: $7,695.00"
  ];

  const esc = (s) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const contentParts = ["BT", "/F1 10 Tf", "48 750 Td", "15 TL"];
  pdfLines.forEach((line, idx) => {
    if (idx === 0) contentParts.push(`(${esc(line)}) Tj`);
    else contentParts.push(`T* (${esc(line)}) Tj`);
  });
  contentParts.push("ET");
  const streamBody = contentParts.join("\n");

  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${streamBody.length} >>\nstream\n${streamBody}\nendstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>\nendobj\n"
  ];

  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(pdf.length);
    pdf += obj;
  }
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += "0000000000 65535 f \n";
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return new TextEncoder().encode(pdf);
}
