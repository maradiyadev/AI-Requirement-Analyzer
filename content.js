// Content script — runs inside the Zoom tab
// Handles live audio capture via Web Speech API.
// Guards against double-injection with a sentinel flag.

if (typeof window.__reqAnalyzerInjected === "undefined") {
  window.__reqAnalyzerInjected = true;

  let recognition = null;
  let shouldBeListening = false;   // intent flag — survives recognition.onend restarts
  let pendingChunks = [];
  let flushTimer = null;
  let restartTimer = null;
  let currentSpeaker = "mic";      // "mic" (local user) or "client" (far-end / tab audio)

  // ─── Speech Recognition ─────────────────────────────────────────────────────

  function startRecognition() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      safeSend({ type: "CONTENT_ERROR", message: "Web Speech API not supported. Use Chrome." });
      return;
    }

    if (recognition) {
      try { recognition.abort(); } catch (_) {}
      recognition = null;
    }

    recognition = new SR();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = "en-US";
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      safeSend({ type: "RECOGNITION_STARTED" });
    };

    recognition.onresult = (event) => {
      let finalText = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        if (event.results[i].isFinal) {
          finalText += event.results[i][0].transcript + " ";
        }
      }
      if (finalText.trim()) {
        pendingChunks.push(finalText.trim());
        // Show interim in popup
        safeSend({ type: "INTERIM_TRANSCRIPT", text: finalText.trim() });
        scheduleFlush();
      }
    };

    recognition.onerror = (event) => {
      console.warn("[ReqAnalyzer]", event.error);
      switch (event.error) {
        case "not-allowed":
        case "service-not-allowed":
          shouldBeListening = false;
          safeSend({ type: "CONTENT_ERROR", message: "Microphone denied. Allow access and click Start again." });
          break;
        case "aborted":
          // We triggered this intentionally via stop — ignore
          break;
        case "no-speech":
        case "audio-capture":
        case "network":
          // Transient — will auto-restart via onend
          break;
        default:
          console.warn("[ReqAnalyzer] unhandled error:", event.error);
      }
    };

    recognition.onend = () => {
      if (shouldBeListening) {
        // Auto-restart after a short debounce (avoids rapid-fire on some Chrome versions)
        clearTimeout(restartTimer);
        restartTimer = setTimeout(() => {
          if (shouldBeListening && recognition) {
            try { recognition.start(); } catch (e) {
              console.warn("[ReqAnalyzer] restart failed:", e.message);
            }
          }
        }, 300);
      }
    };

    try {
      recognition.start();
    } catch (e) {
      console.error("[ReqAnalyzer] start failed:", e.message);
    }
  }

  function stopRecognition() {
    shouldBeListening = false;
    clearTimeout(restartTimer);
    if (recognition) {
      try { recognition.abort(); } catch (_) {}
      recognition = null;
    }
    clearTimeout(flushTimer);
    flushTimer = null;
    flushPending(); // send any buffered text before stopping
  }

  // ─── Chunk Flushing ───────────────────────────────────────────────────────

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushPending();
    }, 1500);
  }

  function flushPending() {
    if (pendingChunks.length === 0) return;
    const chunk = pendingChunks.join(" ");
    pendingChunks = [];
    // Fire-and-forget — background handles persistence
    chrome.runtime.sendMessage({ type: "APPEND_TRANSCRIPT", chunk, speaker: currentSpeaker }).catch(() => {});
  }

  // ─── Safe send (popup may be closed) ────────────────────────────────────────

  function safeSend(msg) {
    chrome.runtime.sendMessage(msg).catch(() => {});
  }

  // ─── Message Listener ─────────────────────────────────────────────────────

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    switch (msg.type) {
      case "START_RECORDING":
        shouldBeListening = true;
        startRecognition();
        sendResponse({ ok: true });
        break;

      case "STOP_RECORDING":
        stopRecognition();
        sendResponse({ ok: true });
        break;

      case "SET_SPEAKER":
        currentSpeaker = msg.speaker;   // "mic" or "client"
        sendResponse({ ok: true });
        break;

      case "PING":
        sendResponse({ ok: true, listening: shouldBeListening });
        break;
    }
    return true;
  });

  // Tell the popup the content script is alive
  safeSend({ type: "CONTENT_READY" });
}
