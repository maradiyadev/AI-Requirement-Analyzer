// ── Popup JS ─────────────────────────────────────────────────────────────────
// On every open, we restore full state from the service worker (chrome.storage.session).
// We NEVER create a new session if one already exists.

// ─── Local mirror of background state ────────────────────────────────────────
let localState = {
  meetingId: null,
  isRecording: false,
  sessionCreated: false,
  ambiguities: [],
  clarifications: {},        // ambiguityIndex → { answer, clarificationIndex }
  clarificationsList: [],    // ordered list matching backend clarifications[]
  requirements: [],
  baselineRequirements: null,
  baselineEvaluations: [],
  refinedEvaluations: [],
  comparisonData: null,
  transcript: "",
  dualTranscript: [],        // [{ speaker, text, timestamp }]
  currentSpeaker: "mic",     // "mic" | "client"
  splitView: false,          // transcript view mode
  ambiguityQueue: []         // pending live ambiguities to show in modal
};

// ─── DOM ─────────────────────────────────────────────────────────────────────
const $  = (id) => document.getElementById(id);
const $$ = (sel) => document.querySelectorAll(sel);

const btnStart       = $("btn-start");
const btnStop        = $("btn-stop");
const btnAnalyze     = $("btn-analyze");
const btnBaseline    = $("btn-baseline");
const btnEvalBase    = $("btn-eval-baseline");
const btnEvalRefined = $("btn-eval-refined");
const btnCompare     = $("btn-compare");
const btnExport      = $("btn-export");
const btnReset       = $("btn-reset");
const btnSpeaker     = $("btn-speaker");
const btnViewToggle  = $("btn-view-toggle");

const transcriptBox   = $("transcript-box");
const dualTranscript  = $("dual-transcript");
const clientTranscript = $("client-transcript");
const micTranscript   = $("mic-transcript");
const interimBanner   = $("interim-banner");
const ambiguitiesList = $("ambiguities-list");
const requirementsList= $("requirements-list");
const baselineList    = $("baseline-list");
const evalOutput      = $("eval-output");
const statusText      = $("status-text");
const statusBar       = $("status-bar");
const spinnerOverlay  = $("spinner");
const spinnerLabel    = $("spinner-label");
const toast           = $("toast");

// Modal elements
const clarificationModal = $("clarification-modal");
const modalPhrase        = $("modal-phrase");
const modalReason        = $("modal-reason");
const modalQuestion      = $("modal-question");
const modalSeverity      = $("modal-severity");
const modalQueueCount    = $("modal-queue-count");
const modalAnswer        = $("modal-answer");
const modalSkip          = $("modal-skip");
const modalSubmit        = $("modal-submit");

// ─── Utilities ────────────────────────────────────────────────────────────────

function setStatus(text, type = "idle") {
  statusText.textContent = text;
  statusBar.className = `status-bar status-${type}`;
}

function showSpinner(label = "Working…") {
  spinnerLabel.textContent = label;
  spinnerOverlay.classList.remove("hidden");
}

function hideSpinner() {
  spinnerOverlay.classList.add("hidden");
}

let toastTimer = null;
function showToast(msg, type = "ok") {
  clearTimeout(toastTimer);
  toast.textContent = msg;
  toast.className = `toast toast-${type}`;
  toastTimer = setTimeout(() => { toast.className = "toast hidden"; }, 3500);
}

function send(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        resolve(response);
      }
    });
  });
}

function enable(btn, on) { btn.disabled = !on; }

function switchTab(name) {
  $$(".tab").forEach(t => t.classList.toggle("active", t.dataset.tab === name));
  $$(".tab-content").forEach(c => c.classList.toggle("hidden", c.id !== `tab-${name}`));
}

// ─── Tab Switching ────────────────────────────────────────────────────────────

$$(".tab").forEach((tab) => {
  tab.addEventListener("click", () => switchTab(tab.dataset.tab));
});

// ─── Speaker Toggle ───────────────────────────────────────────────────────────

btnSpeaker.addEventListener("click", async () => {
  const prevSpeaker = localState.currentSpeaker;
  const newSpeaker  = prevSpeaker === "mic" ? "client" : "mic";
  localState.currentSpeaker = newSpeaker;

  // Update button label + style
  btnSpeaker.textContent = newSpeaker === "mic" ? "🎙️ Mic" : "🖥️ Client";
  btnSpeaker.classList.toggle("speaker-client", newSpeaker === "client");

  // Only flush + analyze when switching CLIENT → MIC.
  // At that point the client has finished speaking — analyze what they said.
  if (prevSpeaker === "client") {
    send({ type: "SPEAKER_CHANGED" });
  }

  // Notify content script so future chunks are tagged with the new speaker
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  chrome.tabs.sendMessage(tab.id, { type: "SET_SPEAKER", speaker: newSpeaker }, () => {
    chrome.runtime.lastError; // suppress if content not injected yet
  });
});

// ─── View Toggle (Unified ↔ Split) ───────────────────────────────────────────

btnViewToggle.addEventListener("click", () => {
  localState.splitView = !localState.splitView;
  if (localState.splitView) {
    transcriptBox.classList.add("hidden");
    dualTranscript.classList.remove("hidden");
    btnViewToggle.textContent = "≡ Unified";
    renderDualTranscript();
  } else {
    transcriptBox.classList.remove("hidden");
    dualTranscript.classList.add("hidden");
    btnViewToggle.textContent = "⊞ Split";
  }
});

// ─── Restore UI from persisted state ─────────────────────────────────────────
// Called on every popup open. Syncs localState from SW storage and redraws.

async function restoreFromBackground() {
  const res = await send({ type: "GET_STATE" });
  if (!res?.ok || !res.state) return false;

  const s = res.state;

  // If no session exists yet, we need to create one fresh
  if (!s.meetingId) return false;

  // Hydrate localState
  localState.meetingId       = s.meetingId;
  localState.sessionCreated  = true;
  localState.isRecording     = s.isRecording;
  localState.transcript      = s.transcript || "";
  localState.ambiguities     = s.ambiguities || [];
  localState.clarificationsList = s.clarifications || [];
  localState.requirements    = s.requirements || [];
  localState.baselineRequirements = s.baselineRequirements || null;
  localState.baselineEvaluations  = s.baselineEvaluations  || [];
  localState.refinedEvaluations   = s.refinedEvaluations   || [];
  localState.dualTranscript  = s.dualTranscript || [];

  // Rebuild clarifications map from ordered list
  // We stored them as { ambiguity_index → { answer, clarificationIndex } }
  // The backend just stores the list; we need to reconcile via ambiguities + clarifications.
  // Simplest approach: treat clarifications list index as clarificationIndex,
  // and use the original_phrase to match back to ambiguity index.
  localState.clarifications = {};
  (s.clarifications || []).forEach((c, clarIdx) => {
    // find the ambiguity whose phrase matches this clarification's original_phrase
    const ambIdx = (s.ambiguities || []).findIndex(a => a.phrase === c.original_phrase);
    if (ambIdx !== -1) {
      localState.clarifications[ambIdx] = { answer: c.answer, clarificationIndex: clarIdx };
    }
  });

  // Redraw everything
  renderAll();
  syncButtons();

  if (s.isRecording) {
    setStatus("🔴 Recording in progress…", "rec");
  } else if (s.transcript) {
    setStatus("Session active — ready to continue", "ready");
  } else {
    setStatus("Session restored — click Record to start", "ready");
  }

  return true;
}

function renderAll() {
  // Transcript
  if (localState.transcript.trim()) {
    transcriptBox.textContent = localState.transcript;
    transcriptBox.classList.remove("placeholder");
    transcriptBox.scrollTop = transcriptBox.scrollHeight;
  }

  if (localState.dualTranscript.length && localState.splitView) {
    renderDualTranscript();
  }

  if (localState.ambiguities.length) renderAmbiguities();
  if (localState.requirements.length) renderRefinedRequirements();
  if (localState.baselineRequirements) renderBaselineRequirements();

  if (localState.baselineEvaluations.length || localState.refinedEvaluations.length) {
    renderEvaluation();
  }
}

function syncButtons() {
  const hasSession    = !!localState.meetingId;
  const hasTranscript = localState.transcript.trim().length > 0;
  const hasAmbig      = localState.ambiguities.length > 0;
  const hasReqs       = localState.requirements.length > 0;
  const hasBaseline   = !!localState.baselineRequirements;
  const hasBaseEval   = localState.baselineEvaluations.length > 0;
  const hasRefEval    = localState.refinedEvaluations.length > 0;
  const rec           = localState.isRecording;

  enable(btnStart,       hasSession && !rec);
  enable(btnStop,        hasSession && rec);
  enable(btnAnalyze,     hasSession && hasTranscript && !rec);
  enable(btnBaseline,    hasSession && hasAmbig);
  enable(btnEvalBase,    hasSession && hasBaseline);
  enable(btnEvalRefined, hasSession && hasReqs);
  enable(btnCompare,     hasBaseEval && hasRefEval);
  btnExport.disabled = !hasTranscript;
}

// ─── Boot: restore or create session ─────────────────────────────────────────

async function boot() {
  showSpinner("Loading session…");
  try {
    const restored = await restoreFromBackground();
    if (!restored) {
      // No existing session — create one
      await createSession();
    }
  } finally {
    hideSpinner();
  }
}

async function createSession() {
  setStatus("Creating session…", "busy");
  try {
    const res = await send({ type: "CREATE_SESSION" });
    if (!res?.ok) throw new Error(res?.error || "Failed to create session");
    localState.meetingId = res.meetingId;
    localState.sessionCreated = true;
    syncButtons();
    setStatus("Session ready — click Record", "ready");
    showToast("✅ Session created");
  } catch (e) {
    setStatus("Backend unreachable — is FastAPI running on :8000?", "error");
    showToast("❌ " + e.message, "error");
  }
}

// ─── Recording Controls ───────────────────────────────────────────────────────

btnStart.addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  // Always try injecting — double-injection is guarded in content.js
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
  } catch (_) {}

  await send({ type: "SET_RECORDING", value: true });

  chrome.tabs.sendMessage(tab.id, { type: "START_RECORDING" }, (res) => {
    if (chrome.runtime.lastError) {
      setStatus("Could not reach Zoom tab — make sure you're on zoom.us", "error");
      send({ type: "SET_RECORDING", value: false });
      return;
    }
    localState.isRecording = true;
    transcriptBox.classList.remove("placeholder");
    syncButtons();
    setStatus("🔴 Recording…", "rec");
  });
});

btnStop.addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  // Tell content script to stop (best-effort)
  chrome.tabs.sendMessage(tab.id, { type: "STOP_RECORDING" }, () => {
    chrome.runtime.lastError; // suppress error if tab closed
  });

  await send({ type: "SET_RECORDING", value: false });
  localState.isRecording = false;
  interimBanner.classList.add("hidden");
  syncButtons();
  setStatus("Stopped — click Analyze to process", "ready");
});

// ─── Inbound messages (from background or content) ────────────────────────────

chrome.runtime.onMessage.addListener((msg) => {
  switch (msg.type) {

    case "TRANSCRIPT_UPDATED": {
      localState.transcript = msg.payload.transcript;
      transcriptBox.textContent = localState.transcript;
      transcriptBox.classList.remove("placeholder");
      transcriptBox.scrollTop = transcriptBox.scrollHeight;

      // Sync dual transcript if provided
      if (msg.payload.dualTranscript) {
        localState.dualTranscript = msg.payload.dualTranscript;
        if (localState.splitView) renderDualTranscript();
      }
      syncButtons();
      break;
    }

    case "INTERIM_TRANSCRIPT": {
      interimBanner.textContent = "🎙 " + msg.text;
      interimBanner.classList.remove("hidden");
      clearTimeout(window._interimTimer);
      window._interimTimer = setTimeout(() => interimBanner.classList.add("hidden"), 3000);
      break;
    }

    case "CONTENT_ERROR":
      setStatus(msg.message, "error");
      showToast("❌ " + msg.message, "error");
      localState.isRecording = false;
      syncButtons();
      break;

    case "RECOGNITION_STARTED":
      setStatus("🔴 Listening…", "rec");
      break;

    case "LIVE_AMBIGUITY_FOUND": {
      const { ambiguity, ambiguityIndex } = msg.payload;
      // Dedup by phrase before queuing
      const alreadyQueued = localState.ambiguityQueue.some(q => q.ambiguity.phrase === ambiguity.phrase);
      const alreadyAnswered = !!localState.clarifications[ambiguityIndex];
      if (!alreadyQueued && !alreadyAnswered) {
        localState.ambiguityQueue.push({ ambiguity, ambiguityIndex });
        // Merge into ambiguities list for the Ambiguities tab
        const exists = localState.ambiguities.some(a => a.phrase === ambiguity.phrase);
        if (!exists) {
          localState.ambiguities.push(ambiguity);
        }
        syncButtons();
        // Show modal immediately if none is already showing
        if (clarificationModal.classList.contains("hidden")) {
          showNextModal();
        }
      }
      break;
    }
  }
});

// ─── Analyze ──────────────────────────────────────────────────────────────────

btnAnalyze.addEventListener("click", async () => {
  if (!localState.transcript.trim()) { showToast("No transcript yet", "error"); return; }
  showSpinner("Analyzing ambiguities…");
  try {
    const res = await send({ type: "ANALYZE" });
    if (!res?.ok) throw new Error(res?.error);
    localState.ambiguities = res.ambiguities || [];
    localState.clarifications = {};
    renderAmbiguities();
    syncButtons();
    switchTab("ambiguities");
    showToast(`✅ Found ${localState.ambiguities.length} issue(s)`);
    setStatus("Analysis complete", "ready");
  } catch (e) {
    showToast("❌ " + e.message, "error");
  } finally {
    hideSpinner();
  }
});

// ─── Baseline ─────────────────────────────────────────────────────────────────

btnBaseline.addEventListener("click", async () => {
  showSpinner("Generating baseline requirements…");
  try {
    const res = await send({ type: "GENERATE_BASELINE" });
    if (!res?.ok) throw new Error(res?.error);
    localState.baselineRequirements = res.baseline;
    renderBaselineRequirements();
    syncButtons();
    showToast("✅ Baseline generated");
  } catch (e) {
    showToast("❌ " + e.message, "error");
  } finally {
    hideSpinner();
  }
});

// ─── Clarification Submission ─────────────────────────────────────────────────

async function submitClarification(ambiguityIndex, answer) {
  showSpinner("Submitting clarification…");
  try {
    const res = await send({ type: "SUBMIT_CLARIFICATION", ambiguityIndex, answer });
    if (!res?.ok) throw new Error(res?.error);

    const clarIdx = res.clarificationIndex ?? (localState.clarificationsList?.length ?? 0);
    localState.clarifications[ambiguityIndex] = { answer, clarificationIndex: clarIdx };

    // Immediately refine
    await refineRequirement(clarIdx);
    renderAmbiguities(); // re-render to show answered badge
    syncButtons();
  } catch (e) {
    showToast("❌ " + e.message, "error");
    // Re-enable input so user can retry
    const input = $(`input-${ambiguityIndex}`);
    const btn   = document.querySelector(`[data-idx="${ambiguityIndex}"]`);
    if (input) input.disabled = false;
    if (btn)   btn.disabled   = false;
  } finally {
    hideSpinner();
  }
}

async function refineRequirement(clarificationIndex) {
  showSpinner("Refining requirement…");
  try {
    const res = await send({ type: "REFINE_REQUIREMENT", clarificationIndex });
    if (!res?.ok) throw new Error(res?.error);
    if (res.requirement) {
      localState.requirements.push(res.requirement);
      renderRefinedRequirements();
      syncButtons();
      showToast("✅ Requirement refined");
      setStatus("Requirement added", "ready");
    }
  } catch (e) {
    showToast("❌ Refine failed: " + e.message, "error");
  } finally {
    hideSpinner();
  }
}

// ─── Evaluation ───────────────────────────────────────────────────────────────

btnEvalBase.addEventListener("click", async () => {
  showSpinner("Evaluating baseline…");
  try {
    const res = await send({ type: "EVALUATE_BASELINE" });
    if (!res?.ok) throw new Error(res?.error);
    localState.baselineEvaluations = res.evaluations || [];
    renderEvaluation();
    syncButtons();
    showToast("✅ Baseline evaluation done");
  } catch (e) {
    showToast("❌ " + e.message, "error");
  } finally {
    hideSpinner();
  }
});

btnEvalRefined.addEventListener("click", async () => {
  showSpinner("Evaluating refined requirements…");
  try {
    const res = await send({ type: "EVALUATE_REFINED" });
    if (!res?.ok) throw new Error(res?.error);
    localState.refinedEvaluations = res.evaluations || [];
    renderEvaluation();
    syncButtons();
    showToast("✅ Refined evaluation done");
  } catch (e) {
    showToast("❌ " + e.message, "error");
  } finally {
    hideSpinner();
  }
});

btnCompare.addEventListener("click", async () => {
  showSpinner("Computing comparison…");
  try {
    const res = await send({ type: "GET_COMPARISON" });
    localState.comparisonData = res;
    renderComparison(res);
    showToast("✅ Comparison ready");
  } catch (e) {
    showToast("❌ " + e.message, "error");
  } finally {
    hideSpinner();
  }
});

// ─── Reset ────────────────────────────────────────────────────────────────────

btnReset.addEventListener("click", async () => {
  if (!confirm("Reset session? All transcript and requirement data will be cleared.")) return;

  // Stop any active recording first
  if (localState.isRecording) {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    chrome.tabs.sendMessage(tab.id, { type: "STOP_RECORDING" }, () => chrome.runtime.lastError);
  }

  await send({ type: "RESET" });

  // Reset local state fully
  localState = {
    meetingId: null, isRecording: false, sessionCreated: false,
    ambiguities: [], clarifications: {}, clarificationsList: [],
    requirements: [], baselineRequirements: null,
    baselineEvaluations: [], refinedEvaluations: [],
    comparisonData: null, transcript: "",
    dualTranscript: [], currentSpeaker: "mic",
    splitView: false, ambiguityQueue: []
  };

  // Reset UI
  transcriptBox.textContent = "Transcript will appear here once recording starts…";
  transcriptBox.classList.add("placeholder");
  transcriptBox.classList.remove("hidden");
  dualTranscript.classList.add("hidden");
  clientTranscript.innerHTML = "";
  micTranscript.innerHTML    = "";
  ambiguitiesList.innerHTML  = '<p class="placeholder-text">Run Analyze first to detect ambiguous statements.</p>';
  requirementsList.innerHTML = '<p class="placeholder-text">Answer clarification questions to generate refined requirements.</p>';
  baselineList.innerHTML     = '<p class="placeholder-text">Generate baseline first.</p>';
  evalOutput.innerHTML       = '<p class="placeholder-text">Evaluate requirements to see scores.</p>';
  interimBanner.classList.add("hidden");
  clarificationModal.classList.add("hidden");
  btnSpeaker.textContent = "🎙️ Mic";
  btnSpeaker.classList.remove("speaker-client");
  btnViewToggle.textContent = "⊞ Split";

  syncButtons();
  setStatus("Resetting…", "idle");

  // Create a fresh session
  await createSession();
});

// ─── Export ───────────────────────────────────────────────────────────────────

btnExport.addEventListener("click", async () => {
  // Pull latest transcript from background in case popup was closed during recording
  const res = await send({ type: "GET_STATE" });
  const fullTranscript = res?.state?.transcript || localState.transcript;

  const lines = [];
  const hr = "─".repeat(60);

  lines.push("AI REQUIREMENT ANALYZER — SESSION EXPORT");
  lines.push(`Generated: ${new Date().toLocaleString()}`);
  lines.push(hr);

  lines.push("\n## TRANSCRIPT\n");
  lines.push(fullTranscript || "(none)");

  // Dual transcript by speaker
  if (localState.dualTranscript && localState.dualTranscript.length) {
    lines.push(`\n${hr}\n## DUAL TRANSCRIPT\n`);
    lines.push("=== CLIENT (Far-end / Tab audio) ===");
    const clientLines = localState.dualTranscript.filter(e => e.speaker === "client");
    clientLines.length
      ? clientLines.forEach(e => lines.push(`  [${e.timestamp.slice(11, 19)}] ${e.text}`))
      : lines.push("  (none)");
    lines.push("\n=== MIC (Local / Questioner) ===");
    const micLines = localState.dualTranscript.filter(e => e.speaker === "mic");
    micLines.length
      ? micLines.forEach(e => lines.push(`  [${e.timestamp.slice(11, 19)}] ${e.text}`))
      : lines.push("  (none)");
  }

  lines.push(`\n${hr}\n## AMBIGUITIES DETECTED (${localState.ambiguities.length})\n`);
  localState.ambiguities.forEach((a, i) => {
    lines.push(`[${i + 1}] ${a.phrase}  [${a.severity.toUpperCase()}]`);
    lines.push(`    Reason:   ${a.reason}`);
    lines.push(`    Missing:  ${a.missing_information}`);
    lines.push(`    Question: ${a.question}`);
    const cl = localState.clarifications[i];
    if (cl) lines.push(`    Answer:   ${cl.answer}`);
    lines.push("");
  });

  lines.push(`${hr}\n## REFINED REQUIREMENTS (${localState.requirements.length})\n`);
  localState.requirements.forEach((r) => {
    lines.push(`${r.id}  [${r.type}]  ${r.category}`);
    lines.push(`  ${r.statement}`);
    lines.push("");
  });

  if (localState.baselineRequirements) {
    const b = localState.baselineRequirements;
    const fr  = b.functional_requirements || [];
    const nfr = b.non_functional_requirements || [];
    lines.push(`${hr}\n## BASELINE REQUIREMENTS (${fr.length + nfr.length})\n`);
    [...fr, ...nfr].forEach((r) => {
      const tag = r.id.startsWith("NFR") ? "NFR" : "FR";
      lines.push(`${r.id}  [${tag}]  ${r.category}${r.needs_clarification ? "  ⚠ needs clarification" : ""}`);
      lines.push(`  ${r.statement}`);
      lines.push("");
    });
  }

  if (localState.comparisonData) {
    const s = localState.comparisonData.summary;
    lines.push(`${hr}\n## QUALITY COMPARISON\n`);
    lines.push(`Baseline Average : ${s.baseline_average} / 5`);
    lines.push(`Refined Average  : ${s.refined_average} / 5`);
    lines.push(`Improvement      : +${s.absolute_improvement} (${s.percentage_improvement}%)`);
    if (localState.comparisonData.dimensions) {
      lines.push("\nDimension Breakdown:");
      Object.entries(localState.comparisonData.dimensions).forEach(([dim, d]) => {
        const sign = d.improvement >= 0 ? "+" : "";
        lines.push(`  ${dim.padEnd(16)} Baseline: ${d.baseline}   Refined: ${d.refined}   Δ ${sign}${d.improvement}`);
      });
    }
  }

  const blob = new Blob([lines.join("\n")], { type: "text/plain" });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement("a");
  a.href     = url;
  a.download = `requirements_${new Date().toISOString().slice(0, 10)}.txt`;
  a.click();
  URL.revokeObjectURL(url);
  showToast("📄 Exported");
});

// ─── Renderers ────────────────────────────────────────────────────────────────

// ─── Dual Transcript Renderer ─────────────────────────────────────────────────

function renderDualTranscript() {
  const entries = localState.dualTranscript || [];
  const clientEntries = entries.filter(e => e.speaker === "client");
  const micEntries    = entries.filter(e => e.speaker === "mic");

  const toHtml = (list) => list.length
    ? list.map(e => `<div class="lane-entry">${escHtml(e.text)}</div>`).join("")
    : `<span style="color:var(--text2);font-style:italic;font-size:11px">Nothing tagged here yet.</span>`;

  clientTranscript.innerHTML = toHtml(clientEntries);
  micTranscript.innerHTML    = toHtml(micEntries);

  clientTranscript.scrollTop = clientTranscript.scrollHeight;
  micTranscript.scrollTop    = micTranscript.scrollHeight;
}

// ─── Live Clarification Modal ─────────────────────────────────────────────────

let _modalCurrentItem = null;

function showNextModal() {
  if (localState.ambiguityQueue.length === 0) {
    clarificationModal.classList.add("hidden");
    _modalCurrentItem = null;
    return;
  }

  _modalCurrentItem = localState.ambiguityQueue[0];
  const { ambiguity, ambiguityIndex } = _modalCurrentItem;
  const remaining = localState.ambiguityQueue.length;

  modalPhrase.textContent   = `"${ambiguity.phrase}"`;
  modalReason.textContent   = ambiguity.reason || "";
  modalQuestion.textContent = "❓ " + (ambiguity.question || "");
  modalSeverity.textContent = ambiguity.severity || "medium";
  modalSeverity.className   = `severity-badge sev-${ambiguity.severity || "medium"}`;
  modalQueueCount.textContent = remaining > 1 ? `+${remaining - 1} more` : "";
  modalAnswer.value = "";

  clarificationModal.classList.remove("hidden");
  setTimeout(() => modalAnswer.focus(), 100);
}

modalSubmit.addEventListener("click", async () => {
  if (!_modalCurrentItem) return;
  const answer = modalAnswer.value.trim();
  if (!answer) { showToast("Please type an answer", "error"); return; }

  const { ambiguityIndex } = _modalCurrentItem;

  // Remove from queue
  localState.ambiguityQueue.shift();
  clarificationModal.classList.add("hidden");

  // Submit and refine (reuse existing flow)
  await submitClarification(ambiguityIndex, answer);
  renderAmbiguities(); // update Ambiguities tab badge
  showToast("✅ Clarification captured");

  // Show next in queue after a brief delay
  setTimeout(showNextModal, 400);
});

modalSkip.addEventListener("click", () => {
  if (!_modalCurrentItem) return;
  // Move to end of queue (user can answer later from the Ambiguities tab)
  const item = localState.ambiguityQueue.shift();
  clarificationModal.classList.add("hidden");
  showToast("⏭ Skipped — answer it in the Issues tab", "ok");

  // Show next in queue
  setTimeout(showNextModal, 300);
});

function renderAmbiguities() {
  if (!localState.ambiguities.length) {
    ambiguitiesList.innerHTML = '<p class="placeholder-text">No ambiguities detected.</p>';
    return;
  }

  ambiguitiesList.innerHTML = localState.ambiguities.map((a, i) => {
    const cl      = localState.clarifications[i];
    const answered = !!cl;

    const answerSection = answered
      ? `<div class="answered-badge">✅ Answered: "${escHtml(cl.answer)}"</div>`
      : `<div class="clarify-row">
           <input class="clarify-input" id="input-${i}" type="text" placeholder="Type your answer…" />
           <button class="btn-clarify" data-idx="${i}">Submit</button>
         </div>`;

    return `
      <div class="ambiguity-card">
        <div class="amb-header">
          <span class="amb-index">#${i + 1}</span>
          <span class="severity-badge sev-${a.severity}">${a.severity}</span>
        </div>
        <div class="amb-phrase">"${escHtml(a.phrase)}"</div>
        <div class="amb-reason">${escHtml(a.reason)}</div>
        <div class="amb-question">❓ ${escHtml(a.question)}</div>
        ${answerSection}
      </div>`;
  }).join("");

  ambiguitiesList.querySelectorAll(".btn-clarify").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx   = parseInt(btn.dataset.idx, 10);
      const input = $(`input-${idx}`);
      const ans   = input ? input.value.trim() : "";
      if (!ans) { showToast("Please type an answer", "error"); return; }
      btn.disabled   = true;
      input.disabled = true;
      submitClarification(idx, ans);
    });
  });
}

function renderRefinedRequirements() {
  if (!localState.requirements.length) {
    requirementsList.innerHTML = '<p class="placeholder-text">No refined requirements yet.</p>';
    return;
  }
  requirementsList.innerHTML = localState.requirements.map((r) => {
    const cls   = r.type === "Functional Requirement" ? "type-fr" : "type-nfr";
    const short = r.type === "Functional Requirement" ? "FR" : "NFR";
    return `
      <div class="req-card">
        <div class="req-id">${r.id || ""}</div>
        <div class="req-statement">${escHtml(r.statement)}</div>
        <div class="req-meta">
          <span class="req-type-badge ${cls}">${short}</span>
          <span class="req-cat">${escHtml(r.category || "")}</span>
        </div>
      </div>`;
  }).join("");
}

function renderBaselineRequirements() {
  const b = localState.baselineRequirements;
  if (!b) { baselineList.innerHTML = '<p class="placeholder-text">No baseline yet.</p>'; return; }

  const items = [
    ...(b.functional_requirements || []).map(r => ({ ...r, _tag: "FR" })),
    ...(b.non_functional_requirements || []).map(r => ({ ...r, _tag: "NFR" }))
  ];

  if (!items.length) {
    baselineList.innerHTML = '<p class="placeholder-text">No baseline requirements extracted.</p>';
    return;
  }

  baselineList.innerHTML = items.map(r => `
    <div class="req-card">
      <div class="req-id">${r.id}</div>
      <div class="req-statement">${escHtml(r.statement)}</div>
      <div class="req-meta">
        <span class="req-type-badge ${r._tag === "FR" ? "type-fr" : "type-nfr"}">${r._tag}</span>
        <span class="req-cat">${escHtml(r.category || "")}</span>
      </div>
      ${r.needs_clarification ? '<div class="needs-clarification">⚠ Needs clarification</div>' : ""}
    </div>`).join("");
}

function renderEvaluation() {
  let html = "";

  if (localState.baselineEvaluations.length) {
    html += `<div class="eval-section-title">Baseline Evaluations</div>`;
    html += localState.baselineEvaluations.map(e => evalCard(e, "baseline")).join("");
  }

  if (localState.refinedEvaluations.length) {
    html += `<div class="eval-section-title">Refined Evaluations</div>`;
    html += localState.refinedEvaluations.map(e => evalCard(e, "refined")).join("");
  }

  if (!html) html = '<p class="placeholder-text">Evaluate requirements to see scores.</p>';
  evalOutput.innerHTML = html;
}

function evalCard(e, mode) {
  const dims = ["completeness","clarity","unambiguity","testability","measurability","consistency"];
  const col  = e.overall_score >= 4 ? "var(--accent2)" : e.overall_score >= 3 ? "var(--warn)" : "var(--danger)";
  return `
    <div class="req-card" style="margin-bottom:10px;">
      <div class="req-id" style="display:flex;justify-content:space-between">
        <span>${e.requirement_id || ""}</span>
        <span style="color:${col};font-size:14px;font-weight:700">${e.overall_score}/5</span>
      </div>
      <div style="margin:6px 0;font-size:11px;color:var(--text2)">${escHtml(e.statement || "")}</div>
      ${dims.map(d => {
        const score = e.scores?.[d] || 0;
        const pct   = (score / 5) * 100;
        return `
          <div style="display:flex;align-items:center;gap:6px;margin-bottom:3px;font-size:11px;">
            <span style="width:90px;color:var(--text2);text-transform:capitalize">${d}</span>
            <div class="bar-container" style="flex:1">
              <div class="bar-fill ${mode === "refined" ? "bar-refined" : ""}" style="width:${pct}%"></div>
            </div>
            <span style="width:20px;text-align:right;color:var(--text)">${score}</span>
          </div>`;
      }).join("")}
    </div>`;
}

function renderComparison({ summary, dimensions }) {
  const s  = summary;
  const imp = s.absolute_improvement;
  const sign = imp >= 0 ? "+" : "";

  let html = `
    <div class="comparison-box">
      <div class="comparison-title">📊 Overall Quality Comparison</div>
      <div class="big-scores">
        <div class="big-score-box">
          <div class="big-score-label">Baseline</div>
          <div class="big-score-value score-baseline-val">${s.baseline_average}</div>
        </div>
        <div class="big-score-box">
          <div class="big-score-label">Refined</div>
          <div class="big-score-value score-refined-val">${s.refined_average}</div>
        </div>
        <div class="big-score-box">
          <div class="big-score-label">Improvement</div>
          <div class="big-score-value score-improvement">${sign}${imp}</div>
        </div>
      </div>
      <div style="font-size:11px;color:var(--text2);text-align:center">
        ${sign}${s.percentage_improvement}% relative improvement
      </div>
    </div>`;

  if (dimensions) {
    html += `<div class="comparison-box"><div class="comparison-title">Dimension Breakdown</div>`;
    Object.entries(dimensions).forEach(([dim, d]) => {
      const ds = d.improvement >= 0 ? "+" : "";
      const dc = d.improvement > 0 ? "delta-pos" : d.improvement < 0 ? "delta-neg" : "delta-neu";
      html += `
        <div style="margin-bottom:10px;">
          <div style="display:flex;justify-content:space-between;font-size:11px;margin-bottom:3px;">
            <span style="text-transform:capitalize;color:var(--text)">${dim}</span>
            <span class="${dc}">${ds}${d.improvement}</span>
          </div>
          <div style="display:flex;gap:6px;align-items:center;font-size:10px;color:var(--text2)">
            <span>Baseline</span>
            <div class="bar-container" style="flex:1">
              <div class="bar-fill" style="width:${(d.baseline/5)*100}%"></div>
            </div>
            <span>${d.baseline}</span>
          </div>
          <div style="display:flex;gap:6px;align-items:center;font-size:10px;color:var(--text2);margin-top:2px">
            <span style="color:var(--accent2)">Refined</span>
            <div class="bar-container" style="flex:1">
              <div class="bar-fill bar-refined" style="width:${(d.refined/5)*100}%"></div>
            </div>
            <span>${d.refined}</span>
          </div>
        </div>`;
    });
    html += `</div>`;
  }

  evalOutput.innerHTML = html;
  switchTab("evaluation");
}

// ─── Escape ───────────────────────────────────────────────────────────────────

function escHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ─── Boot ─────────────────────────────────────────────────────────────────────

boot();
