/* Microphone permission window: Chrome only shows the mic prompt on a real extension window, not the side panel. */
(() => {
  "use strict";

  const allowButton = document.getElementById("allow-button");
  const statusEl = document.getElementById("mic-status");

  async function requestMicrophone() {
    allowButton.disabled = true;
    statusEl.textContent = "Waiting for Chrome's microphone prompt…";
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of stream.getTracks()) track.stop();
      statusEl.textContent = "Microphone allowed. Listening starts in the side panel…";
      try {
        await chrome.runtime.sendMessage({ type: "AA_MIC_GRANTED" });
      } catch (_) {
        // the side panel will check the permission again when Speak is clicked
      }
      setTimeout(() => {
        try {
          window.close();
        } catch (_) {
          // ignore
        }
      }, 900);
    } catch (error) {
      const name = error && error.name ? error.name : "";
      const message = error && error.message ? error.message : String(error);
      if (name === "NotAllowedError" || name === "SecurityError") {
        statusEl.textContent = "Microphone was not allowed. Click “Allow microphone” again and choose Allow in the Chrome prompt.";
      } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
        statusEl.textContent = "No microphone was found on this computer. Connect a microphone, then try again.";
      } else {
        statusEl.textContent = "Microphone could not start: " + message;
      }
      allowButton.disabled = false;
      try {
        await chrome.runtime.sendMessage({ type: "AA_MIC_ERROR", error: message });
      } catch (_) {
        // ignore
      }
    }
  }

  allowButton.addEventListener("click", requestMicrophone);
})();
