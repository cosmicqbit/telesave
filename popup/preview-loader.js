/*
 * Development helper: opening popup.html?preview=1 outside of Chrome's
 * extension context loads a small mock of the chrome.* APIs so the popup can
 * be previewed and tested from file:// or a local HTTP server. In the packed
 * extension this file is a no-op because the query parameter is absent.
 */
(function loadPreviewShim() {
  "use strict";
  let isPreview = false;
  try {
    isPreview = new URLSearchParams(location.search).has("preview");
  } catch (error) {
    isPreview = false;
  }
  if (!isPreview) return;
  const hasExtensionRuntime = !!(globalThis.chrome && globalThis.chrome.runtime && globalThis.chrome.runtime.id);
  if (hasExtensionRuntime) return;
  document.write('<script src="preview-shim.js"><\/script>');
})();
