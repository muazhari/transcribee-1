import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  estimateSrtLength,
  formatMsToSrtTime,
  generateSrtContent,
} from "../src/lib/utils/exportUtils";
import { getSessionTitle } from "../src/lib/utils/transcriptUtils";
import {
  AudioCaptureManager,
  downsampleLinear,
  ResamplerState,
} from "../src/lib/services/audioCapture";
import transcriptionReducer, {
  setSessionId,
  updateTranscripts,
} from "../src/lib/store/slices/transcriptionSlice";
import { Transcript } from "../src/lib/services/db";
import { fitToTokenLimit } from "../src/components/ChatPanel";
import { SonioxStreamClient } from "../src/lib/services/soniox";
import {
  compileVideoSegments,
  computeEdgeDensity,
  computeFrameQuality,
  computeTileRgbDiff,
  evaluateLocalVideoMoment,
  findNearestFrame,
  getCameraDeviceId,
  getMaxContextFrames,
  getTargetVideoBitrate,
  getVideoSourceKind,
  getVideoTimeRanges,
  hasVisualTranscriptCue,
  selectContextFrames,
} from "../src/lib/services/videoCapture";
import {
  evaluateVideoMomentDecision,
  parseDataUrl,
} from "../src/lib/services/gemini";
import { normalizeLoadedConfig } from "../src/lib/store/store";
import { initialConfigState } from "../src/lib/store/slices/configSlice";
import {
  buildSegmentSubtitleCues,
  buildStitchedSubtitleCues,
  embedSubtitlesInWebm,
  extractFirstVideoKeyframe,
  hasTimelineGaps,
  inspectWebmVideoTrack,
  stitchWebmSegments,
} from "../src/lib/utils/webmSubtitles";
import { VideoChunk, VideoFrame } from "../src/lib/services/db";
import {
  clampOpenWidths,
  COLLAPSED_RAIL_WIDTH,
  getOtherReservedWidth,
  MIN_LEFT_WIDTH,
  MIN_RIGHT_WIDTH,
} from "../src/lib/hooks/useResizablePanels";

function makeTranscript(
  id: string,
  overrides: Partial<Transcript> = {},
): Transcript {
  return {
    id,
    sessionId: "sess-1",
    speakerId: "1",
    text: "hello",
    isFinal: true,
    startTimestamp: 0,
    endTimestamp: 500,
    duration: 500,
    language: "en",
    ...overrides,
  };
}

describe("exportUtils", () => {
  test("formatMsToSrtTime rounds fractional ms and clamps negative values", () => {
    assert.equal(formatMsToSrtTime(0), "00:00:00,000");
    assert.equal(formatMsToSrtTime(1121.625), "00:00:01,122");
    assert.equal(formatMsToSrtTime(1000.4), "00:00:01,000");
    assert.equal(formatMsToSrtTime(3661999.9), "01:01:02,000");
    assert.equal(formatMsToSrtTime(-250), "00:00:00,000");
  });

  test("estimateSrtLength matches generateSrtContent length exactly", () => {
    const samples: Transcript[][] = [
      [],
      [makeTranscript("1", { text: "Hello world" })],
      [
        makeTranscript("1", {
          speakerId: "1",
          text: "Good morning",
          translation: "Selamat pagi",
          startTimestamp: 100.5,
          endTimestamp: 950.25,
        }),
        makeTranscript("2", {
          speakerId: "12",
          text: "How are you doing today?",
          startTimestamp: 1200,
          endTimestamp: 2800,
        }),
      ],
    ];
    for (const list of samples) {
      assert.equal(estimateSrtLength(list), generateSrtContent(list).length);
    }
  });
});

describe("downsampleLinear & encodeWav", () => {
  test("downsamples 44.1kHz and 48kHz smoothly across chunk boundaries", () => {
    for (const rate of [44100, 48000]) {
      const state: ResamplerState = { position: 0, lastSample: 0 };
      const totalInput = rate; // 1 full second
      const fullRamp = new Float32Array(totalInput);
      for (let i = 0; i < totalInput; i++) {
        fullRamp[i] = i / totalInput;
      }

      const chunks: Float32Array[] = [];
      for (let offset = 0; offset < totalInput; offset += 4096) {
        const slice = fullRamp.subarray(
          offset,
          Math.min(totalInput, offset + 4096),
        );
        chunks.push(downsampleLinear(slice, rate, 16000, state));
      }

      const totalOut = chunks.reduce((acc, c) => acc + c.length, 0);
      assert.ok(totalOut >= 15998 && totalOut <= 16001);

      // Output ramp must stay strictly non-decreasing across chunk seams
      let prev = -1;
      for (const chunk of chunks) {
        for (let i = 0; i < chunk.length; i++) {
          assert.ok(chunk[i] >= prev);
          prev = chunk[i];
        }
      }
    }
  });

  test("encodeWav encodes multi-chunk PCM arrays with accurate RIFF header and bytes", async () => {
    const a = new Int16Array([100, -200, 300]);
    const b = new Int16Array([400, -500]);
    const blob = AudioCaptureManager.encodeWav([a, b], 16000);
    const buf = await blob.arrayBuffer();
    const view = new DataView(buf);

    assert.equal(buf.byteLength, 44 + 10);
    assert.equal(
      String.fromCharCode(
        view.getUint8(0),
        view.getUint8(1),
        view.getUint8(2),
        view.getUint8(3),
      ),
      "RIFF",
    );
    assert.equal(view.getUint32(4, true), 46);
    assert.equal(view.getUint32(24, true), 16000);
    assert.equal(view.getUint32(40, true), 10);
    assert.deepEqual(Array.from(new Int16Array(buf, 44)), [
      100, -200, 300, 400, -500,
    ]);
  });
});

describe("transcriptionSlice archiving & segment splitting", () => {
  test("archives older finalized segments past 64 tokens without dropping text or translations", () => {
    let state = transcriptionReducer(undefined, setSessionId("sess-1"));

    // Emit 4 speakers / 72 finalized tokens (>64 threshold)
    const tokens: Transcript[] = [];
    for (let seg = 0; seg < 4; seg++) {
      for (let w = 0; w < 18; w++) {
        const start = (seg * 20 + w) * 100;
        tokens.push(
          makeTranscript(`tok-${seg}-${w}`, {
            speakerId: String((seg % 2) + 1),
            text: w === 0 ? `seg${seg}w${w}` : ` seg${seg}w${w}`,
            startTimestamp: start,
            endTimestamp: start + 90,
            duration: 90,
          }),
        );
      }
      tokens.push(
        makeTranscript(`end-${seg}`, {
          speakerId: String((seg % 2) + 1),
          text: "<end>",
          startTimestamp: 0,
          endTimestamp: 0,
          duration: 0,
        }),
      );
    }

    state = transcriptionReducer(state, updateTranscripts(tokens));

    assert.equal(state.savedTranscripts.length, 2);
    assert.equal(state.transcripts.length, 4);
    assert.ok(state.finalTranscripts.length < tokens.length);
    assert.ok(state.transcripts[0].text.includes("seg0w0"));
    assert.ok(state.transcripts[3].text.includes("seg3w17"));
  });

  test("splits long single-speaker monologues so finalTranscripts stays bounded", () => {
    let state = transcriptionReducer(undefined, setSessionId("sess-mono"));

    // 250 tokens from the same speaker without <end>, spanning 125 seconds
    for (let i = 0; i < 250; i++) {
      state = transcriptionReducer(
        state,
        updateTranscripts([
          makeTranscript(`m-${i}`, {
            sessionId: "sess-mono",
            speakerId: "1",
            text: i === 0 ? "word0" : ` word${i}`,
            startTimestamp: i * 500,
            endTimestamp: i * 500 + 400,
            duration: 400,
          }),
        ]),
      );
    }

    assert.ok(state.transcripts.length >= 4);
    assert.ok(state.savedTranscripts.length >= 2);
    assert.ok(state.finalTranscripts.length < 150);
  });

  test("drops leading whitespace-only tokens during archiving", () => {
    let state = transcriptionReducer(undefined, setSessionId("sess-ws"));
    const tokens: Transcript[] = [];
    for (let seg = 0; seg < 4; seg++) {
      tokens.push(
        makeTranscript(`ws-${seg}`, { sessionId: "sess-ws", text: "   " }),
      );
      for (let w = 0; w < 18; w++) {
        tokens.push(
          makeTranscript(`w-${seg}-${w}`, {
            sessionId: "sess-ws",
            speakerId: String((seg % 2) + 1),
            text: ` tok${seg}_${w}`,
          }),
        );
      }
      tokens.push(
        makeTranscript(`e-${seg}`, {
          sessionId: "sess-ws",
          speakerId: String((seg % 2) + 1),
          text: "<end>",
        }),
      );
    }
    state = transcriptionReducer(state, updateTranscripts(tokens));
    assert.equal(
      state.finalTranscripts.some((t) => t.id === "ws-0"),
      false,
    );
  });

  test("drops empty translation tokens (e.g. <end>) during archiving", () => {
    let state = transcriptionReducer(undefined, setSessionId("sess-tr"));
    const tokens: Transcript[] = [];
    for (let seg = 0; seg < 4; seg++) {
      tokens.push(
        makeTranscript(`tr-end-${seg}`, {
          sessionId: "sess-tr",
          speakerId: String((seg % 2) + 1),
          text: "<end>",
          translationStatus: "translation",
          language: "id",
        }),
      );
      for (let w = 0; w < 18; w++) {
        tokens.push(
          makeTranscript(`tr-w-${seg}-${w}`, {
            sessionId: "sess-tr",
            speakerId: String((seg % 2) + 1),
            text: ` tok${seg}_${w}`,
          }),
        );
      }
      tokens.push(
        makeTranscript(`tr-orig-end-${seg}`, {
          sessionId: "sess-tr",
          speakerId: String((seg % 2) + 1),
          text: "<end>",
        }),
      );
    }
    state = transcriptionReducer(state, updateTranscripts(tokens));
    assert.equal(
      state.finalTranscripts.some((t) => t.id === "tr-end-0"),
      false,
    );
  });
});

describe("fitToTokenLimit", () => {
  test("drops oldest speaker turns first and keeps chat history starting on a user turn", () => {
    const t1 = makeTranscript("t1", { speakerId: "1", text: "A".repeat(400) });
    const t2 = makeTranscript("t2", { speakerId: "2", text: "B".repeat(120) });

    // Limit allows t2 but not t1 + t2
    const trimmedTranscripts = fitToTokenLimit([t1, t2], [], "question?", 120);
    assert.deepEqual(
      trimmedTranscripts.transcripts.map((t) => t.id),
      ["t2"],
    );

    // Limit forces trimming chatHistory partway through pair 1 -> must not start on assistant
    const history: { role: "user" | "assistant"; content: string }[] = [
      { role: "user", content: "U1 ".repeat(60) },
      { role: "assistant", content: "A1 ".repeat(60) },
      { role: "user", content: "U2" },
      { role: "assistant", content: "A2" },
    ];
    const trimmedHistory = fitToTokenLimit([], history, "next?", 95);
    assert.deepEqual(trimmedHistory.chatHistory, [
      { role: "user", content: "U2" },
      { role: "assistant", content: "A2" },
    ]);
  });

  test("counts images on earlier chat turns and drops oldest turn when image tokens exceed limit", () => {
    const history: {
      role: "user" | "assistant";
      content: string;
      images?: string[];
    }[] = [
      {
        role: "user",
        content: "look at this",
        images: ["data:image/png;base64,AA=="],
      },
      { role: "assistant", content: "nice image" },
      { role: "user", content: "follow up" },
      { role: "assistant", content: "sure" },
    ];
    // Text alone fits easily under 200 tokens, but 1 image (+258 tokens) exceeds it -> drops first pair
    const trimmed = fitToTokenLimit([], history, "next?", 200);
    assert.deepEqual(trimmed.chatHistory, [
      { role: "user", content: "follow up" },
      { role: "assistant", content: "sure" },
    ]);
    // With enough budget, the image-bearing turn is preserved intact
    const kept = fitToTokenLimit([], history, "next?", 500);
    assert.equal(kept.chatHistory.length, 4);
    assert.deepEqual(kept.chatHistory[0].images, [
      "data:image/png;base64,AA==",
    ]);
  });
});

describe("SonioxStreamClient", () => {
  test("keeps the most recent 300 buffered chunks and does not retry on 401 errors", () => {
    const createdSockets: FakeWs[] = [];
    class FakeWs {
      static OPEN = 1;
      readyState = 0;
      binaryType = "blob";
      sent: unknown[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      onclose: ((e: unknown) => void) | null = null;
      constructor() {
        createdSockets.push(this);
      }
      send(data: unknown) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }

    const prevWindow = globalThis.window;
    const prevWebSocket = globalThis.WebSocket;
    (globalThis as unknown as { window: unknown }).window = {};
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWs;

    try {
      const client = new SonioxStreamClient();
      const errors: string[] = [];
      let reconnectingCalls = 0;
      let closedCalls = 0;

      client.connect(
        {
          apiKey: "bad-key",
          model: "stt-rt-v6",
          languageHints: ["en"],
          enableEndpointDetection: true,
          enableLanguageIdentification: true,
          enableTranslation: false,
          translationMode: "two-way",
        },
        {
          onTokens: () => {},
          onError: (e) => errors.push(String(e)),
          onReconnecting: () => reconnectingCalls++,
          onClose: () => closedCalls++,
        },
      );

      // Push 305 chunks while socket is still connecting -> oldest 5 dropped, latest 300 kept
      for (let i = 0; i < 305; i++) {
        client.sendAudio(new Int16Array([i]));
      }

      const ws = createdSockets[0];
      ws.readyState = FakeWs.OPEN;
      ws.onopen?.();

      // sent[0] is config JSON, sent[1..300] are the buffered Int16Arrays (values 5..304)
      assert.equal(ws.sent.length, 301);
      assert.equal((ws.sent[1] as Int16Array)[0], 5);
      assert.equal((ws.sent[300] as Int16Array)[0], 304);

      // Server returns 401 and closes -> must NOT schedule reconnects
      ws.onmessage?.({
        data: JSON.stringify({ error_code: 401, error_message: "Unauthorized" }),
      });
      ws.onclose?.({ code: 1008 });

      assert.ok(errors.includes("401: Unauthorized"));
      assert.equal(reconnectingCalls, 0);
      assert.equal(closedCalls, 1);
    } finally {
      (globalThis as unknown as { window: unknown }).window = prevWindow;
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = prevWebSocket;
    }
  });

  test("fires onReconnected (not onOpen) on reconnectNow() after opening, and fails immediately if initial connect never opens", () => {
    const createdSockets: FakeWs[] = [];
    class FakeWs {
      static OPEN = 1;
      readyState = 0;
      binaryType = "blob";
      sent: unknown[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      onclose: ((e: unknown) => void) | null = null;
      constructor() {
        createdSockets.push(this);
      }
      send(data: unknown) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }

    const prevWindow = globalThis.window;
    const prevWebSocket = globalThis.WebSocket;
    (globalThis as unknown as { window: unknown }).window = {};
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWs;

    try {
      const cfg = {
        apiKey: "valid-key",
        model: "stt-rt-v6",
        languageHints: ["en"],
        enableEndpointDetection: true,
        enableLanguageIdentification: true,
        enableTranslation: false,
        translationMode: "two-way" as const,
      };

      // Case 1: reconnectNow() before onclose increments reconnectAttempts
      const client = new SonioxStreamClient();
      let openCount = 0;
      let reconnectedCount = 0;
      client.connect(cfg, {
        onTokens: () => {},
        onOpen: () => openCount++,
        onReconnected: () => reconnectedCount++,
      });

      const first = createdSockets[0];
      first.readyState = FakeWs.OPEN;
      first.onopen?.();
      assert.equal(openCount, 1);
      assert.equal(reconnectedCount, 0);

      // Socket becomes non-OPEN and reconnectNow() fires before onclose
      first.readyState = 3;
      client.reconnectNow();
      const second = createdSockets[1];
      second.readyState = FakeWs.OPEN;
      second.onopen?.();
      assert.equal(openCount, 1);
      assert.equal(reconnectedCount, 1);
      client.disconnect();

      // Case 2: initial connection closes before ever opening -> immediate error + close, no retries
      const failingClient = new SonioxStreamClient();
      const errors: string[] = [];
      let reconnectingCalls = 0;
      let closedCalls = 0;
      failingClient.connect(cfg, {
        onTokens: () => {},
        onError: (e) => errors.push(String(e)),
        onReconnecting: () => reconnectingCalls++,
        onClose: () => closedCalls++,
      });
      createdSockets[2].onclose?.({ code: 1006 });
      assert.equal(reconnectingCalls, 0);
      assert.equal(closedCalls, 1);
      assert.ok(errors[0]?.includes("Could not connect to Soniox"));
    } finally {
      (globalThis as unknown as { window: unknown }).window = prevWindow;
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = prevWebSocket;
    }
  });
});

describe("normalizeLoadedConfig & parseDataUrl", () => {
  test("normalizeLoadedConfig rejects non-objects, migrates enableScreenVideo, and resets invalid languageHints", () => {
    assert.equal(normalizeLoadedConfig(null), undefined);
    assert.equal(normalizeLoadedConfig([]), undefined);
    assert.equal(normalizeLoadedConfig("bad"), undefined);
    assert.equal(normalizeLoadedConfig(42), undefined);

    const migrated = normalizeLoadedConfig({
      sonioxApiKey: "k1",
      enableScreenVideo: true,
      languageHints: "not-an-array",
    });
    assert.ok(migrated);
    assert.equal(migrated.sonioxApiKey, "k1");
    assert.equal(migrated.enableVideoCapture, true);
    assert.equal(
      "enableScreenVideo" in (migrated as unknown as Record<string, unknown>),
      false,
    );
    assert.deepEqual(migrated.languageHints, initialConfigState.languageHints);

    const badItems = normalizeLoadedConfig({ languageHints: ["en", 123] });
    assert.deepEqual(badItems?.languageHints, initialConfigState.languageHints);
  });

  test("parseDataUrl rejects missing data: prefix and empty payloads", () => {
    assert.equal(parseDataUrl("image/png;base64,AAAA", "image/png"), null);
    assert.equal(parseDataUrl("data:image/jpeg;base64,", "image/jpeg"), null);
    assert.equal(parseDataUrl("no-comma", "image/png"), null);
    assert.deepEqual(
      parseDataUrl("data:image/jpeg;base64,QUJD", "image/png"),
      { mimeType: "image/jpeg", data: "QUJD" },
    );
    assert.deepEqual(parseDataUrl("data:,QUJD", "image/png"), {
      mimeType: "image/png",
      data: "QUJD",
    });
  });
});

describe("getSessionTitle", () => {
  test("formats named and unnamed sessions consistently", () => {
    const createdAt = new Date("2026-01-01T10:00:00.000Z");
    assert.equal(getSessionTitle({ title: "Standup", createdAt }), "Standup");
    assert.ok(getSessionTitle({ title: "", createdAt }).startsWith("Session - "));
    assert.ok(
      getSessionTitle({ title: null, createdAt }).startsWith("Session - "),
    );
  });
});

describe("videoCapture helpers", () => {
  test("getTargetVideoBitrate scales bitrate with resolution and falls back cleanly", () => {
    assert.equal(getTargetVideoBitrate(), 4_000_000);
    assert.equal(getTargetVideoBitrate(1280, 720), 2_500_000);
    assert.equal(getTargetVideoBitrate(1920, 1080), 4_000_000);
    assert.equal(getTargetVideoBitrate(2560, 1440), 6_000_000);
    assert.equal(getTargetVideoBitrate(3840, 2160), 8_000_000);
  });

  test("getVideoTimeRanges aggregates segment bounds chronologically", () => {
    const chunks: VideoChunk[] = [
      {
        id: 2,
        sessionId: "s1",
        segmentId: "seg-2",
        startTimestamp: 10000,
        endTimestamp: 15000,
        mimeType: "video/webm",
        data: new Blob(["b"], { type: "video/webm" }),
      },
      {
        id: 1,
        sessionId: "s1",
        segmentId: "seg-1",
        startTimestamp: 2000,
        endTimestamp: 4000,
        mimeType: "video/webm",
        data: new Blob(["a1"], { type: "video/webm" }),
      },
      {
        id: 3,
        sessionId: "s1",
        segmentId: "seg-1",
        startTimestamp: 2000,
        endTimestamp: 6000,
        mimeType: "video/webm",
        data: new Blob(["a2"], { type: "video/webm" }),
      },
    ];
    assert.deepEqual(getVideoTimeRanges(chunks), [
      { startTimestamp: 2000, endTimestamp: 6000 },
      { startTimestamp: 10000, endTimestamp: 15000 },
    ]);
  });

  test("compileVideoSegments groups multi-chunk takes by segmentId and sorts chronologically", async () => {
    const chunks: VideoChunk[] = [
      {
        id: 2,
        sessionId: "sess-1",
        segmentId: "seg-b",
        startTimestamp: 5000,
        endTimestamp: 8000,
        mimeType: "video/webm",
        data: new Blob(["b1"], { type: "video/webm" }),
      },
      {
        id: 1,
        sessionId: "sess-1",
        segmentId: "seg-a",
        startTimestamp: 0,
        endTimestamp: 2000,
        mimeType: "video/webm",
        data: new Blob(["a1"], { type: "video/webm" }),
      },
      {
        id: 3,
        sessionId: "sess-1",
        segmentId: "seg-a",
        startTimestamp: 0,
        endTimestamp: 4000,
        mimeType: "video/webm",
        data: new Blob(["a2"], { type: "video/webm" }),
      },
    ];
    const segments = compileVideoSegments(chunks);
    assert.equal(segments.length, 2);
    assert.equal(segments[0].segmentId, "seg-a");
    assert.equal(segments[0].startTimestamp, 0);
    assert.equal(segments[0].endTimestamp, 4000);
    assert.equal(await segments[0].blob.text(), "a1a2");
    assert.equal(segments[1].segmentId, "seg-b");
    assert.equal(segments[1].endTimestamp, 8000);
  });

  test("computeTileRgbDiff detects localized, color, and corner changes uniformly", () => {
    const w = 48;
    const h = 27;
    const base = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      base[i * 4] = 100;
      base[i * 4 + 1] = 100;
      base[i * 4 + 2] = 100;
      base[i * 4 + 3] = 255;
    }
    assert.equal(computeTileRgbDiff(base, base), 0);
    assert.equal(computeTileRgbDiff(base, new Uint8ClampedArray(4)), 255);

    // Localized center edit (row 1, col 2 -> x in [16,24), y in [9,18))
    const centerEdit = new Uint8ClampedArray(base);
    for (let y = 9; y < 18; y++) {
      for (let x = 16; x < 24; x++) {
        const idx = (y * w + x) * 4;
        centerEdit[idx] = 200; // +100 red only (color change)
      }
    }
    assert.equal(computeTileRgbDiff(base, centerEdit), 100);

    // Corner activity (e.g. camera action or right-side app panel) is weighted equally at 1.0
    const bottomRightEdit = new Uint8ClampedArray(base);
    for (let y = 18; y < 27; y++) {
      for (let x = 40; x < 48; x++) {
        const idx = (y * w + x) * 4;
        bottomRightEdit[idx] = 200;
      }
    }
    assert.equal(computeTileRgbDiff(base, bottomRightEdit), 100);

    const topRightEdit = new Uint8ClampedArray(base);
    for (let y = 0; y < 9; y++) {
      for (let x = 40; x < 48; x++) {
        const idx = (y * w + x) * 4;
        topRightEdit[idx + 1] = 180;
      }
    }
    assert.equal(computeTileRgbDiff(base, topRightEdit), 80);

    // Optional right-corner downweighting (screen mode local-only) dampens PiP and toast corners
    assert.equal(
      computeTileRgbDiff(base, bottomRightEdit, w, h, 6, 3, {
        downweightRightCorners: true,
      }),
      25,
    );
    assert.equal(
      computeTileRgbDiff(base, topRightEdit, w, h, 6, 3, {
        downweightRightCorners: true,
      }),
      20,
    );
    // Center tile remains full weight
    assert.equal(
      computeTileRgbDiff(base, centerEdit, w, h, 6, 3, {
        downweightRightCorners: true,
      }),
      100,
    );
  });

  test("computeFrameQuality distinguishes blank, soft-blurred, and crisp frames", () => {
    const w = 96;
    const h = 54;
    const blank = new Uint8ClampedArray(w * h * 4);
    blank.fill(240);
    assert.deepEqual(computeFrameQuality(blank, w, h), {
      edgeDensity: 0,
      sharpnessRatio: 0,
    });

    // Gentle gradient has soft edges (g >= 12) but almost no strong edges (g >= 60) -> low sharpnessRatio
    const blurred = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = Math.min(255, Math.max(0, Math.round((x / w) * 255 * 3) % 255));
        const idx = (y * w + x) * 4;
        blurred[idx] = v;
        blurred[idx + 1] = v;
        blurred[idx + 2] = v;
        blurred[idx + 3] = 255;
      }
    }
    const blurredQuality = computeFrameQuality(blurred, w, h);
    assert.ok(blurredQuality.sharpnessRatio < 0.24);

    // High-contrast vertical stripes produce crisp strong edges
    const crisp = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = Math.floor(x / 3) % 2 === 0 ? 0 : 255;
        const idx = (y * w + x) * 4;
        crisp[idx] = v;
        crisp[idx + 1] = v;
        crisp[idx + 2] = v;
        crisp[idx + 3] = 255;
      }
    }
    const crispQuality = computeFrameQuality(crisp, w, h);
    assert.ok(crispQuality.edgeDensity > 0.3);
    assert.ok(crispQuality.sharpnessRatio > 0.8);
  });

  test("evaluateLocalVideoMoment handles quality, corner weighting, history dedup, color edits, and cue edge delta", () => {
    const makeGrid = (fill = 100) => {
      const g = new Uint8ClampedArray(48 * 27 * 4);
      for (let i = 0; i < 48 * 27; i++) {
        g[i * 4] = fill;
        g[i * 4 + 1] = fill;
        g[i * 4 + 2] = fill;
        g[i * 4 + 3] = 255;
      }
      return g;
    };
    const paintTile = (
      grid: Uint8ClampedArray,
      row: number,
      col: number,
      r: number,
      g: number,
      b: number,
    ) => {
      const copy = new Uint8ClampedArray(grid);
      for (let y = row * 9; y < (row + 1) * 9; y++) {
        for (let x = col * 8; x < (col + 1) * 8; x++) {
          const idx = (y * 48 + x) * 4;
          copy[idx] = r;
          copy[idx + 1] = g;
          copy[idx + 2] = b;
        }
      }
      return copy;
    };

    const crisp = { edgeDensity: 0.2, sharpnessRatio: 0.75 };
    const base = makeGrid(100);

    // Blank and blurry rejections
    assert.equal(
      evaluateLocalVideoMoment({
        currentGrid: base,
        quality: { edgeDensity: 0.005, sharpnessRatio: 0.9 },
        source: "screen",
        hasCue: false,
        recentCaptured: [],
        lastCheckedGrid: null,
      }).reason,
      "low_edge",
    );
    assert.equal(
      evaluateLocalVideoMoment({
        currentGrid: base,
        quality: { edgeDensity: 0.1, sharpnessRatio: 0.15 },
        source: "screen",
        hasCue: false,
        recentCaptured: [],
        lastCheckedGrid: null,
      }).reason,
      "low_sharpness",
    );

    // Initial crisp frame captured
    assert.equal(
      evaluateLocalVideoMoment({
        currentGrid: base,
        quality: crisp,
        source: "screen",
        hasCue: false,
        recentCaptured: [],
        lastCheckedGrid: null,
      }).shouldCapture,
      true,
    );

    // Small corner change (diff=40 -> weighted 10 < 16) suppressed on screen, captured on camera
    const cornerChange = paintTile(base, 2, 5, 140, 100, 100);
    assert.equal(
      evaluateLocalVideoMoment({
        currentGrid: cornerChange,
        quality: crisp,
        source: "screen",
        hasCue: false,
        recentCaptured: [{ grid: base, edgeDensity: crisp.edgeDensity }],
        lastCheckedGrid: base,
        lastCheckedEdgeDensity: crisp.edgeDensity,
      }).shouldCapture,
      false,
    );
    assert.equal(
      evaluateLocalVideoMoment({
        currentGrid: cornerChange,
        quality: crisp,
        source: "camera",
        hasCue: false,
        recentCaptured: [{ grid: base, edgeDensity: crisp.edgeDensity }],
        lastCheckedGrid: base,
        lastCheckedEdgeDensity: crisp.edgeDensity,
      }).shouldCapture,
      true,
    );

    // Color-only change in main area captured
    const colorEdit = paintTile(base, 1, 2, 140, 100, 100);
    assert.equal(
      evaluateLocalVideoMoment({
        currentGrid: colorEdit,
        quality: crisp,
        source: "screen",
        hasCue: false,
        recentCaptured: [{ grid: base, edgeDensity: crisp.edgeDensity }],
        lastCheckedGrid: base,
        lastCheckedEdgeDensity: crisp.edgeDensity,
      }).shouldCapture,
      true,
    );

    // Revisited duplicate in history rejected
    const slide2 = makeGrid(200);
    assert.equal(
      evaluateLocalVideoMoment({
        currentGrid: base,
        quality: crisp,
        source: "screen",
        hasCue: false,
        recentCaptured: [
          { grid: base, edgeDensity: crisp.edgeDensity },
          { grid: slide2, edgeDensity: crisp.edgeDensity },
        ],
        lastCheckedGrid: slide2,
        lastCheckedEdgeDensity: crisp.edgeDensity,
      }).reason,
      "duplicate_or_static",
    );

    // Subtle edit (tileDiff=3 < 6) still captured when transcript cue accompanies edge density jump >= 0.025
    const subtleEdit = paintTile(base, 1, 2, 103, 100, 100);
    assert.equal(
      evaluateLocalVideoMoment({
        currentGrid: subtleEdit,
        quality: { edgeDensity: 0.24, sharpnessRatio: 0.75 },
        source: "screen",
        hasCue: true,
        recentCaptured: [{ grid: base, edgeDensity: 0.2 }],
        lastCheckedGrid: base,
        lastCheckedEdgeDensity: 0.2,
      }).shouldCapture,
      true,
    );
    assert.equal(
      evaluateLocalVideoMoment({
        currentGrid: subtleEdit,
        quality: { edgeDensity: 0.24, sharpnessRatio: 0.75 },
        source: "screen",
        hasCue: false,
        recentCaptured: [{ grid: base, edgeDensity: 0.2 }],
        lastCheckedGrid: base,
        lastCheckedEdgeDensity: 0.2,
      }).shouldCapture,
      false,
    );
  });

  test("computeEdgeDensity distinguishes blank frames from textured content", () => {
    const w = 96;
    const h = 54;
    const blank = new Uint8ClampedArray(w * h * 4);
    blank.fill(240);
    assert.equal(computeEdgeDensity(blank, w, h), 0);

    const checkerboard = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = (Math.floor(x / 2) + Math.floor(y / 2)) % 2 === 0 ? 0 : 255;
        const idx = (y * w + x) * 4;
        checkerboard[idx] = v;
        checkerboard[idx + 1] = v;
        checkerboard[idx + 2] = v;
        checkerboard[idx + 3] = 255;
      }
    }
    assert.ok(computeEdgeDensity(checkerboard, w, h) > 0.5);
    assert.equal(computeEdgeDensity(new Uint8ClampedArray(4), w, h), 0);
  });

  test("hasVisualTranscriptCue detects general screen and camera visual cues", () => {
    assert.equal(hasVisualTranscriptCue("Look at the next slide here"), true);
    assert.equal(hasVisualTranscriptCue("Showing the product on camera"), true);
    assert.equal(hasVisualTranscriptCue("Let me open that document window"), true);
    assert.equal(hasVisualTranscriptCue("All unit tests pass now"), true);
    assert.equal(hasVisualTranscriptCue("How was your weekend?"), false);
    assert.equal(hasVisualTranscriptCue(""), false);
    assert.equal(hasVisualTranscriptCue(undefined), false);
  });

  test("evaluateVideoMomentDecision calls GoogleClassifier with low-res frames and parses noul scores", async () => {
    const prevFetch = globalThis.fetch;
    let capturedUrl = "";
    let capturedApiKey: string | null = null;
    let capturedBody: Record<string, unknown> = {};
    let mockNoul = { is_important_content: 0.94, is_meaningfully_new: 0.88 };

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (input instanceof Request) {
        capturedUrl = input.url;
        capturedApiKey = input.headers.get("x-goog-api-key");
        capturedBody = JSON.parse(await input.clone().text());
      } else {
        capturedUrl = String(input);
        capturedApiKey = new Headers(init?.headers).get("x-goog-api-key");
        capturedBody = JSON.parse(String(init?.body ?? "{}"));
      }
      return new Response(
        JSON.stringify({
          answers: {
            is_important_content: { noul: mockNoul.is_important_content, type: "noul" },
            is_meaningfully_new: { noul: mockNoul.is_meaningfully_new, type: "noul" },
          },
          usage: { total_input_tokens: 600, total_output_tokens: 0 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const approved = await evaluateVideoMomentDecision({
        apiKey: "test-key-123",
        model: "gemini-decision-2",
        currentFrameDataUrl: "data:image/jpeg;base64,CURR",
        previousFrameDataUrls: ["data:image/jpeg;base64,PREV1"],
        source: "screen",
        recentTranscript: "Look at this diagram",
      });

      assert.equal(
        capturedUrl,
        "https://generativelanguage.googleapis.com/v1beta/decisions",
      );
      assert.equal(capturedApiKey, "test-key-123");
      assert.equal(capturedBody.model, "gemini-decision-2");
      const parts = capturedBody.input as Array<{ type: string; data?: string; resolution?: string; text?: string }>;
      assert.ok(parts.some((p) => p.text?.includes("screen capture")));
      const images = parts.filter((p) => p.type === "image");
      assert.equal(images.length, 2);
      assert.equal(images[0].data, "PREV1");
      assert.equal(images[0].resolution, "low");
      assert.equal(images[1].data, "CURR");
      assert.equal(images[1].resolution, "low");
      assert.ok(parts.some((p) => p.text?.includes("Look at this diagram")));
      assert.deepEqual(approved, {
        shouldCapture: true,
        isImportantProb: 0.94,
        isNewProb: 0.88,
      });

      mockNoul = { is_important_content: 0.12, is_meaningfully_new: 0.95 };
      const rejected = await evaluateVideoMomentDecision({
        apiKey: "test-key-123",
        model: "gemini-decision-1",
        currentFrameDataUrl: "data:image/jpeg;base64,CURR2",
        previousFrameDataUrls: [],
        source: "camera",
      });
      const cameraParts = capturedBody.input as Array<{ type: string; text?: string }>;
      assert.ok(cameraParts.some((p) => p.text?.includes("camera feed")));
      assert.equal(capturedBody.model, "gemini-decision-1");
      assert.equal(rejected.shouldCapture, false);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  test("selectContextFrames keeps manual frames and evenly samples auto frames", () => {
    const frames: VideoFrame[] = Array.from({ length: 10 }, (_, i) => ({
      id: `f-${i}`,
      sessionId: "sess-1",
      timestamp: i * 1000,
      dataUrl: "data:image/jpeg;base64,AA==",
      width: 320,
      height: 180,
      isManual: i === 2 || i === 7,
    }));
    const selected = selectContextFrames(frames, 4);
    assert.equal(selected.length, 4);
    assert.ok(selected.some((f) => f.id === "f-2"));
    assert.ok(selected.some((f) => f.id === "f-7"));
    for (let i = 1; i < selected.length; i++) {
      assert.ok(selected[i].timestamp > selected[i - 1].timestamp);
    }
  });

  test("getMaxContextFrames scales frame count by ratio and handles edge cases", () => {
    assert.equal(getMaxContextFrames(0, 0.5), 0);
    assert.equal(getMaxContextFrames(10, 0), 0);
    assert.equal(getMaxContextFrames(1, 0.1), 1);
    assert.equal(getMaxContextFrames(10, 0.25), 3);
    assert.equal(getMaxContextFrames(20, 0.5), 10);
    assert.equal(getMaxContextFrames(20, 0.75), 15);
    assert.equal(getMaxContextFrames(20, 1), 20);
  });

  test("findNearestFrame picks latest frame within lookahead window and respects videoRanges", () => {
    const frames: VideoFrame[] = [
      { id: "f1", sessionId: "s", timestamp: 1000, dataUrl: "", width: 1, height: 1 },
      { id: "f2", sessionId: "s", timestamp: 5000, dataUrl: "", width: 1, height: 1 },
      { id: "f3", sessionId: "s", timestamp: 12000, dataUrl: "", width: 1, height: 1 },
    ];
    assert.equal(findNearestFrame(frames, 500)?.id, "f1");
    assert.equal(findNearestFrame(frames, 3000)?.id, "f1");
    assert.equal(findNearestFrame(frames, 4500)?.id, "f2");
    assert.equal(findNearestFrame(frames, 9000)?.id, "f2");
    assert.equal(findNearestFrame([], 1000), undefined);

    const ranges = [
      { startTimestamp: 1000, endTimestamp: 6000 },
      { startTimestamp: 11000, endTimestamp: 15000 },
    ];
    // Before first range -> empty
    assert.equal(
      findNearestFrame(frames, 0, { endTimestampMs: 900, videoRanges: ranges }),
      undefined,
    );
    // Inside first range -> matches f1
    assert.equal(
      findNearestFrame(frames, 2000, { endTimestampMs: 3000, videoRanges: ranges })?.id,
      "f1",
    );
    // In gap between ranges -> must NOT leak f2
    assert.equal(
      findNearestFrame(frames, 7000, { endTimestampMs: 9000, videoRanges: ranges }),
      undefined,
    );
    // After last range -> must NOT leak f3
    assert.equal(
      findNearestFrame(frames, 16000, { endTimestampMs: 18000, videoRanges: ranges }),
      undefined,
    );
    // Empty videoRanges -> empty
    assert.equal(
      findNearestFrame(frames, 2000, { endTimestampMs: 3000, videoRanges: [] }),
      undefined,
    );
  });

  test("fitToTokenLimit accounts for extraTokens from attached screen frames", () => {
    const t1 = makeTranscript("t1", { speakerId: "1", text: "A".repeat(400) });
    const t2 = makeTranscript("t2", { speakerId: "2", text: "B".repeat(80) });
    const withoutExtra = fitToTokenLimit([t1, t2], [], "q?", 220, 0);
    assert.deepEqual(
      withoutExtra.transcripts.map((t) => t.id),
      ["t1", "t2"],
    );
    const withExtra = fitToTokenLimit([t1, t2], [], "q?", 220, 120);
    assert.deepEqual(
      withExtra.transcripts.map((t) => t.id),
      ["t2"],
    );
  });
});

describe("webmSubtitles", () => {
  const buildMinimalWebm = (unknownSizes: boolean): Uint8Array<ArrayBuffer> => {
    const concat = (...parts: Uint8Array[]) => {
      const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
      const out = new Uint8Array(total);
      let off = 0;
      for (const p of parts) {
        out.set(p, off);
        off += p.byteLength;
      }
      return out;
    };
    const vint = (val: number) => Uint8Array.of(0x80 | val);
    const elem = (id: number[], payload: Uint8Array, unknown = false) =>
      concat(
        Uint8Array.from(id),
        unknown ? Uint8Array.of(0xff) : vint(payload.byteLength),
        payload,
      );

    const ebml = elem(
      [0x1a, 0x45, 0xdf, 0xa3],
      elem([0x42, 0x82], new TextEncoder().encode("webm")),
    );
    const info = elem(
      [0x15, 0x49, 0xa9, 0x66],
      elem([0x2a, 0xd7, 0xb1], Uint8Array.of(0x0f, 0x42, 0x40)), // 1_000_000 ns
    );
    const tracks = elem(
      [0x16, 0x54, 0xae, 0x6b],
      elem(
        [0xae],
        concat(
          elem([0xd7], Uint8Array.of(1)), // TrackNumber = 1
          elem([0x73, 0xc5], Uint8Array.of(0x11)), // TrackUID = 0x11
          elem([0x83], Uint8Array.of(1)), // TrackType = video
          elem([0x86], new TextEncoder().encode("V_VP8")),
        ),
      ),
    );
    const simpleBlock = elem(
      [0xa3],
      Uint8Array.of(0x81, 0x00, 0x64, 0x80, 0xde, 0xad), // track 1, rel=100ms
    );
    const cluster = elem(
      [0x1f, 0x43, 0xb6, 0x75],
      concat(
        elem([0xe7], Uint8Array.of(0)), // ClusterTimestamp = 0
        simpleBlock,
      ),
      unknownSizes,
    );
    const seg = elem(
      [0x18, 0x53, 0x80, 0x67],
      concat(info, tracks, cluster),
      unknownSizes,
    );
    return concat(ebml, seg);
  };

  test("buildSegmentSubtitleCues filters overlapping transcripts and offsets to segment start", () => {
    const cues = buildSegmentSubtitleCues(
      [
        makeTranscript("before", {
          startTimestamp: 0,
          endTimestamp: 5000,
          text: "Before segment",
        }),
        makeTranscript("inside", {
          speakerId: "2",
          startTimestamp: 5500,
          endTimestamp: 7200,
          text: "Hello",
          translation: "Halo",
        }),
        makeTranscript("empty", {
          startTimestamp: 6000,
          endTimestamp: 6500,
          text: "   ",
        }),
        makeTranscript("after", {
          startTimestamp: 15000,
          endTimestamp: 17000,
          text: "Too far after",
        }),
      ],
      5000,
      10000,
    );
    assert.deepEqual(cues, [
      { startMs: 500, endMs: 2200, text: "Speaker 2: Hello\n(Halo)" },
    ]);
  });

  test("embedSubtitlesInWebm injects D_WEBVTT/SUBTITLES track and BlockGroups with unknown-size WebM", () => {
    const input = buildMinimalWebm(true);
    const muxed = embedSubtitlesInWebm(input, [
      { startMs: 200, endMs: 1200, text: "Speaker 1: First cue" },
      { startMs: 40000, endMs: 42000, text: "Speaker 2: Late cue" },
    ]);
    const text = Buffer.from(muxed).toString("latin1");

    assert.ok(text.includes("D_WEBVTT/SUBTITLES"));
    assert.ok(text.includes("\n\nSpeaker 1: First cue"));
    assert.ok(text.includes("\n\nSpeaker 2: Late cue"));
    // Verify BlockGroup (0xA0) + BlockDuration (0x9B) bytes are present
    assert.ok(muxed.includes(0xa0));
    assert.ok(muxed.includes(0x9b));
    // Verify original video simpleBlock payload is preserved untouched
    assert.ok(text.includes("V_VP8"));
    // TrackNumber 2 (0x82) and relative timestamp 200ms (0x00c8) for first cue
    const firstCueIdx = text.indexOf("\n\nSpeaker 1: First cue");
    assert.equal(muxed[firstCueIdx - 4], 0x82);
    assert.equal(muxed[firstCueIdx - 3], 0x00);
    assert.equal(muxed[firstCueIdx - 2], 0xc8);
    assert.equal(muxed[firstCueIdx - 1], 0x00);
    // Standalone cluster created for late cue (>32.7s past cluster 0) with rel=0
    const lateCueIdx = text.indexOf("\n\nSpeaker 2: Late cue");
    assert.equal(muxed[lateCueIdx - 4], 0x82);
    assert.equal(muxed[lateCueIdx - 3], 0x00);
    assert.equal(muxed[lateCueIdx - 2], 0x00);
  });

  test("embedSubtitlesInWebm passes through empty cues and non-WebM bytes unchanged", () => {
    const valid = buildMinimalWebm(false);
    assert.strictEqual(embedSubtitlesInWebm(valid, []), valid);

    const garbage = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9, 10);
    assert.strictEqual(
      embedSubtitlesInWebm(garbage, [{ startMs: 0, endMs: 1000, text: "Hi" }]),
      garbage,
    );
  });

  const buildCustomWebm = (opts: {
    tracks: Array<{ num: number; uid: number; type: number; codec: string }>;
    clusters: Array<{
      ts: number;
      blocks: Array<{ track: number; relMs: number; payload: number[] }>;
    }>;
    unknownSizes?: boolean;
  }): Uint8Array<ArrayBuffer> => {
    const concat = (...parts: Uint8Array[]) => {
      const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
      const out = new Uint8Array(total);
      let off = 0;
      for (const p of parts) {
        out.set(p, off);
        off += p.byteLength;
      }
      return out;
    };
    const vint = (val: number) => Uint8Array.of(0x80 | val);
    const elem = (id: number[], payload: Uint8Array, unknown = false) =>
      concat(
        Uint8Array.from(id),
        unknown ? Uint8Array.of(0xff) : vint(payload.byteLength),
        payload,
      );
    const uintBytes = (v: number) => {
      if (v <= 0) return Uint8Array.of(0);
      const out: number[] = [];
      let rem = v;
      while (rem > 0) {
        out.unshift(rem % 256);
        rem = Math.floor(rem / 256);
      }
      return Uint8Array.from(out);
    };

    const ebml = elem(
      [0x1a, 0x45, 0xdf, 0xa3],
      elem([0x42, 0x82], new TextEncoder().encode("webm")),
    );
    const info = elem(
      [0x15, 0x49, 0xa9, 0x66],
      elem([0x2a, 0xd7, 0xb1], Uint8Array.of(0x0f, 0x42, 0x40)),
    );
    const tracks = elem(
      [0x16, 0x54, 0xae, 0x6b],
      concat(
        ...opts.tracks.map((t) =>
          elem(
            [0xae],
            concat(
              elem([0xd7], Uint8Array.of(t.num)),
              elem([0x73, 0xc5], Uint8Array.of(t.uid)),
              elem([0x83], Uint8Array.of(t.type)),
              elem([0x86], new TextEncoder().encode(t.codec)),
            ),
          ),
        ),
      ),
    );
    const clusters = opts.clusters.map((c) =>
      elem(
        [0x1f, 0x43, 0xb6, 0x75],
        concat(
          elem([0xe7], uintBytes(c.ts)),
          ...c.blocks.map((b) => {
            const relU = b.relMs < 0 ? b.relMs + 0x10000 : b.relMs;
            return elem(
              [0xa3],
              Uint8Array.of(
                0x80 | b.track,
                (relU >> 8) & 0xff,
                relU & 0xff,
                0x80,
                ...b.payload,
              ),
            );
          }),
        ),
        Boolean(opts.unknownSizes),
      ),
    );
    const seg = elem(
      [0x18, 0x53, 0x80, 0x67],
      concat(info, tracks, ...clusters),
      Boolean(opts.unknownSizes),
    );
    return concat(ebml, seg);
  };

  test("stitchWebmSegments passes through contiguous single segment and falls back cleanly on non-WebM bytes", () => {
    const single = buildMinimalWebm(false);
    const oneRes = stitchWebmSegments([
      { bytes: single, startTimestamp: 0, endTimestamp: 3000 },
    ]);
    assert.strictEqual(oneRes.bytes, single);
    assert.deepEqual(oneRes.timelineMap, [
      {
        sourceStartMs: 0,
        sourceEndMs: 3000,
        stitchedStartMs: 0,
        stitchedEndMs: 3000,
      },
    ]);

    const stubA = Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3, 1, 2);
    const stubB = Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3, 3, 4);
    const fallback = stitchWebmSegments([
      { bytes: stubA, startTimestamp: 0, endTimestamp: 1000 },
      { bytes: stubB, startTimestamp: 4000, endTimestamp: 6000 },
    ]);
    assert.deepEqual(
      Array.from(fallback.bytes),
      [0x1a, 0x45, 0xdf, 0xa3, 1, 2, 0x1a, 0x45, 0xdf, 0xa3, 3, 4],
    );
    assert.equal(fallback.timelineMap[1].stitchedStartMs, 4000);
    assert.equal(fallback.timelineMap[1].stitchedEndMs, 6000);
  });

  test("stitchWebmSegments preserves gaps, matches transcript duration, fills gap keyframes, and remaps swapped tracks", () => {
    const readDurationFloat64 = (bytes: Uint8Array): number | null => {
      for (let i = 0; i < bytes.byteLength - 11; i++) {
        if (bytes[i] === 0x44 && bytes[i + 1] === 0x89 && bytes[i + 2] === 0x88) {
          return new DataView(
            bytes.buffer,
            bytes.byteOffset + i + 3,
            8,
          ).getFloat64(0, false);
        }
      }
      return null;
    };

    const part1 = buildCustomWebm({
      tracks: [
        { num: 1, uid: 0x11, type: 1, codec: "V_VP8" },
        { num: 2, uid: 0x12, type: 2, codec: "A_OPUS" },
      ],
      clusters: [
        {
          ts: 0,
          blocks: [
            { track: 1, relMs: 0, payload: [0xaa, 0x01] },
            { track: 2, relMs: 500, payload: [0xbb, 0x01] },
          ],
        },
      ],
      unknownSizes: true,
    });
    const part2 = buildCustomWebm({
      tracks: [
        { num: 1, uid: 0x21, type: 2, codec: "A_OPUS" },
        { num: 2, uid: 0x22, type: 1, codec: "V_VP8" },
      ],
      clusters: [
        {
          ts: 100,
          blocks: [
            { track: 2, relMs: 0, payload: [0xaa, 0x02] },
            { track: 1, relMs: 200, payload: [0xbb, 0x02] },
          ],
        },
      ],
      unknownSizes: true,
    });

    const gapFrame = Uint8Array.of(0xca, 0xfe, 0xba, 0xbe);
    const stitched = stitchWebmSegments(
      [
        { bytes: part1, startTimestamp: 1000, endTimestamp: 1600 },
        { bytes: part2, startTimestamp: 5000, endTimestamp: 5500 },
      ],
      {
        targetDurationMs: 8000,
        gapVideoKeyframe: gapFrame,
        gapKeyframeIntervalMs: 1000,
      },
    );

    assert.equal(stitched.bytes[0], 0x1a);
    assert.equal(stitched.bytes[1], 0x45);
    assert.equal(stitched.bytes[2], 0xdf);
    assert.equal(stitched.bytes[3], 0xa3);
    // Duration matches transcript target duration (8000ms)
    assert.equal(readDurationFloat64(stitched.bytes), 8000);

    // Timeline map preserves leading (0..1000) and middle (1533..5000) gaps
    assert.equal(stitched.timelineMap.length, 2);
    assert.equal(stitched.timelineMap[0].stitchedStartMs, 1000);
    assert.equal(stitched.timelineMap[0].stitchedEndMs, 1533);
    assert.equal(stitched.timelineMap[1].stitchedStartMs, 5000);
    assert.equal(stitched.timelineMap[1].stitchedEndMs, 5233);

    // Gap keyframes are inserted into leading, middle, and trailing gaps on video track 1 (0x81)
    let gapHits = 0;
    for (let i = 4; i < stitched.bytes.byteLength - 4; i++) {
      if (
        stitched.bytes[i - 4] === 0x81 &&
        stitched.bytes[i - 1] === 0x80 &&
        stitched.bytes[i] === 0xca &&
        stitched.bytes[i + 1] === 0xfe &&
        stitched.bytes[i + 2] === 0xba &&
        stitched.bytes[i + 3] === 0xbe
      ) {
        gapHits++;
      }
    }
    assert.ok(gapHits >= 6, `Expected gap keyframes in all gaps, got ${gapHits}`);

    // Verify swapped Part 2 video block (0xaa 0x02) was remapped to Track 1 (0x81)
    // and audio block (0xbb 0x02) was remapped to Track 2 (0x82)
    const v2Idx = stitched.bytes.findIndex(
      (b, i) => b === 0xaa && stitched.bytes[i + 1] === 0x02,
    );
    assert.ok(v2Idx > 4);
    assert.equal(stitched.bytes[v2Idx - 4], 0x81);
    const a2Idx = stitched.bytes.findIndex(
      (b, i) => b === 0xbb && stitched.bytes[i + 1] === 0x02,
    );
    assert.ok(a2Idx > 4);
    assert.equal(stitched.bytes[a2Idx - 4], 0x82);

    // Verify Part 2 cluster timestamp was shifted to 5000 (0x13 0x88)
    const hasShiftedClusterTs = stitched.bytes.some(
      (b, i) =>
        b === 0xe7 &&
        stitched.bytes[i + 1] === 0x82 &&
        stitched.bytes[i + 2] === 0x13 &&
        stitched.bytes[i + 3] === 0x88,
    );
    assert.ok(hasShiftedClusterTs);
  });

  test("stitchWebmSegments fills leading and trailing gaps for a single video segment", () => {
    const single = buildMinimalWebm(false);
    const gapFrame = Uint8Array.of(0x11, 0x22, 0x33);
    const stitched = stitchWebmSegments(
      [{ bytes: single, startTimestamp: 2000, endTimestamp: 2500 }],
      { targetDurationMs: 5000, gapVideoKeyframe: gapFrame },
    );
    assert.equal(stitched.timelineMap[0].stitchedStartMs, 2000);
    assert.equal(stitched.timelineMap[0].stitchedEndMs, 2133);
    let dur: number | null = null;
    for (let i = 0; i < stitched.bytes.byteLength - 11; i++) {
      if (
        stitched.bytes[i] === 0x44 &&
        stitched.bytes[i + 1] === 0x89 &&
        stitched.bytes[i + 2] === 0x88
      ) {
        dur = new DataView(
          stitched.bytes.buffer,
          stitched.bytes.byteOffset + i + 3,
          8,
        ).getFloat64(0, false);
        break;
      }
    }
    assert.equal(dur, 5000);
  });

  test("inspectWebmVideoTrack, extractFirstVideoKeyframe, and hasTimelineGaps work on WebM bytes", () => {
    const webm = buildMinimalWebm(false);
    const info = inspectWebmVideoTrack(webm);
    assert.deepEqual(info, { codecId: "V_VP8", width: 1280, height: 720 });
    const kf = extractFirstVideoKeyframe(webm);
    assert.deepEqual(kf, Uint8Array.of(0xde, 0xad));

    assert.equal(
      hasTimelineGaps([{ startTimestamp: 0, endTimestamp: 5000 }], 5000),
      false,
    );
    assert.equal(
      hasTimelineGaps([{ startTimestamp: 2000, endTimestamp: 5000 }], 5000),
      true,
    );
    assert.equal(
      hasTimelineGaps(
        [
          { startTimestamp: 0, endTimestamp: 2000 },
          { startTimestamp: 4000, endTimestamp: 6000 },
        ],
        6000,
      ),
      true,
    );
    assert.equal(
      hasTimelineGaps([{ startTimestamp: 0, endTimestamp: 2000 }], 5000),
      true,
    );
  });

  test("buildStitchedSubtitleCues keeps all transcripts including leading, middle, and trailing gaps at session timestamps", () => {
    const part1 = buildMinimalWebm(false);
    const part2 = buildMinimalWebm(false);
    const stitched = stitchWebmSegments(
      [
        { bytes: part1, startTimestamp: 2000, endTimestamp: 3000 },
        { bytes: part2, startTimestamp: 10000, endTimestamp: 12000 },
      ],
      { targetDurationMs: 15000 },
    );

    const cues = buildStitchedSubtitleCues(
      [
        makeTranscript("lead", {
          speakerId: "1",
          startTimestamp: 200,
          endTimestamp: 1200,
          text: "Leading gap line",
        }),
        makeTranscript("p1", {
          speakerId: "1",
          startTimestamp: 2100,
          endTimestamp: 2900,
          text: "Part one line",
        }),
        makeTranscript("gap", {
          speakerId: "2",
          startTimestamp: 4000,
          endTimestamp: 6000,
          text: "Gap line",
        }),
        makeTranscript("p2", {
          speakerId: "2",
          startTimestamp: 10100,
          endTimestamp: 10900,
          text: "Part two line",
        }),
        makeTranscript("tail", {
          speakerId: "1",
          startTimestamp: 13000,
          endTimestamp: 15000,
          text: "Trailing gap line",
        }),
      ],
      stitched.timelineMap,
    );

    assert.deepEqual(cues, [
      { startMs: 200, endMs: 1200, text: "Speaker 1: Leading gap line" },
      { startMs: 2100, endMs: 2900, text: "Speaker 1: Part one line" },
      { startMs: 4000, endMs: 6000, text: "Speaker 2: Gap line" },
      { startMs: 10100, endMs: 10900, text: "Speaker 2: Part two line" },
      { startMs: 13000, endMs: 15000, text: "Speaker 1: Trailing gap line" },
    ]);

    const muxed = embedSubtitlesInWebm(stitched.bytes, cues);
    const text = Buffer.from(muxed).toString("latin1");
    assert.ok(text.includes("D_WEBVTT/SUBTITLES"));
    assert.ok(text.includes("Speaker 1: Leading gap line"));
    assert.ok(text.includes("Speaker 1: Part one line"));
    assert.ok(text.includes("Speaker 2: Gap line"));
    assert.ok(text.includes("Speaker 2: Part two line"));
    assert.ok(text.includes("Speaker 1: Trailing gap line"));
  });
});

describe("useResizablePanels helpers", () => {
  test("reserves collapsed rail width and keeps open panes within viewport", () => {
    const base = { left: 320, right: 384 };

    assert.equal(
      getOtherReservedWidth("left", base, {
        left: false,
        main: false,
        right: true,
      }),
      320 + COLLAPSED_RAIL_WIDTH,
    );
    assert.equal(
      getOtherReservedWidth("left", base, {
        left: false,
        main: true,
        right: false,
      }),
      COLLAPSED_RAIL_WIDTH + MIN_RIGHT_WIDTH,
    );
    assert.equal(
      getOtherReservedWidth("right", base, {
        left: true,
        main: false,
        right: false,
      }),
      320 + COLLAPSED_RAIL_WIDTH,
    );

    // Expanding left when right is already wide clamps to preserve MIN_MAIN_WIDTH (320)
    const clamped = clampOpenWidths(
      { left: 320, right: 800 },
      { left: false, main: false, right: false },
      1280,
    );
    assert.equal(clamped.left, MIN_LEFT_WIDTH);
    assert.equal(clamped.right, 1280 - MIN_LEFT_WIDTH - 320);

    // With main collapsed, left clamps against collapsed rail + MIN_RIGHT_WIDTH
    const clampedMainCollapsed = clampOpenWidths(
      { left: 1100, right: 384 },
      { left: false, main: true, right: false },
      1280,
    );
    assert.equal(
      clampedMainCollapsed.left,
      1280 - COLLAPSED_RAIL_WIDTH - MIN_RIGHT_WIDTH,
    );
  });
});

describe("video capture source helpers", () => {
  test("parses screen, default camera, and specific camera deviceId sources", () => {
    assert.equal(getVideoSourceKind("screen"), "screen");
    assert.equal(getVideoSourceKind("camera"), "camera");
    assert.equal(getVideoSourceKind("camera:usb-1"), "camera");
    assert.equal(getCameraDeviceId("screen"), undefined);
    assert.equal(getCameraDeviceId("camera"), undefined);
    assert.equal(getCameraDeviceId("camera:usb-1"), "usb-1");
  });
});
