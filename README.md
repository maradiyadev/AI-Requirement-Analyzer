# AI Requirement Analyzer — Chrome Extension

Real-time AI-powered requirement analysis for Zoom meetings.
Uses your microphone to capture live audio, transcribes it,
detects ambiguities, generates clarification questions, and
refines requirements — all powered by your local FastAPI + Ollama backend.

---

## Setup

### 1. Start the backend

Replace your old `main.py` with the patched one included here
(it updates CORS to allow the Chrome extension), then run:

```bash
pip install fastapi uvicorn ollama
uvicorn main:app --reload --port 8000
```

Make sure `ollama` is running and the `llama3.2` model is pulled:

```bash
ollama pull llama3.2
```

### 2. Load the extension in Chrome

1. Open Chrome and go to `chrome://extensions`
2. Enable **Developer Mode** (top-right toggle)
3. Click **Load unpacked**
4. Select this folder (`req-analyzer-extension`)

The extension icon will appear in your toolbar.

### 3. Use in Zoom

1. Open Zoom in your browser: `https://zoom.us/wc/join/...`
2. Click the extension icon
3. Click **Start Recording** — Chrome will ask for microphone permission; allow it
4. Talk normally in the meeting
5. Click **Stop** when done
6. Click **Analyze** to detect ambiguities
7. Answer the clarification questions in the **Issues** tab
8. View refined requirements in the **Reqs** tab
9. Run evaluations and compare in the **Eval** tab
10. Export everything as a `.txt` file with the ⬇️ button

---

## How it works

| Component | Role |
|-----------|------|
| `manifest.json` | Extension config — permissions, content scripts |
| `background.js` | Service worker — holds session state, calls FastAPI |
| `content.js` | Injected into Zoom tab — runs Web Speech API for live STT |
| `popup.html/css/js` | The extension popup UI |

---

## Tips

- The Web Speech API uses **your microphone**. For best results, keep your
  mic enabled and speak clearly, or use system audio routing software
  (e.g. BlackHole on macOS, VB-Cable on Windows) to route Zoom audio to the mic.
- If speech recognition stops, click Stop → Start again.
- Session data lives in memory only — nothing is saved to disk or a database.
- Use the **🔄 Reset** button to start a fresh session.

---

## Troubleshooting

| Problem | Fix |
|---------|-----|
| "Backend unreachable" | Start FastAPI on port 8000 |
| "Microphone access denied" | Allow mic in Chrome site settings for zoom.us |
| No transcript appearing | Refresh the Zoom tab, then click Start Recording again |
| AI returns errors | Ensure `ollama serve` is running and `llama3.2` is pulled |
