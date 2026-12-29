import { db, Transcript, VideoChunk, VideoFrame } from "./db";
import { SCREEN_VIDEO_CONSTRAINTS } from "./audioCapture";
import { triggerBlobDownload } from "../utils/exportUtils";
import {
  buildSegmentSubtitleCues,
  buildStitchedSubtitleCues,
  embedSubtitlesInWebm,
  extractFirstVideoKeyframe,
  hasTimelineGaps,
  inspectWebmVideoTrack,
  stitchWebmSegments,
  type WebmSegmentInput,
  type WebmVideoTrackInfo,
} from "../utils/webmSubtitles";

export const TOKENS_PER_VIDEO_FRAME = 258;

export const VIDEO_CONTEXT_RATIOS = [
  { value: 0, label: "Off (0%)" },
  { value: 0.1, label: "10%" },
  { value: 0.25, label: "25%" },
  { value: 0.5, label: "50%" },
  { value: 0.75, label: "75%" },
  { value: 1, label: "All (100%)" },
] as const;

export const DEFAULT_VIDEO_CONTEXT_RATIO = 0.25;

export function getMaxContextFrames(
  totalFrames: number,
  ratio: number,
): number {
  if (totalFrames <= 0 || ratio <= 0) return 0;
  if (ratio >= 1) return totalFrames;
  return Math.max(1, Math.min(totalFrames, Math.ceil(totalFrames * ratio)));
}

export type VideoCaptureSource = "screen" | "camera";

export interface VideoTimeRange {
  startTimestamp: number;
  endTimestamp: number;
}

const MIME_CANDIDATES = [
  "video/webm;codecs=vp9,opus",
  "video/webm;codecs=vp8,opus",
  "video/webm;codecs=vp9",
  "video/webm;codecs=vp8",
  "video/webm",
];

const DIFF_WIDTH = 16;
const DIFF_HEIGHT = 9;
const DIFF_THRESHOLD = 12;
const MIN_AUTO_FRAME_INTERVAL_MS = 4_000;
const MAX_AUTO_FRAME_INTERVAL_MS = 30_000;
const SAMPLE_CHECK_INTERVAL_MS = 3_000;
const MAX_FRAME_WIDTH = 1920;
const JPEG_QUALITY = 0.88;
const TIMESLICE_MS = 5_000;
const STOP_TIMEOUT_MS = 2_000;

const CAMERA_VIDEO_CONSTRAINTS: MediaTrackConstraints = {
  frameRate: { ideal: 15, max: 30 },
  width: { ideal: 1920 },
  height: { ideal: 1080 },
};

// Scale MediaRecorder bitrate to track resolution so dense text stays sharp without bloating smaller streams.
export function getTargetVideoBitrate(
  width?: number,
  height?: number,
): number {
  if (!width || !height) return 4_000_000;
  const pixels = width * height;
  if (pixels <= 1280 * 720) return 2_500_000;
  if (pixels <= 1920 * 1080) return 4_000_000;
  if (pixels <= 2560 * 1440) return 6_000_000;
  return 8_000_000;
}

export interface CompiledVideoSegment {
  segmentId: string;
  startTimestamp: number;
  endTimestamp: number;
  mimeType: string;
  blob: Blob;
}

export function getVideoTimeRanges(chunks: VideoChunk[]): VideoTimeRange[] {
  if (chunks.length === 0) return [];
  const ranges = new Map<string, VideoTimeRange>();
  for (const chunk of chunks) {
    const existing = ranges.get(chunk.segmentId);
    if (!existing) {
      ranges.set(chunk.segmentId, {
        startTimestamp: chunk.startTimestamp,
        endTimestamp: chunk.endTimestamp,
      });
    } else {
      if (chunk.startTimestamp < existing.startTimestamp) {
        existing.startTimestamp = chunk.startTimestamp;
      }
      if (chunk.endTimestamp > existing.endTimestamp) {
        existing.endTimestamp = chunk.endTimestamp;
      }
    }
  }
  return Array.from(ranges.values()).sort(
    (a, b) => a.startTimestamp - b.startTimestamp,
  );
}

export function compileVideoSegments(
  chunks: VideoChunk[],
): CompiledVideoSegment[] {
  if (chunks.length === 0) return [];
  const groups = new Map<string, VideoChunk[]>();
  for (const chunk of chunks) {
    const existing = groups.get(chunk.segmentId);
    if (existing) existing.push(chunk);
    else groups.set(chunk.segmentId, [chunk]);
  }

  const segments: CompiledVideoSegment[] = [];
  for (const [segmentId, group] of groups.entries()) {
    const startTimestamp = group[0].startTimestamp;
    let endTimestamp = group[0].endTimestamp;
    for (let i = 1; i < group.length; i++) {
      if (group[i].endTimestamp > endTimestamp) {
        endTimestamp = group[i].endTimestamp;
      }
    }
    const mimeType = group[0].mimeType || "video/webm";
    const blob = new Blob(
      group.map((c) => c.data),
      { type: mimeType },
    );
    segments.push({
      segmentId,
      startTimestamp,
      endTimestamp,
      mimeType,
      blob,
    });
  }

  return segments.sort((a, b) => a.startTimestamp - b.startTimestamp);
}

// Mean absolute RGB luma difference across a tiny RGBA buffer (0..255).
export function computeFrameDiff(
  a: Uint8ClampedArray,
  b: Uint8ClampedArray,
): number {
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return 255;
  const pixels = a.length / 4;
  if (pixels === 0) return 255;
  let sum = 0;
  for (let i = 0; i < a.length; i += 4) {
    const lumaA = 0.299 * a[i] + 0.587 * a[i + 1] + 0.114 * a[i + 2];
    const lumaB = 0.299 * b[i] + 0.587 * b[i + 1] + 0.114 * b[i + 2];
    sum += Math.abs(lumaA - lumaB);
  }
  return sum / pixels;
}

// Keep manual snapshots first, then evenly sample auto frames up to maxFrames.
export function selectContextFrames(
  frames: VideoFrame[],
  maxFrames: number,
): VideoFrame[] {
  if (maxFrames <= 0 || frames.length === 0) return [];
  const sorted = [...frames].sort((a, b) => a.timestamp - b.timestamp);
  if (sorted.length <= maxFrames) return sorted;

  const picked = new Map<string, VideoFrame>();
  const manual = sorted.filter((f) => f.isManual);
  const auto = sorted.filter((f) => !f.isManual);

  if (manual.length >= maxFrames) {
    for (let i = 0; i < maxFrames; i++) {
      const idx = Math.round(
        (i * (manual.length - 1)) / Math.max(1, maxFrames - 1),
      );
      picked.set(manual[idx].id, manual[idx]);
    }
  } else {
    for (const f of manual) picked.set(f.id, f);
    const remaining = maxFrames - picked.size;
    if (remaining > 0 && auto.length > 0) {
      if (auto.length <= remaining) {
        for (const f of auto) picked.set(f.id, f);
      } else {
        for (let i = 0; i < remaining; i++) {
          const idx = Math.round(
            (i * (auto.length - 1)) / Math.max(1, remaining - 1),
          );
          picked.set(auto[idx].id, auto[idx]);
        }
      }
    }
  }

  return Array.from(picked.values()).sort((a, b) => a.timestamp - b.timestamp);
}

export interface FindNearestFrameOptions {
  endTimestampMs?: number;
  maxLookaheadMs?: number;
  videoRanges?: VideoTimeRange[];
}

// Latest frame at or before timestampMs + maxLookaheadMs (or earliest frame if within lookahead).
// When videoRanges is provided, returns undefined if [timestampMs, endTimestampMs] does not overlap any range.
export function findNearestFrame(
  frames: VideoFrame[],
  timestampMs: number,
  options?: FindNearestFrameOptions,
): VideoFrame | undefined {
  if (frames.length === 0) return undefined;

  const opts: FindNearestFrameOptions = options ?? {};
  const maxLookaheadMs = opts.maxLookaheadMs ?? 1500;
  const endMs = opts.endTimestampMs ?? timestampMs;

  if (opts.videoRanges !== undefined) {
    if (opts.videoRanges.length === 0) return undefined;
    const range = opts.videoRanges.find(
      (r) => endMs >= r.startTimestamp && timestampMs <= r.endTimestamp,
    );
    if (!range) return undefined;

    const inRange = frames
      .filter(
        (f) =>
          f.timestamp >= range.startTimestamp - maxLookaheadMs &&
          f.timestamp <= range.endTimestamp + maxLookaheadMs,
      )
      .sort((a, b) => a.timestamp - b.timestamp);
    if (inRange.length === 0) return undefined;

    let candidate: VideoFrame | undefined;
    for (const frame of inRange) {
      if (frame.timestamp <= endMs + maxLookaheadMs) {
        candidate = frame;
      } else {
        break;
      }
    }
    if (!candidate && inRange[0].timestamp - endMs <= maxLookaheadMs) {
      return inRange[0];
    }
    return candidate;
  }

  const sorted = [...frames].sort((a, b) => a.timestamp - b.timestamp);
  let candidate: VideoFrame | undefined;
  for (const frame of sorted) {
    if (frame.timestamp <= timestampMs + maxLookaheadMs) {
      candidate = frame;
    } else {
      break;
    }
  }
  if (!candidate && sorted[0].timestamp - timestampMs <= maxLookaheadMs) {
    return sorted[0];
  }
  return candidate;
}

export interface ExportVideoOptions {
  withSubtitles?: boolean;
  transcripts?: Transcript[];
  stitchParts?: boolean;
}

function drawGapCanvas(width: number, height: number): HTMLCanvasElement {
  const evenW = Math.max(2, width - (width % 2));
  const evenH = Math.max(2, height - (height % 2));
  const canvas = document.createElement("canvas");
  canvas.width = evenW;
  canvas.height = evenH;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.fillStyle = "#0a0a0a";
    ctx.fillRect(0, 0, evenW, evenH);
    const fontSize = Math.max(14, Math.round(evenH * 0.05));
    ctx.fillStyle = "#737373";
    ctx.font = `500 ${fontSize}px system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("No video", evenW / 2, evenH / 2);
  }
  return canvas;
}

async function encodeGapKeyframeWebCodecs(
  canvas: HTMLCanvasElement,
  trackInfo: WebmVideoTrackInfo,
): Promise<Uint8Array | undefined> {
  const WebCodecsVideoEncoder = globalThis.VideoEncoder;
  const WebCodecsVideoFrame = globalThis.VideoFrame;
  if (
    typeof WebCodecsVideoEncoder === "undefined" ||
    typeof WebCodecsVideoFrame === "undefined"
  ) {
    return undefined;
  }
  const candidates =
    trackInfo.codecId === "V_VP9"
      ? ["vp09.00.31.08", "vp09.00.40.08", "vp09.00.50.08", "vp09.00.10.08"]
      : trackInfo.codecId === "V_VP8"
        ? ["vp8"]
        : [];
  if (candidates.length === 0) return undefined;

  let chosenConfig: VideoEncoderConfig | null = null;
  for (const codec of candidates) {
    const config: VideoEncoderConfig = {
      codec,
      width: canvas.width,
      height: canvas.height,
      bitrate: 150_000,
      framerate: 1,
    };
    try {
      const support = await WebCodecsVideoEncoder.isConfigSupported(config);
      if (support.supported) {
        chosenConfig = support.config ?? config;
        break;
      }
    } catch {
      // try next candidate
    }
  }
  if (!chosenConfig) return undefined;

  return new Promise<Uint8Array | undefined>((resolve) => {
    let settled = false;
    const finish = (bytes?: Uint8Array) => {
      if (settled) return;
      settled = true;
      resolve(bytes);
    };

    let encoder: VideoEncoder | null = null;
    try {
      encoder = new WebCodecsVideoEncoder({
        output: (chunk) => {
          const out = new Uint8Array(chunk.byteLength);
          chunk.copyTo(out);
          finish(out.byteLength > 0 ? out : undefined);
        },
        error: () => finish(undefined),
      });
      encoder.configure(chosenConfig);
      const frame = new WebCodecsVideoFrame(canvas, { timestamp: 0 });
      encoder.encode(frame, { keyFrame: true });
      frame.close();
      encoder
        .flush()
        .then(() => finish(undefined))
        .catch(() => finish(undefined))
        .finally(() => {
          try {
            encoder?.close();
          } catch {
            // ignore
          }
        });
    } catch {
      try {
        encoder?.close();
      } catch {
        // ignore
      }
      finish(undefined);
    }
  });
}

async function encodeGapKeyframeMediaRecorder(
  canvas: HTMLCanvasElement,
  trackInfo: WebmVideoTrackInfo,
): Promise<Uint8Array | undefined> {
  if (
    typeof MediaRecorder === "undefined" ||
    typeof canvas.captureStream !== "function"
  ) {
    return undefined;
  }
  const mime =
    trackInfo.codecId === "V_VP9"
      ? "video/webm;codecs=vp9"
      : trackInfo.codecId === "V_VP8"
        ? "video/webm;codecs=vp8"
        : "";
  if (!mime || !MediaRecorder.isTypeSupported?.(mime)) return undefined;

  const stream = canvas.captureStream(5);
  try {
    const chunks: Blob[] = [];
    const recorder = new MediaRecorder(stream, {
      mimeType: mime,
      videoBitsPerSecond: 150_000,
    });
    const done = new Promise<Uint8Array | undefined>((resolve) => {
      const timer = setTimeout(() => {
        try {
          if (recorder.state !== "inactive") recorder.stop();
        } catch {
          resolve(undefined);
        }
      }, 250);
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };
      recorder.onerror = () => {
        clearTimeout(timer);
        resolve(undefined);
      };
      recorder.onstop = async () => {
        clearTimeout(timer);
        try {
          if (chunks.length === 0) return resolve(undefined);
          const blob = new Blob(chunks, { type: mime });
          const bytes = new Uint8Array(await blob.arrayBuffer());
          resolve(extractFirstVideoKeyframe(bytes) ?? undefined);
        } catch {
          resolve(undefined);
        }
      };
      recorder.start();
    });
    return await done;
  } finally {
    stream.getTracks().forEach((t) => t.stop());
  }
}

async function createGapVideoKeyframe(
  sampleWebmBytes: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array | undefined> {
  if (typeof document === "undefined") return undefined;
  const trackInfo = inspectWebmVideoTrack(sampleWebmBytes);
  if (!trackInfo) return undefined;

  const canvas = drawGapCanvas(trackInfo.width, trackInfo.height);
  const encoded = await encodeGapKeyframeWebCodecs(canvas, trackInfo);
  if (encoded) return encoded;
  return encodeGapKeyframeMediaRecorder(canvas, trackInfo);
}

function selectPreferredMimeType(): string {
  return typeof MediaRecorder !== "undefined" &&
    typeof MediaRecorder.isTypeSupported === "function"
    ? (MIME_CANDIDATES.find((m) => MediaRecorder.isTypeSupported(m)) ?? "")
    : "";
}

export interface StartVideoCaptureOptions {
  sessionId: string;
  source?: VideoCaptureSource;
  offsetTimestamp: number;
  getTimestampMs: () => number;
  existingStream?: MediaStream | null;
  audioTrack?: MediaStreamTrack | null;
  onFrameCaptured?: (frame: VideoFrame) => void;
  onVideoEnded?: () => void;
}

export class VideoCaptureManager {
  private sourceStream: MediaStream | null = null;
  private videoTrack: MediaStreamTrack | null = null;
  private liveStream: MediaStream | null = null;
  private ownsStream = false;
  private mediaRecorder: MediaRecorder | null = null;
  private offscreenVideo: HTMLVideoElement | null = null;
  private diffCanvas: HTMLCanvasElement | null = null;
  private captureCanvas: HTMLCanvasElement | null = null;
  private lastDiffData: Uint8ClampedArray | null = null;
  private lastFrameCapturedAt = 0;
  private sampleTimer: ReturnType<typeof setInterval> | null = null;
  private initialFrameTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingSaves = new Set<Promise<void>>();
  private isCapturing = false;
  private stopPromise: Promise<void> | null = null;
  private sessionId: string | null = null;
  private segmentId: string | null = null;
  private segmentStartTimestamp = 0;
  private mimeType = "video/webm";
  private getTimestampMs: (() => number) | null = null;
  private onFrameCaptured: ((frame: VideoFrame) => void) | null = null;
  private onVideoEnded: (() => void) | null = null;
  private handleTrackEndedBound: (() => void) | null = null;

  get isRunning(): boolean {
    return this.isCapturing;
  }

  getLiveStream(): MediaStream | null {
    return this.liveStream;
  }

  async start(options: StartVideoCaptureOptions): Promise<MediaStream> {
    if (typeof window === "undefined") {
      throw new Error("Video capture requires a browser environment.");
    }

    await this.stop();

    const {
      sessionId,
      source = "screen",
      offsetTimestamp,
      getTimestampMs,
      existingStream,
      audioTrack,
      onFrameCaptured,
      onVideoEnded,
    } = options;

    let stream: MediaStream | null = null;
    let ownsStream = false;

    if (source === "camera") {
      stream = await navigator.mediaDevices.getUserMedia({
        video: CAMERA_VIDEO_CONSTRAINTS,
        audio: false,
      });
      ownsStream = true;
    } else {
      const existingVideoTrack = existingStream?.getVideoTracks()[0];
      if (
        existingStream &&
        existingVideoTrack &&
        existingVideoTrack.readyState === "live"
      ) {
        stream = existingStream;
        ownsStream = false;
      } else {
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: SCREEN_VIDEO_CONSTRAINTS,
          audio: false,
        });
        ownsStream = true;
      }
    }

    const videoTrack = stream.getVideoTracks()[0];
    if (!videoTrack) {
      if (ownsStream) {
        stream.getTracks().forEach((t) => t.stop());
      }
      throw new Error(
        source === "camera"
          ? "No video track found from camera."
          : "No video track found in selected screen share.",
      );
    }

    // Prioritize spatial sharpness/text readability over motion smoothness on screen shares
    if (source === "screen" && "contentHint" in videoTrack) {
      try {
        videoTrack.contentHint = "detail";
      } catch {
        // Ignore read-only or unsupported contentHint implementations
      }
    }

    this.sourceStream = stream;
    this.videoTrack = videoTrack;
    this.liveStream = new MediaStream([videoTrack]);
    this.ownsStream = ownsStream;
    this.sessionId = sessionId;
    this.segmentId = crypto.randomUUID();
    this.segmentStartTimestamp = Math.max(offsetTimestamp, getTimestampMs());
    this.getTimestampMs = getTimestampMs;
    this.onFrameCaptured = onFrameCaptured ?? null;
    this.onVideoEnded = onVideoEnded ?? null;
    this.lastDiffData = null;
    this.lastFrameCapturedAt = 0;
    this.isCapturing = true;

    // Use addEventListener so we never clobber AudioCaptureManager's onended handler on borrowed streams
    const handleEnded = () => {
      if (!this.isCapturing) return;
      const callback = this.onVideoEnded;
      void this.stop().finally(() => {
        callback?.();
      });
    };
    this.handleTrackEndedBound = handleEnded;
    videoTrack.addEventListener("ended", handleEnded);

    // Prepare MediaRecorder
    const recordStream = new MediaStream([videoTrack]);
    if (
      audioTrack &&
      typeof MediaStreamTrack !== "undefined" &&
      audioTrack instanceof MediaStreamTrack &&
      audioTrack.readyState === "live"
    ) {
      recordStream.addTrack(audioTrack);
    }

    const selectedMime = selectPreferredMimeType();
    this.mimeType = selectedMime || "video/webm";

    try {
      const trackSettings =
        typeof videoTrack.getSettings === "function"
          ? videoTrack.getSettings()
          : undefined;
      const recorderOptions: MediaRecorderOptions = {
        videoBitsPerSecond: getTargetVideoBitrate(
          trackSettings?.width,
          trackSettings?.height,
        ),
        ...(selectedMime ? { mimeType: selectedMime } : {}),
      };
      const recorder = new MediaRecorder(recordStream, recorderOptions);
      this.mediaRecorder = recorder;

      const activeSessionId = sessionId;
      const activeSegmentId = this.segmentId;
      const activeStartTs = this.segmentStartTimestamp;
      const activeMime = this.mimeType;

      recorder.ondataavailable = (event: BlobEvent) => {
        if (!event.data || event.data.size === 0) return;
        const endTs = Math.max(
          activeStartTs,
          this.getTimestampMs ? this.getTimestampMs() : activeStartTs,
        );
        const savePromise = db
          .saveVideoChunk({
            sessionId: activeSessionId,
            segmentId: activeSegmentId,
            startTimestamp: activeStartTs,
            endTimestamp: endTs,
            mimeType: event.data.type || activeMime,
            data: event.data,
          })
          .catch((err: unknown) => {
            console.error("Failed to save video chunk to DB:", err);
          });
        this.pendingSaves.add(savePromise);
        savePromise.finally(() => {
          this.pendingSaves.delete(savePromise);
        });
      };

      recorder.start(TIMESLICE_MS);
    } catch (err) {
      await this.stop();
      throw err;
    }

    // Prepare offscreen video element for periodic & manual keyframe snapshots
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.srcObject = new MediaStream([videoTrack]);
    this.offscreenVideo = video;

    const tryInitialCapture = () => {
      if (!this.isCapturing || this.lastFrameCapturedAt > 0) return;
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        void this.captureFrameInternal(false);
      }
    };
    video.addEventListener("loadeddata", tryInitialCapture, { once: true });
    video.play().catch(() => {});

    this.initialFrameTimer = setTimeout(() => {
      tryInitialCapture();
    }, 350);

    this.sampleTimer = setInterval(() => {
      if (!this.isCapturing) return;
      void this.maybeCaptureAutoFrame();
    }, SAMPLE_CHECK_INTERVAL_MS);

    return this.liveStream;
  }

  private getDiffCanvas(): HTMLCanvasElement {
    if (!this.diffCanvas) {
      const c = document.createElement("canvas");
      c.width = DIFF_WIDTH;
      c.height = DIFF_HEIGHT;
      this.diffCanvas = c;
    }
    return this.diffCanvas;
  }

  private getCaptureCanvas(): HTMLCanvasElement {
    if (!this.captureCanvas) {
      this.captureCanvas = document.createElement("canvas");
    }
    return this.captureCanvas;
  }

  private async maybeCaptureAutoFrame(): Promise<void> {
    const video = this.offscreenVideo;
    if (!video || video.videoWidth === 0 || video.videoHeight === 0) return;

    const now = Date.now();
    const elapsed = now - this.lastFrameCapturedAt;
    if (this.lastFrameCapturedAt > 0 && elapsed < MIN_AUTO_FRAME_INTERVAL_MS) {
      return;
    }

    const diffCanvas = this.getDiffCanvas();
    const ctx = diffCanvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return;

    ctx.drawImage(video, 0, 0, DIFF_WIDTH, DIFF_HEIGHT);
    const currentData = ctx.getImageData(0, 0, DIFF_WIDTH, DIFF_HEIGHT).data;

    const diff = this.lastDiffData
      ? computeFrameDiff(this.lastDiffData, currentData)
      : 255;

    const shouldCapture =
      this.lastFrameCapturedAt === 0 ||
      diff >= DIFF_THRESHOLD ||
      elapsed >= MAX_AUTO_FRAME_INTERVAL_MS;

    if (shouldCapture) {
      this.lastDiffData = new Uint8ClampedArray(currentData);
      await this.captureFrameInternal(false);
    }
  }

  private async captureFrameInternal(
    isManual: boolean,
  ): Promise<VideoFrame | null> {
    const video = this.offscreenVideo;
    if (!video || !this.sessionId) return null;
    if (video.videoWidth === 0 || video.videoHeight === 0) return null;

    const scale = Math.min(1, MAX_FRAME_WIDTH / video.videoWidth);
    const width = Math.max(1, Math.round(video.videoWidth * scale));
    const height = Math.max(1, Math.round(video.videoHeight * scale));

    const canvas = this.getCaptureCanvas();
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(video, 0, 0, width, height);
    const dataUrl = canvas.toDataURL("image/jpeg", JPEG_QUALITY);

    // Update diff baseline after any capture so manual snapshots also reset drift detection
    const diffCanvas = this.getDiffCanvas();
    const diffCtx = diffCanvas.getContext("2d", { willReadFrequently: true });
    if (diffCtx) {
      diffCtx.drawImage(video, 0, 0, DIFF_WIDTH, DIFF_HEIGHT);
      this.lastDiffData = new Uint8ClampedArray(
        diffCtx.getImageData(0, 0, DIFF_WIDTH, DIFF_HEIGHT).data,
      );
    }

    const timestamp = Math.max(
      this.segmentStartTimestamp,
      this.getTimestampMs ? this.getTimestampMs() : this.segmentStartTimestamp,
    );

    const frame: VideoFrame = {
      id: crypto.randomUUID(),
      sessionId: this.sessionId,
      timestamp,
      dataUrl,
      width,
      height,
      ...(isManual ? { isManual: true } : {}),
    };

    this.lastFrameCapturedAt = Date.now();

    const savePromise = db.saveVideoFrame(frame).catch((err: unknown) => {
      console.error("Failed to save video frame to DB:", err);
    });
    this.pendingSaves.add(savePromise);
    savePromise.finally(() => {
      this.pendingSaves.delete(savePromise);
    });

    this.onFrameCaptured?.(frame);
    return frame;
  }

  async captureSnapshotNow(
    isManual: boolean = true,
  ): Promise<VideoFrame | null> {
    if (!this.isCapturing) return null;
    return this.captureFrameInternal(isManual);
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    if (
      !this.isCapturing &&
      !this.mediaRecorder &&
      !this.sourceStream &&
      !this.offscreenVideo &&
      this.pendingSaves.size === 0
    ) {
      return;
    }

    this.stopPromise = this.performStop();
    try {
      await this.stopPromise;
    } finally {
      this.stopPromise = null;
    }
  }

  private async performStop(): Promise<void> {
    this.isCapturing = false;

    if (this.sampleTimer) {
      clearInterval(this.sampleTimer);
      this.sampleTimer = null;
    }
    if (this.initialFrameTimer) {
      clearTimeout(this.initialFrameTimer);
      this.initialFrameTimer = null;
    }

    if (this.videoTrack && this.handleTrackEndedBound) {
      this.videoTrack.removeEventListener("ended", this.handleTrackEndedBound);
    }
    this.handleTrackEndedBound = null;

    const recorder = this.mediaRecorder;
    this.mediaRecorder = null;
    if (recorder && recorder.state !== "inactive") {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, STOP_TIMEOUT_MS);
        const finish = () => {
          clearTimeout(timer);
          resolve();
        };
        recorder.addEventListener("stop", finish, { once: true });
        try {
          recorder.stop();
        } catch {
          finish();
        }
      });
    }

    if (this.pendingSaves.size > 0) {
      await Promise.all(this.pendingSaves).catch((err: unknown) => {
        console.error("Failed to await pending video saves:", err);
      });
      this.pendingSaves.clear();
    }

    if (this.offscreenVideo) {
      this.offscreenVideo.pause();
      this.offscreenVideo.srcObject = null;
      this.offscreenVideo = null;
    }

    if (this.ownsStream && this.sourceStream) {
      this.sourceStream.getTracks().forEach((track) => track.stop());
    }

    this.sourceStream = null;
    this.videoTrack = null;
    this.liveStream = null;
    this.ownsStream = false;
    this.sessionId = null;
    this.segmentId = null;
    this.segmentStartTimestamp = 0;
    this.lastDiffData = null;
    this.lastFrameCapturedAt = 0;
    this.getTimestampMs = null;
    this.onFrameCaptured = null;
    this.onVideoEnded = null;
  }

  static async getSessionVideoSegments(
    sessionId: string,
  ): Promise<CompiledVideoSegment[]> {
    const chunks = await db.getSessionVideoChunks(sessionId);
    return compileVideoSegments(chunks);
  }

  static async exportSessionVideos(
    sessionId: string,
    baseFilename: string,
    options?: ExportVideoOptions,
  ): Promise<boolean> {
    const segments = await this.getSessionVideoSegments(sessionId);
    if (segments.length === 0) return false;

    const withSubtitles = Boolean(options?.withSubtitles);
    const transcripts = options?.transcripts ?? [];
    const stitchParts = Boolean(options?.stitchParts);
    const suffix = withSubtitles ? "-subtitled" : "";
    const transcriptDurationMs = transcripts.reduce(
      (max, t) => Math.max(max, t.endTimestamp),
      0,
    );
    const shouldStitch =
      stitchParts &&
      (segments.length > 1 || hasTimelineGaps(segments, transcriptDurationMs));

    if (shouldStitch) {
      const inputs: WebmSegmentInput[] = await Promise.all(
        segments.map(async (seg) => ({
          bytes: new Uint8Array(await seg.blob.arrayBuffer()),
          startTimestamp: seg.startTimestamp,
          endTimestamp: seg.endTimestamp,
        })),
      );
      const needsGapFill = hasTimelineGaps(inputs, transcriptDurationMs);
      const gapVideoKeyframe = needsGapFill
        ? await createGapVideoKeyframe(inputs[0].bytes)
        : undefined;
      const stitched = stitchWebmSegments(inputs, {
        targetDurationMs: transcriptDurationMs || undefined,
        gapVideoKeyframe,
      });
      const mimeType = segments[0].mimeType || "video/webm";
      const outBytes = withSubtitles
        ? embedSubtitlesInWebm(
            stitched.bytes,
            buildStitchedSubtitleCues(transcripts, stitched.timelineMap),
          )
        : stitched.bytes;
      const outBlob = new Blob([outBytes], { type: mimeType });
      triggerBlobDownload(
        URL.createObjectURL(outBlob),
        `${baseFilename}${suffix}.webm`,
      );
      return true;
    }

    for (let idx = 0; idx < segments.length; idx++) {
      const seg = segments[idx];
      const filename =
        segments.length === 1
          ? `${baseFilename}${suffix}.webm`
          : `${baseFilename}-part-${idx + 1}${suffix}.webm`;

      if (withSubtitles) {
        const cues = buildSegmentSubtitleCues(
          transcripts,
          seg.startTimestamp,
          seg.endTimestamp,
        );
        const rawBytes = new Uint8Array(await seg.blob.arrayBuffer());
        const muxed = embedSubtitlesInWebm(rawBytes, cues);
        const outBlob = new Blob([muxed], {
          type: seg.mimeType || "video/webm",
        });
        triggerBlobDownload(URL.createObjectURL(outBlob), filename);
      } else {
        triggerBlobDownload(URL.createObjectURL(seg.blob), filename);
      }

      if (segments.length > 1 && idx < segments.length - 1) {
        await new Promise((r) => setTimeout(r, 120));
      }
    }
    return true;
  }
}

export const videoCaptureManager = new VideoCaptureManager();
