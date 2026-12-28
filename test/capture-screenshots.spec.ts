import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as path from "path";
import { setupMockEnvironment, seedDatabase } from "./helpers";

const SLIDE_SPECS = [
  {
    id: "slide-1",
    timestamp: 0,
    tag: "SLIDE 01 • OVERVIEW",
    title: "Q3 Platform Architecture",
    subtitle: "Browser-only real-time transcription, diarization & multimodal AI",
    accent: "#8b5cf6",
    bgA: "#0f172a",
    bgB: "#1e1b4b",
    isManual: false,
    kind: "arch" as const,
  },
  {
    id: "slide-2",
    timestamp: 2500,
    tag: "SLIDE 02 • METRICS",
    title: "Live Stream Performance",
    subtitle: "End-to-end latency & translation throughput benchmarks",
    accent: "#06b6d4",
    bgA: "#082f49",
    bgB: "#0f172a",
    isManual: true,
    kind: "metrics" as const,
  },
  {
    id: "slide-3",
    timestamp: 5500,
    tag: "SLIDE 03 • ROADMAP",
    title: "Video & Multimodal Export",
    subtitle: "WebM stitching, soft subtitle tracks & Gemini frame context",
    accent: "#10b981",
    bgA: "#064e3b",
    bgB: "#0f172a",
    isManual: false,
    kind: "roadmap" as const,
  },
];

// Draw a crisp presentation slide inside the browser and return a JPEG dataUrl (and/or canvas stream).
const DRAW_SLIDE_FN = `
window.__drawDemoSlide = (canvas, spec) => {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const W = canvas.width;
  const H = canvas.height;

  // Gradient background
  const grad = ctx.createLinearGradient(0, 0, W, H);
  grad.addColorStop(0, spec.bgA);
  grad.addColorStop(1, spec.bgB);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H);

  // Subtle grid lines
  ctx.strokeStyle = "rgba(255,255,255,0.045)";
  ctx.lineWidth = 1;
  for (let x = 0; x < W; x += 64) {
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
  }
  for (let y = 0; y < H; y += 64) {
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
  }

  // Glow orb
  const orb = ctx.createRadialGradient(W * 0.82, H * 0.22, 10, W * 0.82, H * 0.22, 340);
  orb.addColorStop(0, spec.accent + "44");
  orb.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = orb;
  ctx.fillRect(0, 0, W, H);

  // Top bar pill
  ctx.fillStyle = "rgba(255,255,255,0.08)";
  ctx.beginPath();
  ctx.roundRect(64, 54, 240, 36, 18);
  ctx.fill();
  ctx.fillStyle = spec.accent;
  ctx.beginPath();
  ctx.arc(88, 72, 6, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#e2e8f0";
  ctx.font = "bold 14px system-ui, sans-serif";
  ctx.fillText(spec.tag, 106, 77);

  // Title & subtitle
  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 52px system-ui, sans-serif";
  ctx.fillText(spec.title, 64, 154);
  ctx.fillStyle = "#cbd5e1";
  ctx.font = "22px system-ui, sans-serif";
  ctx.fillText(spec.subtitle, 64, 198);

  // Body diagram
  if (spec.kind === "arch") {
    const nodes = [
      { x: 64, y: 270, w: 230, h: 170, title: "Audio + Video", sub: "AudioWorklet 16 kHz\\nMediaRecorder WebM", color: "#8b5cf6" },
      { x: 364, y: 270, w: 230, h: 170, title: "Soniox Live STT", sub: "WebSocket Stream\\nDiarize + Translate", color: "#6366f1" },
      { x: 664, y: 270, w: 230, h: 170, title: "IndexedDB v2", sub: "PCM + WebM Chunks\\nJPEG Keyframes", color: "#0ea5e9" },
      { x: 964, y: 270, w: 252, h: 170, title: "Gemini Multimodal", sub: "SRT + Video Frames\\nStreamed KaTeX", color: "#10b981" },
    ];
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      ctx.fillStyle = "rgba(15,23,42,0.78)";
      ctx.strokeStyle = n.color;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.roundRect(n.x, n.y, n.w, n.h, 20);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = n.color;
      ctx.beginPath();
      ctx.roundRect(n.x + 20, n.y + 20, 44, 8, 4);
      ctx.fill();

      ctx.fillStyle = "#ffffff";
      ctx.font = "bold 24px system-ui, sans-serif";
      ctx.fillText(n.title, n.x + 20, n.y + 68);

      ctx.fillStyle = "#cbd5e1";
      ctx.font = "17px system-ui, sans-serif";
      n.sub.split("\\n").forEach((line, idx) => {
        ctx.fillText(line, n.x + 20, n.y + 106 + idx * 28);
      });

      if (i < nodes.length - 1) {
        ctx.strokeStyle = "#94a3b8";
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(n.x + n.w + 8, n.y + n.h / 2);
        ctx.lineTo(n.x + n.w + 58, n.y + n.h / 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(n.x + n.w + 48, n.y + n.h / 2 - 8);
        ctx.lineTo(n.x + n.w + 60, n.y + n.h / 2);
        ctx.lineTo(n.x + n.w + 48, n.y + n.h / 2 + 8);
        ctx.stroke();
      }
    }

    // Bottom status pills
    const pills = ["Zero Backend", "Local-First", "Auto-Reconnect", "Soft Subtitles"];
    let px = 64;
    for (const label of pills) {
      ctx.fillStyle = "rgba(139,92,246,0.18)";
      ctx.strokeStyle = "rgba(139,92,246,0.5)";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.roundRect(px, 505, 175, 46, 12);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#ede9fe";
      ctx.font = "bold 17px system-ui, sans-serif";
      ctx.fillText(label, px + 22, 534);
      px += 196;
    }
  } else if (spec.kind === "metrics") {
    const bars = [
      { label: "STT Final Latency", value: "240 ms", pct: 0.42, color: "#06b6d4" },
      { label: "Translation Delay", value: "380 ms", pct: 0.58, color: "#3b82f6" },
      { label: "Frame Capture Diff", value: "45 ms", pct: 0.2, color: "#10b981" },
      { label: "Gemini First Token", value: "620 ms", pct: 0.78, color: "#8b5cf6" },
    ];
    bars.forEach((b, i) => {
      const y = 266 + i * 86;
      ctx.fillStyle = "#e2e8f0";
      ctx.font = "bold 22px system-ui, sans-serif";
      ctx.fillText(b.label, 64, y + 26);

      ctx.fillStyle = "rgba(255,255,255,0.08)";
      ctx.beginPath();
      ctx.roundRect(330, y, 720, 38, 12);
      ctx.fill();

      ctx.fillStyle = b.color;
      ctx.beginPath();
      ctx.roundRect(330, y, Math.round(720 * b.pct), 38, 12);
      ctx.fill();

      ctx.fillStyle = "#f8fafc";
      ctx.font = "bold 22px monospace";
      ctx.fillText(b.value, 1080, y + 27);
    });
  } else {
    const items = [
      { num: "01", title: "Screen & Camera Capture", desc: "5s WebM chunks + live preview & Capture Moment" },
      { num: "02", title: "Multi-Part Stitching", desc: "Combine paused segments into a single WebM file" },
      { num: "03", title: "Embedded Soft Subtitles", desc: "Mux timed transcript cues with zero burn-in" },
      { num: "04", title: "Visual AI Context", desc: "Sampled & pinned keyframes sent directly to Gemini" },
    ];
    items.forEach((item, i) => {
      const col = i % 2;
      const row = Math.floor(i / 2);
      const x = 64 + col * 586;
      const y = 268 + row * 170;
      ctx.fillStyle = "rgba(15,23,42,0.75)";
      ctx.strokeStyle = "rgba(16,185,129,0.55)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.roundRect(x, y, 560, 142, 20);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = "#10b981";
      ctx.font = "bold 36px monospace";
      ctx.fillText(item.num, x + 28, y + 58);

      ctx.fillStyle = "#ffffff";
      ctx.font = "bold 26px system-ui, sans-serif";
      ctx.fillText(item.title, x + 100, y + 56);

      ctx.fillStyle = "#cbd5e1";
      ctx.font = "19px system-ui, sans-serif";
      ctx.fillText(item.desc, x + 100, y + 96);
    });
  }

  // Footer
  ctx.fillStyle = "rgba(255,255,255,0.45)";
  ctx.font = "16px system-ui, sans-serif";
  ctx.fillText("Transcribee Demo • Q3 Product & Architecture Sync", 64, H - 40);
  ctx.fillText("1280×720 • Shared Screen", W - 260, H - 40);
};
`;

test.beforeEach(async ({ page }) => {
  page.on("pageerror", (err) => console.error("PAGE ERROR:", err.message));

  await setupMockEnvironment(page, {
    seedConfig: {
      sonioxApiKey: "soniox_api_key_demo_value_12345",
      googleApiKey: "gemini_api_key_demo_value_67890",
      aiModel: "gemini-helium",
      aiThinkingLevel: "low",
      transcriptionModel: "stt-rt-v6",
      languageHints: ["en", "id"],
      enableEndpointDetection: true,
      enableLanguageIdentification: true,
      enableTranslation: true,
      translationMode: "one-way",
      translationTargetLanguage: "es",
      audioRouting: "mic-only",
      enableKeepAwake: true,
      enableVideoCapture: true,
      videoCaptureSource: "screen",
    },
    audioSamplesPerRecording: 96000, // 6s at 16kHz
    initialTokens: [
      {
        text: "Welcome",
        start_ms: 100,
        duration_ms: 200,
        is_final: true,
        speaker: "1",
        translation_status: "original",
        language: "en",
      },
      {
        text: " to",
        start_ms: 300,
        duration_ms: 150,
        is_final: true,
        speaker: "1",
        translation_status: "original",
        language: "en",
      },
      {
        text: " the",
        start_ms: 450,
        duration_ms: 100,
        is_final: true,
        speaker: "1",
        translation_status: "original",
        language: "en",
      },
      {
        text: " live",
        start_ms: 550,
        duration_ms: 150,
        is_final: true,
        speaker: "1",
        translation_status: "original",
        language: "en",
      },
      {
        text: " demonstration",
        start_ms: 700,
        duration_ms: 400,
        is_final: true,
        speaker: "1",
        translation_status: "original",
        language: "en",
      },
      {
        text: " of",
        start_ms: 1100,
        duration_ms: 100,
        is_final: true,
        speaker: "1",
        translation_status: "original",
        language: "en",
      },
      {
        text: " Transcribee",
        start_ms: 1200,
        duration_ms: 300,
        is_final: true,
        speaker: "1",
        translation_status: "original",
        language: "en",
      },
      {
        text: " translation",
        start_ms: 1500,
        duration_ms: 350,
        is_final: true,
        speaker: "1",
        translation_status: "original",
        language: "en",
      },
      {
        text: " capabilities.",
        start_ms: 1850,
        duration_ms: 400,
        is_final: true,
        speaker: "1",
        translation_status: "original",
        language: "en",
      },
      {
        text: "Bienvenidos a la demostración en vivo de las capacidades de traducción de Transcribee.",
        start_ms: 100,
        duration_ms: 2150,
        is_final: true,
        speaker: "1",
        translation_status: "translation",
        language: "es",
      },
      {
        text: " We",
        start_ms: 2500,
        duration_ms: 200,
        is_final: false,
        speaker: "2",
        translation_status: "original",
        language: "en",
      },
      {
        text: " are",
        start_ms: 2700,
        duration_ms: 150,
        is_final: false,
        speaker: "2",
        translation_status: "original",
        language: "en",
      },
      {
        text: " translating",
        start_ms: 2850,
        duration_ms: 300,
        is_final: false,
        speaker: "2",
        translation_status: "original",
        language: "en",
      },
      {
        text: " real-time",
        start_ms: 3150,
        duration_ms: 250,
        is_final: false,
        speaker: "2",
        translation_status: "original",
        language: "en",
      },
      {
        text: " audio",
        start_ms: 3400,
        duration_ms: 200,
        is_final: false,
        speaker: "2",
        translation_status: "original",
        language: "en",
      },
      {
        text: " and",
        start_ms: 3600,
        duration_ms: 120,
        is_final: false,
        speaker: "2",
        translation_status: "original",
        language: "en",
      },
      {
        text: " screen",
        start_ms: 3720,
        duration_ms: 200,
        is_final: false,
        speaker: "2",
        translation_status: "original",
        language: "en",
      },
      {
        text: " frames.",
        start_ms: 3920,
        duration_ms: 220,
        is_final: false,
        speaker: "2",
        translation_status: "original",
        language: "en",
      },
    ],
  });

  // Override getDisplayMedia with a crisp 1280x720 presentation slide stream
  await page.addInitScript(
    ({ drawFn, firstSlide }) => {
      // eslint-disable-next-line no-new-func
      new Function(drawFn)();

      navigator.mediaDevices.getDisplayMedia = async () => {
        const canvas = document.createElement("canvas");
        canvas.width = 1280;
        canvas.height = 720;
        (window as unknown as Record<string, unknown>).__drawDemoSlide &&
          (
            window as unknown as {
              __drawDemoSlide: (c: HTMLCanvasElement, s: unknown) => void;
            }
          ).__drawDemoSlide(canvas, firstSlide);

        // Keep track alive/active for MediaRecorder
        const timer = setInterval(() => {
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.fillStyle = "rgba(255,255,255,0.005)";
            ctx.fillRect(0, 0, 1, 1);
          }
        }, 250);

        const stream = canvas.captureStream(15);
        const videoTrack = stream.getVideoTracks()[0];
        const origStop = videoTrack.stop.bind(videoTrack);
        videoTrack.stop = () => {
          clearInterval(timer);
          origStop();
        };
        return new MediaStream([videoTrack]);
      };
    },
    { drawFn: DRAW_SLIDE_FN, firstSlide: SLIDE_SPECS[0] },
  );
});

test("Capture screenshots showcasing all Transcribee features including video", async ({
  page,
}) => {
  test.setTimeout(90000);

  const screenshotDir = path.join(__dirname, "../public/screenshots");
  fs.mkdirSync(screenshotDir, { recursive: true });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/", { waitUntil: "load" });
  await page
    .locator("text=Transcribee")
    .first()
    .waitFor({ state: "visible", timeout: 30000 });

  // 1. Settings screenshot (tall viewport so all settings including Video Capture Source fit cleanly)
  await page.setViewportSize({ width: 1280, height: 1350 });
  await page.click('button[title="Open Settings"]');
  const settingsHeading = page.getByRole("heading", { name: "Settings" });
  await expect(settingsHeading).toBeVisible();
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(screenshotDir, "settings.png") });
  console.log("Captured settings.png");

  await page.getByRole("button", { name: "Close settings" }).click();
  await expect(settingsHeading).not.toBeVisible();
  await page.setViewportSize({ width: 1280, height: 800 });

  // 2. Live Transcription + Live Video preview screenshot
  await page.getByRole("button", { name: "+ New Session" }).click();
  const sessionInput = page.locator('input[placeholder^="Session -"]');
  await expect(sessionInput).toBeVisible();
  await sessionInput.fill("Weekly Design Sync");
  await expect(sessionInput).toHaveValue("Weekly Design Sync");

  await page.getByRole("button", { name: /Start Recording/i }).click();
  await expect(page.getByText("Live Video")).toBeVisible({ timeout: 5000 });
  await expect(page.locator("text=demostración").first()).toBeVisible({
    timeout: 5000,
  });

  // Trigger a manual Capture Moment so Video Moments strip shows up during live recording too
  await page.waitForTimeout(500);
  await page.getByRole("button", { name: /Capture Moment/i }).click();
  await expect(page.getByText(/Video Moments \(/i)).toBeVisible({
    timeout: 5000,
  });
  await page.waitForTimeout(500);

  await page.screenshot({
    path: path.join(screenshotDir, "transcription.png"),
  });
  console.log("Captured transcription.png");

  await page.getByRole("button", { name: /Stop Recording/i }).click();
  await expect(
    page.getByRole("button", { name: /Start Recording/i }),
  ).toBeVisible();

  // 3. Generate real crisp slide JPEGs + real WebM video blobs in-browser and seed a showcase session
  const generated = await page.evaluate(
    async ({ slides }) => {
      const draw = (
        window as unknown as {
          __drawDemoSlide: (c: HTMLCanvasElement, s: unknown) => void;
        }
      ).__drawDemoSlide;

      const canvas = document.createElement("canvas");
      canvas.width = 1280;
      canvas.height = 720;

      const frameDataUrls: string[] = [];
      for (const spec of slides) {
        draw(canvas, spec);
        frameDataUrls.push(canvas.toDataURL("image/jpeg", 0.82));
      }

      // Record a real short WebM clip for a slide so <video> actually decodes and displays it
      const recordSlideWebm = async (
        spec: (typeof slides)[number],
        durationMs: number,
      ): Promise<number[]> => {
        draw(canvas, spec);
        const stream = canvas.captureStream(15);
        const mimeType = MediaRecorder.isTypeSupported("video/webm;codecs=vp8")
          ? "video/webm;codecs=vp8"
          : "video/webm";
        const recorder = new MediaRecorder(stream, { mimeType });
        const chunks: BlobPart[] = [];
        recorder.ondataavailable = (e) => {
          if (e.data && e.data.size > 0) chunks.push(e.data);
        };
        const stopped = new Promise<void>((resolve) => {
          recorder.onstop = () => resolve();
        });
        recorder.start(250);
        const tick = setInterval(() => {
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.fillStyle = "rgba(255,255,255,0.01)";
            ctx.fillRect(0, 0, 1, 1);
          }
        }, 120);
        await new Promise((r) => setTimeout(r, durationMs));
        clearInterval(tick);
        recorder.stop();
        await stopped;
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunks, { type: mimeType });
        return Array.from(new Uint8Array(await blob.arrayBuffer()));
      };

      const seg1Bytes = await recordSlideWebm(slides[0], 1200);
      const seg2Bytes = await recordSlideWebm(slides[1], 1200);

      return { frameDataUrls, seg1Bytes, seg2Bytes };
    },
    { slides: SLIDE_SPECS },
  );

  const sessionId = "demo-video-session";
  await seedDatabase(page, {
    sessions: [
      {
        id: sessionId,
        title: "Q3 Product & Architecture Sync",
        createdAt: "2026-12-28T10:00:00.000Z",
      },
    ],
    transcripts: [
      {
        id: "t-1",
        sessionId,
        speakerId: "1",
        text: "Welcome to the live demonstration of Transcribee's screen video, translation, and multimodal AI capabilities.",
        translation:
          "Bienvenidos a la demostración en vivo de las capacidades de video de pantalla, traducción e IA multimodal de Transcribee.",
        isFinal: true,
        startTimestamp: 0,
        endTimestamp: 2400,
        duration: 2400,
        language: "en",
      },
      {
        id: "t-2",
        sessionId,
        speakerId: "2",
        text: "Here are the live latency benchmarks — audio transcription finishes in 240 ms while keyframes stay under 45 ms.",
        translation:
          "Aquí están los puntos de referencia de latencia en vivo: la transcripción tarda 240 ms y los fotogramas menos de 45 ms.",
        isFinal: true,
        startTimestamp: 2500,
        endTimestamp: 5200,
        duration: 2700,
        language: "en",
      },
      {
        id: "t-3",
        sessionId,
        speakerId: "1",
        text: "We can stitch paused video segments into a single WebM file with embedded soft subtitles and no burn-in.",
        isFinal: true,
        startTimestamp: 5500,
        endTimestamp: 7800,
        duration: 2300,
        language: "en",
      },
    ],
    chatPairs: [
      {
        id: "c-1",
        sessionId,
        question: "Summarize the metrics shown in the slide.",
        answer:
          "From **Slide 02 — Live Stream Performance**:\n\n- **STT Final Latency:** `240 ms`\n- **Translation Delay:** `380 ms`\n- **Frame Capture Diff:** `45 ms`\n- **Gemini First Token:** `620 ms`\n\nAll capture, diarization, and video storage stay **local-first** in IndexedDB.",
        timestamp: "2026-12-28T10:02:00.000Z",
      },
    ],
    audioChunks: [
      { sessionId, startTimestamp: 0, sampleLength: 16000 * 8 },
    ],
    videoChunks: [
      {
        sessionId,
        segmentId: "seg-1",
        startTimestamp: 0,
        endTimestamp: 2400,
        mimeType: "video/webm;codecs=vp8",
        bytes: generated.seg1Bytes,
      },
      {
        sessionId,
        segmentId: "seg-2",
        startTimestamp: 2500,
        endTimestamp: 7800,
        mimeType: "video/webm;codecs=vp8",
        bytes: generated.seg2Bytes,
      },
    ],
    videoFrames: SLIDE_SPECS.map((s, idx) => ({
      id: s.id,
      sessionId,
      timestamp: s.timestamp,
      dataUrl: generated.frameDataUrls[idx],
      width: 1280,
      height: 720,
      isManual: s.isManual,
    })),
  });

  // Reload to pick up seeded session cleanly
  await page.goto("/", { waitUntil: "load" });
  await page
    .getByText("Q3 Product & Architecture Sync")
    .first()
    .click();
  await expect(page.getByText(/Video Moments \(3\)/i)).toBeVisible({
    timeout: 5000,
  });

  // Pin Slide 02 to AI Chat so main_app.png also showcases visual frame context & pinned frame
  const slide2Btn = page
    .getByRole("button", { name: /Video moment at/i })
    .nth(1);
  await slide2Btn.click();
  const askAiBtn = page.getByRole("button", { name: /Ask AI/i });
  await expect(askAiBtn).toBeVisible({ timeout: 5000 });
  await askAiBtn.click();
  await expect(page.getByText(/Pinned frame @/i)).toBeVisible({
    timeout: 5000,
  });
  await page.evaluate(() => {
    document
      .querySelectorAll(".overflow-y-auto")
      .forEach((el) => ((el as HTMLElement).scrollTop = 0));
  });
  await page.waitForTimeout(400);

  // 4. Main App Workspace screenshot (Live view with Video Moments strip, speaker thumbnails, Video toggle, multimodal AI Chat)
  await page.screenshot({ path: path.join(screenshotDir, "main_app.png") });
  console.log("Captured main_app.png");

  // 5. Playback tab screenshot (synced WebM video + CC subtitles + Video Moments + transcript highlight)
  await page
    .getByRole("button", { name: /Playback/i })
    .filter({ visible: true })
    .click();
  const videoEl = page.locator("video").first();
  await expect(videoEl).toBeVisible({ timeout: 5000 });

  // Ensure CC captions overlay is enabled (it defaults on; only click if off)
  const ccBtn = page.getByRole("button", { name: "CC", exact: true });
  await expect(ccBtn).toBeVisible({ timeout: 5000 });
  if ((await ccBtn.getAttribute("aria-pressed")) !== "true") {
    await ccBtn.click();
  }

  // Wait for video metadata to decode so the actual slide renders inside <video>
  await page.waitForFunction(() => {
    const v = document.querySelector("video");
    return Boolean(v && v.readyState >= 2);
  }, { timeout: 10000 }).catch(() => {});

  // Click the transcript word (last match avoids any CC overlay text inside the video stage)
  await page.getByText("demonstration", { exact: true }).last().click({ timeout: 5000 });
  await page.waitForTimeout(700);

  await page.screenshot({ path: path.join(screenshotDir, "playback.png") });
  console.log("Captured playback.png");

  // 6. Export tab screenshot (2 video parts recorded + With Subtitles selected)
  await page
    .getByRole("button", { name: /Export/i })
    .filter({ visible: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Export Session" }),
  ).toBeVisible({ timeout: 5000 });
  await page.getByRole("button", { name: "With Subtitles" }).click();
  await page.waitForTimeout(300);

  await page.screenshot({ path: path.join(screenshotDir, "export.png") });
  console.log("Captured export.png");

  // 7. Mobile layout (375x812) showing 5-tab bar + Video Moments strip + speaker thumbnails
  await page.setViewportSize({ width: 375, height: 812 });
  await page
    .getByRole("button", { name: /Live/i })
    .filter({ visible: true })
    .first()
    .click();
  await expect(page.getByText(/Video Moments \(3\)/i)).toBeVisible({
    timeout: 5000,
  });
  await page.evaluate(() => {
    document
      .querySelectorAll(".overflow-y-auto")
      .forEach((el) => ((el as HTMLElement).scrollTop = 0));
  });
  await page.waitForTimeout(400);

  await page.screenshot({ path: path.join(screenshotDir, "mobile_view.png") });
  console.log("Captured mobile_view.png");
});
