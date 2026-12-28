import { db, Transcript, VideoChunk, VideoFrame } from "./db";
import { triggerBlobDownload } from "../utils/exportUtils";

export const TOKENS_PER_VIDEO_FRAME = 258;
export const MAX_CHAT_VIDEO_FRAMES = 16;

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
const MAX_FRAME_WIDTH = 960;
const JPEG_QUALITY = 0.72;
const TIMESLICE_MS = 5_000;
const STOP_TIMEOUT_MS = 2_000;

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
  maxFrames: number = MAX_CHAT_VIDEO_FRAMES,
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
  options?: number | FindNearestFrameOptions,
): VideoFrame | undefined {
  if (frames.length === 0) return undefined;

  const opts: FindNearestFrameOptions =
    typeof options === "number"
      ? { maxLookaheadMs: options }
      : (options ?? {});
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
  onProgress?: (percent: number) => void;
  signal?: AbortSignal;
}

function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = words[0];
  for (let i = 1; i < words.length; i++) {
    const candidate = `${current} ${words[i]}`;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      lines.push(current);
      current = words[i];
    }
  }
  lines.push(current);
  return lines;
}

function drawSubtitleOverlay(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  transcript: Transcript,
) {
  const fontSize = Math.max(12, Math.round(height * 0.036));
  const lineHeight = Math.round(fontSize * 1.35);
  const paddingX = Math.round(fontSize * 0.9);
  const paddingY = Math.round(fontSize * 0.45);
  const maxTextWidth = Math.max(80, width * 0.84 - paddingX * 2);

  ctx.save();
  ctx.font = `600 ${fontSize}px system-ui, -apple-system, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";

  const mainText = `Speaker ${transcript.speakerId}: ${transcript.text}`;
  const lines = wrapTextLines(ctx, mainText, maxTextWidth);
  if (transcript.translation) {
    lines.push(
      ...wrapTextLines(ctx, `(${transcript.translation})`, maxTextWidth),
    );
  }
  if (lines.length === 0) {
    ctx.restore();
    return;
  }

  let widest = 0;
  for (const line of lines) {
    widest = Math.max(widest, ctx.measureText(line).width);
  }

  const boxWidth = Math.min(width * 0.92, widest + paddingX * 2);
  const boxHeight = lines.length * lineHeight + paddingY * 2;
  const boxX = (width - boxWidth) / 2;
  const boxY = height - boxHeight - Math.max(12, Math.round(height * 0.04));
  const radius = Math.min(10, boxHeight / 3);

  ctx.fillStyle = "rgba(0, 0, 0, 0.78)";
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") {
    ctx.roundRect(boxX, boxY, boxWidth, boxHeight, radius);
  } else {
    ctx.rect(boxX, boxY, boxWidth, boxHeight);
  }
  ctx.fill();

  ctx.fillStyle = "#ffffff";
  lines.forEach((line, idx) => {
    ctx.fillText(line, width / 2, boxY + paddingY + idx * lineHeight);
  });
  ctx.restore();
}

function selectPreferredMimeType(): string {
  return typeof MediaRecorder !== "undefined" &&
    typeof MediaRecorder.isTypeSupported === "function"
    ? (MIME_CANDIDATES.find((m) => MediaRecorder.isTypeSupported(m)) ?? "")
    : "";
}

// shortcut: real-time canvas burn-in; upgrade to WebCodecs/WASM muxing if faster-than-realtime subtitle export is needed
async function renderSubtitledVideoBlob(
  segment: CompiledVideoSegment,
  transcripts: Transcript[],
  onSegmentProgress?: (ratio: number) => void,
  signal?: AbortSignal,
): Promise<Blob> {
  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  const sourceUrl = URL.createObjectURL(segment.blob);
  const video = document.createElement("video");
  video.src = sourceUrl;
  video.playsInline = true;
  video.preload = "auto";
  video.crossOrigin = "anonymous";

  let audioCtx: AudioContext | null = null;
  let recorder: MediaRecorder | null = null;
  let rafId: number | null = null;
  let drawTimer: ReturnType<typeof setInterval> | null = null;
  let cleaned = false;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (drawTimer !== null) {
      clearInterval(drawTimer);
      drawTimer = null;
    }
    video.pause();
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(sourceUrl);
    if (audioCtx && audioCtx.state !== "closed") {
      audioCtx.close().catch(() => {});
    }
    audioCtx = null;
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const onLoaded = () => {
        video.removeEventListener("error", onError);
        resolve();
      };
      const onError = () => {
        video.removeEventListener("loadeddata", onLoaded);
        reject(new Error("Failed to decode video for subtitle export."));
      };
      if (video.readyState >= 2) {
        resolve();
        return;
      }
      video.addEventListener("loadeddata", onLoaded, { once: true });
      video.addEventListener("error", onError, { once: true });
      video.load();
    });

    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const width = video.videoWidth || 1280;
    const height = video.videoHeight || 720;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Could not initialize canvas for subtitle rendering.");
    }

    const estimatedDurationSec = Number.isFinite(video.duration) && video.duration > 0
      ? video.duration
      : Math.max(0.1, (segment.endTimestamp - segment.startTimestamp) / 1000);

    const stream = canvas.captureStream(30);

    // Silently attach audio track if browser supports MediaElementAudioSourceNode
    try {
      const AudioContextClass =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;
      if (
        AudioContextClass &&
        typeof AudioContextClass.prototype.createMediaElementSource === "function"
      ) {
        audioCtx = new AudioContextClass();
        const source = audioCtx.createMediaElementSource(video);
        const dest = audioCtx.createMediaStreamDestination();
        source.connect(dest);
        for (const track of dest.stream.getAudioTracks()) {
          if (track.readyState === "live") {
            stream.addTrack(track);
          }
        }
      }
    } catch {
      // Proceed video-only if audio graph is unavailable
    }

    const selectedMime = selectPreferredMimeType();
    const mimeType = selectedMime || "video/webm";
    const chunks: Blob[] = [];

    const drawFrame = () => {
      try {
        ctx.drawImage(video, 0, 0, width, height);
      } catch {
        // ignore if frame not yet ready
      }
      const absMs = segment.startTimestamp + video.currentTime * 1000;
      const active = transcripts.find(
        (t) => absMs >= t.startTimestamp && absMs <= t.endTimestamp,
      );
      if (active) {
        drawSubtitleOverlay(ctx, width, height, active);
      }
      onSegmentProgress?.(
        Math.min(0.99, Math.max(0, video.currentTime / estimatedDurationSec)),
      );
    };

    const resultBlob = await new Promise<Blob>((resolve, reject) => {
      const onAbort = () => {
        if (recorder && recorder.state !== "inactive") {
          try {
            recorder.stop();
          } catch {
            // ignore
          }
        }
        reject(new DOMException("Aborted", "AbortError"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      try {
        recorder = new MediaRecorder(stream, {
          videoBitsPerSecond: 1_500_000,
          ...(selectedMime ? { mimeType: selectedMime } : {}),
        });
      } catch (err) {
        signal?.removeEventListener("abort", onAbort);
        reject(err);
        return;
      }

      recorder.ondataavailable = (e: BlobEvent) => {
        if (e.data && e.data.size > 0) chunks.push(e.data);
      };
      recorder.onerror = () => {
        signal?.removeEventListener("abort", onAbort);
        reject(new Error("MediaRecorder failed while burning subtitles."));
      };
      recorder.onstop = () => {
        signal?.removeEventListener("abort", onAbort);
        if (signal?.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        onSegmentProgress?.(1);
        resolve(new Blob(chunks, { type: chunks[0]?.type || mimeType }));
      };

      const onEnded = () => {
        drawFrame();
        if (recorder && recorder.state !== "inactive") {
          try {
            recorder.stop();
          } catch {
            // ignore
          }
        }
      };
      const onVideoError = () => {
        signal?.removeEventListener("abort", onAbort);
        if (recorder && recorder.state !== "inactive") {
          try {
            recorder.stop();
          } catch {
            // ignore
          }
        }
        reject(new Error("Video playback error during subtitle export."));
      };

      video.addEventListener("ended", onEnded, { once: true });
      video.addEventListener("error", onVideoError, { once: true });

      drawFrame();
      recorder.start(1_000);

      const tick = () => {
        if (cleaned || signal?.aborted || video.ended) return;
        drawFrame();
        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
      // Fallback timer keeps frames flowing if rAF is throttled
      drawTimer = setInterval(() => {
        if (cleaned || signal?.aborted || video.ended) return;
        drawFrame();
      }, 100);

      video.play().catch((err) => {
        signal?.removeEventListener("abort", onAbort);
        if (recorder && recorder.state !== "inactive") {
          try {
            recorder.stop();
          } catch {
            // ignore
          }
        }
        reject(err);
      });
    });

    return resultBlob;
  } finally {
    cleanup();
  }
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

    const videoConstraints: MediaTrackConstraints = {
      frameRate: { ideal: 15, max: 30 },
      width: { ideal: 1280 },
      height: { ideal: 720 },
    };

    if (source === "camera") {
      stream = await navigator.mediaDevices.getUserMedia({
        video: videoConstraints,
        audio: false,
      });
      ownsStream = true;
    } else {
      const existingVideoTrack = existingStream?.getVideoTracks()[0];
      const existingSettings = existingVideoTrack?.getSettings?.();
      const isReusableVideo =
        existingVideoTrack &&
        existingVideoTrack.readyState === "live" &&
        (existingSettings?.width === undefined || existingSettings.width > 1);

      if (existingStream && isReusableVideo) {
        stream = existingStream;
        ownsStream = false;
      } else {
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: videoConstraints,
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

    this.sourceStream = stream;
    this.videoTrack = videoTrack;
    this.liveStream = new MediaStream([videoTrack]);
    this.ownsStream = ownsStream;
    this.sessionId = sessionId;
    this.segmentId = crypto.randomUUID();
    this.segmentStartTimestamp = offsetTimestamp;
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
      const recorderOptions: MediaRecorderOptions = {
        videoBitsPerSecond: 1_000_000,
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

  async captureSnapshotNow(isManual: boolean = true): Promise<VideoFrame | null> {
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

  // shortcut: multi-take sessions export one WebM per take; upgrade to client-side WebM muxing if single-file multi-take export is needed
  static async exportSessionVideos(
    sessionId: string,
    baseFilename: string,
    options?: ExportVideoOptions,
  ): Promise<boolean> {
    const segments = await this.getSessionVideoSegments(sessionId);
    if (segments.length === 0) return false;

    const withSubtitles = Boolean(options?.withSubtitles);
    const transcripts = options?.transcripts ?? [];
    const suffix = withSubtitles ? "-subtitled" : "";

    for (let idx = 0; idx < segments.length; idx++) {
      if (options?.signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const seg = segments[idx];
      const filename =
        segments.length === 1
          ? `${baseFilename}${suffix}.webm`
          : `${baseFilename}-part-${idx + 1}${suffix}.webm`;

      if (withSubtitles) {
        const burnedBlob = await renderSubtitledVideoBlob(
          seg,
          transcripts,
          (ratio) => {
            const total = ((idx + ratio) / segments.length) * 100;
            options?.onProgress?.(Math.round(total));
          },
          options?.signal,
        );
        triggerBlobDownload(URL.createObjectURL(burnedBlob), filename);
      } else {
        triggerBlobDownload(URL.createObjectURL(seg.blob), filename);
      }
    }
    options?.onProgress?.(100);
    return true;
  }
}

export const videoCaptureManager = new VideoCaptureManager();
