/* eslint-disable @typescript-eslint/no-explicit-any */
import { Page } from "@playwright/test";

export interface MockToken {
  text: string;
  start_ms?: number;
  end_ms?: number;
  duration_ms?: number;
  is_final: boolean;
  speaker: string;
  translation_status?: "original" | "translation";
  language?: string;
}

export interface MockConfigOverrides {
  sonioxApiKey?: string;
  googleApiKey?: string;
  aiModel?: string;
  aiThinkingLevel?: string;
  decisionModel?: string;
  transcriptionModel?: string;
  languageHints?: string[];
  enableEndpointDetection?: boolean;
  enableLanguageIdentification?: boolean;
  enableTranslation?: boolean;
  translationMode?: "one-way" | "two-way";
  audioRouting?: "mix" | "mic-only" | "speaker-only";
  translationTargetLanguage?: string;
  translationLanguageA?: string;
  translationLanguageB?: string;
  enableKeepAwake?: boolean;
  enableVideoCapture?: boolean;
  videoCaptureSource?: "screen" | "camera" | `camera:${string}`;
  videoMomentsMethod?: "auto" | "online" | "offline";
}

export interface SetupMockOptions {
  seedConfig?: boolean | MockConfigOverrides;
  autoEmitTokens?: boolean;
  initialTokens?: MockToken[];
  reconnectTokens?: MockToken[];
  sampleRate?: number;
  audioSamplesPerRecording?: number;
  disableDisplayMedia?: boolean;
  displayMediaNoAudio?: boolean;
  cameras?: Array<{ deviceId: string; label: string }>;
}

export const DEFAULT_MOCK_TOKENS: MockToken[] = [
  {
    text: "Hello",
    start_ms: 100,
    duration_ms: 200,
    is_final: true,
    speaker: "1",
    translation_status: "original",
    language: "en",
  },
  {
    text: " world",
    start_ms: 300,
    duration_ms: 200,
    is_final: true,
    speaker: "1",
    translation_status: "original",
    language: "en",
  },
  {
    text: "Hola mundo",
    start_ms: 100,
    duration_ms: 400,
    is_final: true,
    speaker: "1",
    translation_status: "translation",
    language: "es",
  },
];

export async function setupMockEnvironment(
  page: Page,
  options: SetupMockOptions = {},
) {
  const {
    seedConfig = false,
    autoEmitTokens = true,
    initialTokens = DEFAULT_MOCK_TOKENS,
    reconnectTokens,
    sampleRate = 16000,
    audioSamplesPerRecording = 32000, // 2.0s at 16kHz -> auto-flushes to IndexedDB
    disableDisplayMedia = false,
    displayMediaNoAudio = false,
    cameras = [],
  } = options;

  await page.addInitScript(
    ({
      seedCfg,
      autoEmit,
      tokens,
      reconnTokens,
      ctxSampleRate,
      sampleCount,
      noDisplayMedia,
      noDisplayAudio,
      mockCameras,
    }) => {
      (window as any).__sentWsConfigs = [];
      (window as any).__playedAudioBuffers = [];
      (window as any).__geminiRequests = [];
      (window as any).__decisionRequests = [];
      (window as any).__userMediaCalls = 0;
      (window as any).__cameraMediaCalls = 0;
      (window as any).__cameraDeviceRequests = [];
      (window as any).__displayMediaCalls = 0;
      (window as any).__wakeLockRequested = 0;
      (window as any).__wakeLockReleased = 0;
      (window as any).__wsConnectedCount = 0;
      (window as any).__mockSonioxTokens = tokens;

      // Seed localStorage config once per browser context
      if (seedCfg && !window.localStorage.getItem("transcribee:config")) {
        const defaultConfig = {
          sonioxApiKey: "test-soniox-key-xyz",
          googleApiKey: "test-gemini-key-xyz",
          aiModel: "gemini-helium",
          aiThinkingLevel: "low",
          decisionModel: "gemini-decision-2",
          transcriptionModel: "stt-rt-v6",
          languageHints: ["en", "id"],
          enableEndpointDetection: true,
          enableLanguageIdentification: true,
          enableTranslation: false,
          translationMode: "two-way",
          audioRouting: "mic-only",
          translationTargetLanguage: "id",
          translationLanguageA: "en",
          translationLanguageB: "id",
          enableKeepAwake: true,
          enableVideoCapture: false,
          videoCaptureSource: "screen",
          videoMomentsMethod: "auto",
          ...(typeof seedCfg === "object" ? seedCfg : {}),
        };
        window.localStorage.setItem(
          "transcribee:config",
          JSON.stringify(defaultConfig),
        );
      }

      // Mock Gemini SSE endpoint so real askGeminiStream + LangChain streaming run end-to-end
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;

        if (url.includes("/v1beta/decisions")) {
          const reqObj = input instanceof Request ? input : null;
          let parsedBody: any = {};
          const rawBody = reqObj
            ? await reqObj.clone().text()
            : typeof init?.body === "string"
              ? init.body
              : "";
          if (rawBody) {
            try {
              parsedBody = JSON.parse(rawBody);
            } catch {
              // ignore unparseable body
            }
          }
          const headers = reqObj ? reqObj.headers : new Headers(init?.headers);
          (window as any).__decisionRequests.push({
            model: parsedBody.model,
            apiKey: headers.get("x-goog-api-key"),
            inputCount: Array.isArray(parsedBody.input)
              ? parsedBody.input.length
              : 0,
            imageCount: Array.isArray(parsedBody.input)
              ? parsedBody.input.filter((p: any) => p?.type === "image").length
              : 0,
            body: parsedBody,
          });

          const handler = (window as any).__mockDecisionHandler;
          const result =
            typeof handler === "function"
              ? handler(parsedBody)
              : { isImportant: 0.95, isNew: 0.95 };

          if (result?.status && result.status >= 400) {
            return new Response(
              JSON.stringify({ error: { message: "Mock decision error" } }),
              {
                status: result.status,
                headers: { "Content-Type": "application/json" },
              },
            );
          }

          return new Response(
            JSON.stringify({
              answers: {
                is_important_content: {
                  type: "noul",
                  noul: result?.isImportant ?? 0.95,
                  confidence: result?.isImportant ?? 0.95,
                },
                is_meaningfully_new: {
                  type: "noul",
                  noul: result?.isNew ?? 0.95,
                  confidence: result?.isNew ?? 0.95,
                },
              },
              usage: { total_input_tokens: 344, total_output_tokens: 0 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        if (url.includes("generativelanguage.googleapis.com")) {
          if (init?.body && typeof init.body === "string") {
            try {
              (window as any).__geminiRequests.push(JSON.parse(init.body));
            } catch {
              // ignore unparseable body
            }
          }

          const signal = init?.signal;
          const words =
            "This is a mock response from Gemini based on the transcript.".split(
              " ",
            );
          const encoder = new TextEncoder();

          const stream = new ReadableStream({
            start(controller) {
              let idx = 0;
              let timer: ReturnType<typeof setTimeout> | null = null;
              const onAbort = () => {
                if (timer) clearTimeout(timer);
                controller.error(new DOMException("Aborted", "AbortError"));
              };
              if (signal?.aborted) {
                onAbort();
                return;
              }
              signal?.addEventListener("abort", onAbort, { once: true });

              const pushNext = () => {
                if (signal?.aborted) return;
                if (idx >= words.length) {
                  signal?.removeEventListener("abort", onAbort);
                  controller.close();
                  return;
                }
                const text =
                  idx === words.length - 1 ? words[idx] : words[idx] + " ";
                // Include a thinking + text mixed chunk on the first packet to cover thinkingConfig responses
                const parts =
                  idx === 0
                    ? [
                        { thought: true, text: "Analyzing transcript..." },
                        { text },
                      ]
                    : [{ text }];
                const payload = {
                  candidates: [
                    {
                      content: { role: "model", parts },
                      ...(idx === words.length - 1
                        ? { finishReason: "STOP" }
                        : {}),
                    },
                  ],
                };
                controller.enqueue(
                  encoder.encode(`data: ${JSON.stringify(payload)}\n\n`),
                );
                idx++;
                timer = setTimeout(pushNext, 45);
              };

              timer = setTimeout(pushNext, 45);
            },
          });

          return new Response(stream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        }

        return originalFetch(input, init);
      };

      // Mock WakeLock to avoid console permission warnings
      class MockWakeLockSentinel extends EventTarget {
        released = false;
        type = "screen";
        async release() {
          this.released = true;
          (window as any).__wakeLockReleased++;
          this.dispatchEvent(new Event("release"));
        }
      }
      Object.defineProperty(navigator, "wakeLock", {
        value: {
          request: async () => {
            (window as any).__wakeLockRequested++;
            return new MockWakeLockSentinel();
          },
        },
        configurable: true,
        writable: true,
      });

      // Mock WebSocket duplex stream
      class MockWebSocket extends EventTarget {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSING = 2;
        static CLOSED = 3;

        readyState = 0;
        binaryType = "blob";
        url = "";
        onopen: any = null;
        onmessage: any = null;
        onerror: any = null;
        onclose: any = null;

        constructor(url: string) {
          super();
          this.url = url;
          (window as any).__lastWs = this;
          (window as any).__wsConnectedCount++;
          setTimeout(() => {
            if (this.readyState !== 0) return;
            this.readyState = 1;
            const openEvent = new Event("open");
            this.dispatchEvent(openEvent);
            if (this.onopen) this.onopen(openEvent);
          }, 15);
        }

        send(data: any) {
          if (typeof data === "string") {
            try {
              (window as any).__sentWsConfigs.push(JSON.parse(data));
            } catch {
              // ignore non-JSON
            }
            if (autoEmit) {
              setTimeout(() => {
                if (this.readyState !== 1) return;
                const count = (window as any).__wsConnectedCount || 1;
                const batch =
                  count > 1 && reconnTokens
                    ? reconnTokens
                    : (window as any).__mockSonioxTokens;
                this.pushTokens(batch);
              }, 20);
            }
          }
        }

        pushTokens(tokenBatch: any[]) {
          const messageEvent = new MessageEvent("message", {
            data: JSON.stringify({ tokens: tokenBatch }),
          });
          this.dispatchEvent(messageEvent);
          if (this.onmessage) this.onmessage(messageEvent);
        }

        pushError(code: number, message: string) {
          const messageEvent = new MessageEvent("message", {
            data: JSON.stringify({
              error_code: code,
              error_message: message,
            }),
          });
          this.dispatchEvent(messageEvent);
          if (this.onmessage) this.onmessage(messageEvent);
        }

        simulateDrop() {
          this.readyState = 3;
          const closeEvent = new CloseEvent("close", {
            code: 1006,
            reason: "Connection dropped unexpectedly",
            wasClean: false,
          });
          this.dispatchEvent(closeEvent);
          if (this.onclose) this.onclose(closeEvent);
        }

        close() {
          this.readyState = 3;
          const closeEvent = new Event("close");
          this.dispatchEvent(closeEvent);
          if (this.onclose) this.onclose(closeEvent);
        }
      }

      (window as any).WebSocket = MockWebSocket;

      // Mock mediaDevices
      const createMockTrack = () => ({
        stop: () => {},
        enabled: true,
        onended: null as any,
      });

      if (!window.navigator.mediaDevices) {
        Object.defineProperty(window.navigator, "mediaDevices", {
          value: {},
          writable: true,
          configurable: true,
        });
      }
      (window.navigator.mediaDevices as any).enumerateDevices = async () => [
        { kind: "audioinput", deviceId: "default", label: "Mock Mic" },
        { kind: "audiooutput", deviceId: "default", label: "Mock Speaker" },
        ...mockCameras.map((c: { deviceId: string; label: string }) => ({
          kind: "videoinput",
          deviceId: c.deviceId,
          label: c.label,
        })),
      ];
      const createCanvasVideoTrack = (
        label: string,
        color: string,
        globalDrawName: string,
        width = 320,
        height = 180,
      ) => {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const draw = (text: string, bg = color) => {
          const ctx = canvas.getContext("2d");
          if (!ctx) return;
          ctx.fillStyle = bg;
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          if (text) {
            ctx.fillStyle = "#ffffff";
            ctx.font = "bold 20px sans-serif";
            ctx.fillText(text, 20, 96);
          }
        };
        draw(label, color);
        (window as any)[globalDrawName] = draw;

        const canvasStream =
          typeof canvas.captureStream === "function"
            ? canvas.captureStream(10)
            : null;
        const videoTrack: any =
          canvasStream?.getVideoTracks()[0] ?? createMockTrack();
        const redrawTimer = setInterval(() => {
          if (videoTrack.readyState === "ended") {
            clearInterval(redrawTimer);
            return;
          }
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.fillStyle = "rgba(255,255,255,0.01)";
            ctx.fillRect(0, 0, 1, 1);
          }
        }, 200);
        return videoTrack;
      };

      (window.navigator.mediaDevices as any).getUserMedia = async (
        constraints?: MediaStreamConstraints,
      ) => {
        if (constraints?.video) {
          (window as any).__cameraMediaCalls++;
          const videoConstraints =
            typeof constraints.video === "object"
              ? constraints.video
              : undefined;
          (window as any).__cameraDeviceRequests.push(
            videoConstraints?.deviceId ?? null,
          );
          const videoTrack = createCanvasVideoTrack(
            "Camera 1: Presenter",
            "#0f766e",
            "__drawMockCamera",
          );
          (window as any).__lastCameraTrack = videoTrack;
          return {
            getTracks: () => [videoTrack],
            getAudioTracks: () => [],
            getVideoTracks: () => [videoTrack],
          };
        }
        (window as any).__userMediaCalls++;
        const track = createMockTrack();
        (window as any).__lastMicTrack = track;
        return {
          getTracks: () => [track],
          getAudioTracks: () => [track],
          getVideoTracks: () => [],
        };
      };
      if (noDisplayMedia) {
        Object.defineProperty(window.navigator.mediaDevices, "getDisplayMedia", {
          value: undefined,
          configurable: true,
          writable: true,
        });
      } else {
        (window.navigator.mediaDevices as any).getDisplayMedia = async () => {
          (window as any).__displayMediaCalls++;
          const audioTrack = createMockTrack();
          const videoTrack = createCanvasVideoTrack(
            "Screen 1: Overview",
            "#4c1d95",
            "__drawMockScreen",
          );
          (window as any).__lastSpeakerTrack = audioTrack;
          (window as any).__lastVideoTrack = videoTrack;
          return noDisplayAudio
            ? {
                getTracks: () => [videoTrack],
                getAudioTracks: () => [],
                getVideoTracks: () => [videoTrack],
              }
            : {
                getTracks: () => [audioTrack, videoTrack],
                getAudioTracks: () => [audioTrack],
                getVideoTracks: () => [videoTrack],
              };
        };
      }

      // Mock AudioContext & AudioWorklet
      class MockAudioContext {
        state = "running";
        sampleRate = ctxSampleRate;
        destination = {};
        audioWorklet = {
          addModule: async () => Promise.resolve(),
        };

        constructor() {
          (window as any).__lastAudioContext = this;
        }
        createMediaStreamSource() {
          return {
            connect: () => {},
            disconnect: () => {},
          };
        }
        resume() {
          this.state = "running";
          (window as any).__audioContextResumed = true;
          return Promise.resolve();
        }
        close() {
          this.state = "closed";
          return Promise.resolve();
        }
        createBuffer(channels: number, length: number, rate: number) {
          return {
            copyToChannel: () => {},
            duration: length / rate,
            length,
            sampleRate: rate,
            numberOfChannels: channels,
          };
        }
        createBufferSource() {
          const source: any = {
            buffer: null,
            onended: null,
            connect: () => {},
            start: () => {
              (window as any).__playedAudioBuffers.push({
                length: source.buffer?.length ?? 0,
                sampleRate: source.buffer?.sampleRate ?? 16000,
                duration: source.buffer?.duration ?? 0,
              });
              setTimeout(() => {
                if (source.onended) source.onended();
              }, 5);
            },
          };
          return source;
        }
      }

      class MockAudioWorkletNode {
        port: any = {
          _onmessage: null,
          postMessage: () => {},
          set onmessage(val: any) {
            this._onmessage = val;
            if (val && sampleCount > 0) {
              setTimeout(() => {
                if (this._onmessage) {
                  const samples = new Float32Array(sampleCount);
                  samples.fill(0.25);
                  this._onmessage({ data: samples });
                }
              }, 10);
            }
          },
          get onmessage() {
            return this._onmessage;
          },
        };
        constructor() {
          (window as any).__lastWorkletNode = this;
        }
        connect() {}
        disconnect() {}
      }

      (window as any).AudioContext = MockAudioContext;
      (window as any).webkitAudioContext = MockAudioContext;
      (window as any).AudioWorkletNode = MockAudioWorkletNode;
    },
    {
      seedCfg: seedConfig,
      autoEmit: autoEmitTokens,
      tokens: initialTokens,
      reconnTokens: reconnectTokens ?? null,
      ctxSampleRate: sampleRate,
      sampleCount: audioSamplesPerRecording,
      noDisplayMedia: disableDisplayMedia,
      noDisplayAudio: displayMediaNoAudio,
      mockCameras: cameras,
    },
  );
}

export interface SeedDBPayload {
  sessions?: Array<{
    id: string;
    createdAt: string | Date;
    title: string | null;
  }>;
  transcripts?: Array<{
    id: string;
    sessionId: string;
    speakerId: string;
    text: string;
    isFinal: boolean;
    startTimestamp: number;
    endTimestamp: number;
    duration: number;
    translationStatus?: "original" | "translation";
    translation?: string;
    language: string;
    offsetTimestamp?: number;
  }>;
  chatPairs?: Array<{
    id: string;
    sessionId: string;
    question: string;
    answer: string;
    timestamp: string | Date;
  }>;
  audioChunks?: Array<{
    sessionId: string;
    startTimestamp: number;
    sampleLength: number;
  }>;
  videoChunks?: Array<{
    sessionId: string;
    segmentId: string;
    startTimestamp: number;
    endTimestamp: number;
    mimeType?: string;
    bytes?: number[];
  }>;
  videoFrames?: Array<{
    id: string;
    sessionId: string;
    timestamp: number;
    dataUrl: string;
    width: number;
    height: number;
    isManual?: boolean;
  }>;
}

export async function seedDatabase(page: Page, payload: SeedDBPayload) {
  await page.evaluate(async (data) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("TranscribeeDB", 2);
      req.onupgradeneeded = () => {
        const res = req.result;
        if (!res.objectStoreNames.contains("sessions")) {
          res.createObjectStore("sessions", { keyPath: "id" });
        }
        if (!res.objectStoreNames.contains("transcripts")) {
          const ts = res.createObjectStore("transcripts", { keyPath: "id" });
          ts.createIndex("sessionId", "sessionId", { unique: false });
          ts.createIndex(
            "sessionId_startTimestamp",
            ["sessionId", "startTimestamp"],
            { unique: false },
          );
        }
        if (!res.objectStoreNames.contains("chatPairs")) {
          const cs = res.createObjectStore("chatPairs", { keyPath: "id" });
          cs.createIndex("sessionId", "sessionId", { unique: false });
        }
        if (!res.objectStoreNames.contains("audioChunks")) {
          const as = res.createObjectStore("audioChunks", {
            keyPath: "id",
            autoIncrement: true,
          });
          as.createIndex("sessionId", "sessionId", { unique: false });
          as.createIndex(
            "sessionId_startTimestamp",
            ["sessionId", "startTimestamp"],
            { unique: false },
          );
        }
        if (!res.objectStoreNames.contains("videoChunks")) {
          const vs = res.createObjectStore("videoChunks", {
            keyPath: "id",
            autoIncrement: true,
          });
          vs.createIndex("sessionId", "sessionId", { unique: false });
          vs.createIndex("sessionId_segmentId", ["sessionId", "segmentId"], {
            unique: false,
          });
        }
        if (!res.objectStoreNames.contains("videoFrames")) {
          const fs = res.createObjectStore("videoFrames", { keyPath: "id" });
          fs.createIndex("sessionId", "sessionId", { unique: false });
          fs.createIndex("sessionId_timestamp", ["sessionId", "timestamp"], {
            unique: false,
          });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(
        [
          "sessions",
          "transcripts",
          "chatPairs",
          "audioChunks",
          "videoChunks",
          "videoFrames",
        ],
        "readwrite",
      );
      for (const s of data.sessions ?? []) {
        tx.objectStore("sessions").put({
          ...s,
          createdAt: new Date(s.createdAt),
        });
      }
      for (const t of data.transcripts ?? []) {
        tx.objectStore("transcripts").put(t);
      }
      for (const c of data.chatPairs ?? []) {
        tx.objectStore("chatPairs").put({
          ...c,
          timestamp: new Date(c.timestamp),
        });
      }
      for (const a of data.audioChunks ?? []) {
        const samples = new Int16Array(a.sampleLength);
        samples.fill(4096);
        tx.objectStore("audioChunks").put({
          sessionId: a.sessionId,
          startTimestamp: a.startTimestamp,
          data: samples,
        });
      }
      for (const v of data.videoChunks ?? []) {
        const mime = v.mimeType ?? "video/webm";
        const content = v.bytes
          ? new Uint8Array(v.bytes)
          : new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]);
        tx.objectStore("videoChunks").put({
          sessionId: v.sessionId,
          segmentId: v.segmentId,
          startTimestamp: v.startTimestamp,
          endTimestamp: v.endTimestamp,
          mimeType: mime,
          data: new Blob([content], { type: mime }),
        });
      }
      for (const f of data.videoFrames ?? []) {
        tx.objectStore("videoFrames").put(f);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }, payload);
}
