# Transcribee 🐝

> **Local-first, real-time multilingual transcription, speaker diarization, live translation, synchronized playback, and AI chat — running entirely in your browser.**

No intermediary backend required. Connects directly to Soniox for real-time speech-to-text and Google Gemini for multimodal chat, storing all sessions and media locally.

---

## 📸 Interface Preview

| View | Highlights |
| :--- | :--- |
| **Desktop Workspace**<br>![Desktop Workspace](public/screenshots/main_app.png) | Resizable three-pane layout with session history, Live/Playback/Export tabs, and streaming AI chat. |
| **Live Transcription & Translation**<br>![Live Transcription](public/screenshots/transcription.png) | Diarized speaker blocks, concurrent translations, live stream status, and click-to-play word audio. |
| **Playback & Scrubbing**<br>![Audio Playback](public/screenshots/playback.png) | Synced WAV/WebM playback with 0.5x–2.0x speed, ±5s skip, `CC` captions, PiP, and auto-scrolling transcripts. |
| **Export**<br>![Export Panel](public/screenshots/export.png) | Export `.wav`, `.webm` (multi-part stitching & optional embedded subtitles), `.srt`, and `.json`. |
| **System Configurations**<br>![System Configurations](public/screenshots/settings.png) | Slide-out drawer for API keys, models, thinking level, 60 language hints, translation, audio routing, keep-awake, and video capture source. |
| **Mobile Layout**<br>![Mobile Interface](public/screenshots/mobile_view.png) | Responsive 5-tab navigation: Home, Live, Playback, Export, and Chat. |

---

## ⚡ Features

- **Audio & Video Capture:** Captures mic, system audio, or mixed 16 kHz mono PCM via `AudioWorklet` (with live rerouting), plus optional **screen or camera WebM recording** with live preview, auto scene-change/periodic keyframes, and manual `Capture Moment` snapshots.
- **Live Multilingual STT & Translation:** Direct Soniox WebSocket (`wss://stt-rt.soniox.com/transcribe-websocket`) with speaker diarization, language ID, endpoint detection, 60 language hints, and one-way/two-way translation.
- **Background Resilience:** Screen Wake Lock, Media Session controls, inaudible audio keep-alive, and a Web Worker sleep-wake detector with automatic WebSocket reconnection (~30s buffer).
- **Synchronized Playback:** Click any word or timestamp to replay that audio slice in Live view, or use Playback for synced WAV/WebM playback (0.5x–2.0x speed, ±5s skip, `CC` captions, PiP, fullscreen, gap overlay, synced scroll).
- **Multimodal Gemini Chat:** Streams via `@langchain/google-genai` with configurable model, thinking level, Markdown/KaTeX, cancel support, sampled/pinned video frames, pasted images, and a token meter (warns at **85%**, non-destructively drops oldest prompt turns at **100%**).
- **Local-First Storage & Export:** Stores sessions, transcripts, chats, PCM chunks, WebM chunks, and JPEG frames in **IndexedDB** (settings in `localStorage`). Exports **`.wav`**, **`.webm`** (multi-part stitching & optional embedded subtitles), **`.srt`**, **`.json`**, and **`.jpg`** keyframes.

---

## 🛠️ Architecture

```mermaid
flowchart TD
    Audio["Web Audio API<br/>(Mic / Speaker AudioWorklet → 16 kHz PCM)"]
    Video["Video Capture<br/>(Screen / Camera WebM + JPEG Frames)"]
    Soniox["Soniox Live STT<br/>(WebSocket + Auto-Reconnect)"]
    RTK["Redux Toolkit Store<br/>(App State & localStorage Config)"]
    Gemini["Gemini Chat<br/>(@langchain/google-genai)"]
    DB["IndexedDB<br/>(Sessions, Transcripts, Chats,<br/>Audio/Video Chunks & Frames)"]

    Audio -->|"16 kHz PCM"| Soniox
    Audio -->|"1s PCM Chunks"| DB
    Audio -.->|"Display Stream / Mixed Audio"| Video
    Video -->|"5s WebM Chunks & Frames"| DB
    Soniox -->|"Tokens & Translations"| RTK
    RTK -->|"SRT Context + Frames"| Gemini
    Gemini -->|"Streamed Markdown / LaTeX"| RTK
    RTK <-->|"Sessions, Transcripts & Chats"| DB
```

**Tech Stack:** Next.js 16 · React 19 · TypeScript · Tailwind CSS 4 · Redux Toolkit · Zod · React Hook Form · LangChain (`@langchain/google-genai`) · IndexedDB · Playwright

---

## 🚀 Quickstart

### Prerequisites
- **Node.js 20.9+** and/or **Bun**
- A **Soniox API key** (for live transcription) and optionally a **Google AI API key** (for AI chat), configured in the in-app **⚙️ Settings** drawer

### Install & Run
```bash
bun install      # or: npm install
bun run dev      # or: npm run dev
```
Open [http://localhost:3000](http://localhost:3000), open **⚙️ Settings** to add your API keys, and start a session.

### Run Tests
```bash
bun run test:unit   # Bun unit tests
bun run test        # Unit tests + Playwright E2E
```
