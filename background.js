// Background Service Worker — MV3
// State is persisted in chrome.storage.session so it survives SW restarts.
const API_BASE = "http://localhost:8000";

const DEFAULT_STATE = {
  meetingId: null,
  transcript: "",
  ambiguities: [],
  clarifications: [],
  requirements: [],
  baselineRequirements: null,
  baselineEvaluations: [],
  refinedEvaluations: [],
  isRecording: false,
  sessionReady: false,
  dualTranscript: [],     // [{ speaker, text, timestamp }]
  liveWordCount: 0,       // running count since last live-analysis trigger
  liveChunkBuffer: []     // recent chunks for live analysis
};

// ─── Persistent State ─────────────────────────────────────────────────────────
// We never keep state only in a JS variable — always read from storage first
// so that a service-worker restart doesn't lose anything.

async function loadState() {
  const result = await chrome.storage.session.get("appState");
  return result.appState ? { ...DEFAULT_STATE, ...result.appState } : { ...DEFAULT_STATE };
}

async function saveState(state) {
  await chrome.storage.session.set({ appState: state });
}

async function patchState(patch) {
  const state = await loadState();
  const next = { ...state, ...patch };
  await saveState(next);
  return next;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function apiFetch(path, method = "GET", body = null) {
  const opts = {
    method,
    headers: { "Content-Type": "application/json" }
  };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(`${API_BASE}${path}`, opts);
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`HTTP ${res.status}: ${text}`);
  }
  return res.json();
}

function broadcast(type, payload) {
  chrome.runtime.sendMessage({ type, payload }).catch(() => {});
}

// ─── Session ──────────────────────────────────────────────────────────────────

async function createSession() {
  const data = await apiFetch("/meetings", "POST");
  await patchState({
    meetingId: data.meeting_id,
    sessionReady: true,
    transcript: "",
    ambiguities: [],
    clarifications: [],
    requirements: [],
    baselineRequirements: null,
    baselineEvaluations: [],
    refinedEvaluations: [],
    dualTranscript: [],
    liveWordCount: 0,
    liveChunkBuffer: []
  });
  return data.meeting_id;
}

// ─── Live Ambiguity Analysis ───────────────────────────────────────────────────

async function liveAnalyzeChunk(meetingId, chunk) {
  try {
    const data = await apiFetch(
      `/meetings/${meetingId}/live-analyze`,
      "POST",
      { meeting_id: meetingId, chunk }
    );
    const newAmbiguities = data.new_ambiguities || [];
    // Backend now returns the exact index each ambiguity occupies in
    // sessions[meeting_id]["ambiguities"] so submitClarification always works
    const backendIndices = data.ambiguity_indices || [];

    if (newAmbiguities.length === 0) return;

    // Merge into the SW-persisted ambiguities list (dedup by phrase)
    const state = await loadState();
    const existing = state.ambiguities || [];
    const existingPhrases = new Set(existing.map(a => a.phrase));
    const merged = [...existing];
    for (const amb of newAmbiguities) {
      if (!existingPhrases.has(amb.phrase)) {
        merged.push(amb);
        existingPhrases.add(amb.phrase);
      }
    }
    await patchState({ ambiguities: merged });

    // Broadcast using backend-authoritative index so submitClarification matches
    newAmbiguities.forEach((amb, i) => {
      const backendIdx = backendIndices[i] ?? merged.findIndex(a => a.phrase === amb.phrase);
      broadcast("LIVE_AMBIGUITY_FOUND", { ambiguity: amb, ambiguityIndex: backendIdx });
    });
  } catch (err) {
    // Live analysis failure is non-fatal — log quietly
    console.warn("[ReqAnalyzer] live-analyze error:", err.message);
  }
}

// ─── Flush buffer and trigger live analysis immediately (e.g. on speaker change)
async function flushAndAnalyze() {
  const state = await loadState();
  if (!state.meetingId) return;
  const buffer = state.liveChunkBuffer || [];
  if (buffer.length === 0) return;

  const chunk = buffer.join(" ");
  await patchState({ liveWordCount: 0, liveChunkBuffer: [] });
  await liveAnalyzeChunk(state.meetingId, chunk);
}

// ─── Transcript ───────────────────────────────────────────────────────────────

async function appendTranscript(chunk, speaker = "mic") {
  // Always load from storage — SW may have restarted
  const state = await loadState();
  if (!state.meetingId) return;

  // Accumulate in storage
  const newTranscript = state.transcript
    ? state.transcript + "\n" + chunk
    : chunk;

  // Build dual transcript entry
  const entry = {
    speaker,
    text: chunk,
    timestamp: new Date().toISOString()
  };
  const newDualTranscript = [...(state.dualTranscript || []), entry];

  // Count new words for live-analysis trigger (15-word threshold)
  const wordCount = chunk.trim().split(/\s+/).filter(Boolean).length;
  const newLiveWordCount = (state.liveWordCount || 0) + wordCount;
  const newLiveChunkBuffer = [...(state.liveChunkBuffer || []), chunk];

  let triggerChunk = null;
  let resetWordCount = newLiveWordCount;
  let resetBuffer = newLiveChunkBuffer;

  if (newLiveWordCount >= 15) {
    triggerChunk = newLiveChunkBuffer.join(" ");
    resetWordCount = 0;
    resetBuffer = [];
  }

  await patchState({
    transcript: newTranscript,
    dualTranscript: newDualTranscript,
    liveWordCount: resetWordCount,
    liveChunkBuffer: resetBuffer
  });

  // Push full transcript to backend (idempotent overwrite)
  await apiFetch("/meetings/transcript", "POST", {
    meeting_id: state.meetingId,
    transcript: newTranscript.trim(),
    speaker
  });

  broadcast("TRANSCRIPT_UPDATED", {
    transcript: newTranscript.trim(),
    dualTranscript: newDualTranscript
  });

  // Trigger live analysis after threshold
  if (triggerChunk) {
    await liveAnalyzeChunk(state.meetingId, triggerChunk);
  }
}

// ─── Analysis ─────────────────────────────────────────────────────────────────

async function analyzeMeeting() {
  const state = await loadState();
  if (!state.meetingId) throw new Error("No active session");
  const data = await apiFetch(`/meetings/${state.meetingId}/analyze`, "POST");
  const ambiguities = data.analysis?.ambiguities || [];
  await patchState({ ambiguities });
  broadcast("ANALYSIS_DONE", { ambiguities });
  return ambiguities;
}

async function generateBaseline() {
  const state = await loadState();
  if (!state.meetingId) throw new Error("No active session");
  const data = await apiFetch(`/meetings/${state.meetingId}/baseline`, "POST");
  await patchState({ baselineRequirements: data.baseline });
  broadcast("BASELINE_DONE", { baseline: data.baseline });
  return data.baseline;
}

// ─── Clarifications ───────────────────────────────────────────────────────────

async function submitClarification(ambiguityIndex, answer) {
  const state = await loadState();
  if (!state.meetingId) throw new Error("No active session");
  const data = await apiFetch(`/meetings/${state.meetingId}/clarifications`, "POST", {
    ambiguity_index: ambiguityIndex,
    answer
  });
  const clarifications = [...state.clarifications, data.clarification];
  await patchState({ clarifications });
  broadcast("CLARIFICATION_ADDED", {
    clarification: data.clarification,
    index: clarifications.length - 1
  });
  return { ...data, clarificationIndex: clarifications.length - 1 };
}

async function refineRequirement(clarificationIndex) {
  const state = await loadState();
  if (!state.meetingId) throw new Error("No active session");
  const data = await apiFetch(`/meetings/${state.meetingId}/refine`, "POST", {
    clarification_index: clarificationIndex
  });
  const requirements = [...state.requirements, data.requirement];
  await patchState({ requirements });
  broadcast("REQUIREMENT_REFINED", { requirement: data.requirement });
  return data;
}

// ─── Evaluation ───────────────────────────────────────────────────────────────

async function evaluateBaseline() {
  const state = await loadState();
  if (!state.meetingId) throw new Error("No active session");
  const data = await apiFetch(`/meetings/${state.meetingId}/evaluate-baseline`, "POST");
  const baselineEvaluations = data.evaluations || [];
  await patchState({ baselineEvaluations });
  broadcast("BASELINE_EVAL_DONE", { evaluations: baselineEvaluations });
  return data;
}

async function evaluateRefined() {
  const state = await loadState();
  if (!state.meetingId) throw new Error("No active session");
  const data = await apiFetch(`/meetings/${state.meetingId}/evaluate`, "POST");
  const refinedEvaluations = data.evaluations || [];
  await patchState({ refinedEvaluations });
  broadcast("REFINED_EVAL_DONE", { evaluations: refinedEvaluations });
  return data;
}

async function getComparison() {
  const state = await loadState();
  if (!state.meetingId) throw new Error("No active session");
  const [summary, dimensions] = await Promise.all([
    apiFetch(`/meetings/${state.meetingId}/comparison`),
    apiFetch(`/meetings/${state.meetingId}/comparison/dimensions`)
  ]);
  broadcast("COMPARISON_DONE", { summary, dimensions: dimensions.dimensions });
  return { summary, dimensions: dimensions.dimensions };
}

// ─── Message Router ───────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      switch (msg.type) {

        case "CREATE_SESSION":
          sendResponse({ ok: true, meetingId: await createSession() });
          break;

        case "APPEND_TRANSCRIPT":
          await appendTranscript(msg.chunk, msg.speaker || "mic");
          sendResponse({ ok: true });
          break;

        case "ANALYZE":
          sendResponse({ ok: true, ambiguities: await analyzeMeeting() });
          break;

        case "GENERATE_BASELINE":
          sendResponse({ ok: true, baseline: await generateBaseline() });
          break;

        case "SUBMIT_CLARIFICATION": {
          const result = await submitClarification(msg.ambiguityIndex, msg.answer);
          sendResponse({ ok: true, ...result });
          break;
        }

        case "REFINE_REQUIREMENT":
          sendResponse({ ok: true, ...(await refineRequirement(msg.clarificationIndex)) });
          break;

        case "EVALUATE_BASELINE":
          sendResponse({ ok: true, ...(await evaluateBaseline()) });
          break;

        case "EVALUATE_REFINED":
          sendResponse({ ok: true, ...(await evaluateRefined()) });
          break;

        case "GET_COMPARISON":
          sendResponse(await getComparison());
          break;

        case "GET_STATE":
          sendResponse({ ok: true, state: await loadState() });
          break;

        case "SET_RECORDING":
          await patchState({ isRecording: msg.value });
          sendResponse({ ok: true });
          break;

        case "SPEAKER_CHANGED":
          // Flush current buffer immediately and run live analysis on whatever
          // was said just before the speaker switched — non-blocking for UI
          flushAndAnalyze().catch(err =>
            console.warn("[ReqAnalyzer] speaker-change flush error:", err.message)
          );
          sendResponse({ ok: true });
          break;

        case "RESET":
          await saveState({ ...DEFAULT_STATE });
          sendResponse({ ok: true });
          break;

        default:
          sendResponse({ ok: false, error: "Unknown message type" });
      }
    } catch (err) {
      console.error("[ReqAnalyzer BG]", err);
      sendResponse({ ok: false, error: err.message });
    }
  })();
  return true; // keep channel open for async response
});
