/**
 * Read-only cross-origin action bridge for Open Agentic Web peer callers.
 * Exposes ONLY non-sensitive metadata/capabilities (never patient sly_data).
 */
window.addEventListener("message", async (event) => {
  const msg = event.data;
  if (!msg || msg.protocol !== "oaw-action-bridge/v1") return;
  const replyPort = event.ports?.[0];
  const validOrigin =
    typeof event.origin === "string" &&
    (/^https:\/\//i.test(event.origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(event.origin));
  if (!replyPort && !validOrigin) return;
  const respond = (payload) => {
    if (replyPort) replyPort.postMessage(payload);
    else event.source?.postMessage(payload, event.origin);
  };

  if (msg.type === "list_actions") {
    respond({
      ok: true,
      network: "clearbill_desk",
      actions: [
        {
          name: "get_capabilities",
          effect: "read",
          description: "Returns ClearBill Desk supported CPT audit capabilities (zero PHI)."
        }
      ]
    });
  } else if (msg.type === "invoke" && msg.action === "get_capabilities") {
    respond({
      ok: true,
      result: {
        site: "ClearBill Desk",
        spec: "OAW MVP Profile 0.3",
        privacy: "sly_data deny-by-default; patient PHI never exposed over bridge",
        auditChecks: ["duplicate_cpt", "arithmetic_mismatch", "ncci_unbundling", "cms_markup_ratio"]
      }
    });
  } else {
    respond({ ok: false, reason: "Action not shared across origins." });
  }
});
