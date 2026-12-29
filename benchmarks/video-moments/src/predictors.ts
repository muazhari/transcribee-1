import {
  AutoProcessor,
  AutoTokenizer,
  CLIPTextModelWithProjection,
  CLIPVisionModelWithProjection,
  RawImage,
} from "@huggingface/transformers";
import sharp from "sharp";
import type { BenchmarkFrame } from "./dataset";
import {
  computeEdgeDensity as prodComputeEdgeDensity,
  computeFrameQuality as prodComputeFrameQuality,
  computeTileRgbDiff as prodComputeTileRgbDiff,
  evaluateLocalVideoMoment,
  hasVisualTranscriptCue,
  type CapturedGridEntry,
} from "../../../src/lib/services/videoCapture";
import {
  DEFAULT_DECISION_MODEL,
  evaluateVideoMomentDecision,
} from "../../../src/lib/services/gemini";

// Legacy baseline: mean absolute RGB luma difference across a tiny RGBA buffer (0..255).
function computeFrameDiff(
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

export interface FramePrediction {
  frameId: string;
  predictedCapture: boolean;
  latencyMs: number;
  usedAi: boolean;
  apiInputTokens?: number;
  reason: string;
}

export interface Predictor {
  name: string;
  label: string;
  modelFootprintMb: number;
  init?: () => Promise<void>;
  resetScenario: () => void;
  predict: (frame: BenchmarkFrame) => Promise<FramePrediction>;
}

// ============================================================================
// Pure Image / DSP Helpers (Zero ML dependencies)
// ============================================================================

function downsampleRgba(
  rgba: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(srcH - 1, Math.floor((y + 0.5) * scaleY));
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(srcW - 1, Math.floor((x + 0.5) * scaleX));
      const si = (sy * srcW + sx) * 4;
      const di = (y * dstW + x) * 4;
      out[di] = rgba[si];
      out[di + 1] = rgba[si + 1];
      out[di + 2] = rgba[si + 2];
      out[di + 3] = 255;
    }
  }
  return out;
}

/**
 * Tile-based RGB diff on a 48x27 grid (6x3 = 18 tiles).
 * Downweights bottom-right (typical PiP webcam) and top-right (OS/Slack toast) corners.
 * Returns { maxWeightedTileDiff, meanTileDiff, changedTiles }.
 */
function computeWeightedTileRgbDiff(
  a: Uint8ClampedArray,
  b: Uint8ClampedArray,
  w = 48,
  h = 27,
  cols = 6,
  rows = 3,
): { maxWeightedTileDiff: number; meanTileDiff: number; changedTiles: number } {
  const tileW = Math.floor(w / cols);
  const tileH = Math.floor(h / rows);
  let maxWeighted = 0;
  let totalDiff = 0;
  let changedTiles = 0;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      let sum = 0;
      let count = 0;
      for (let y = r * tileH; y < (r + 1) * tileH; y++) {
        for (let x = c * tileW; x < (c + 1) * tileW; x++) {
          const idx = (y * w + x) * 4;
          const dr = Math.abs(a[idx] - b[idx]);
          const dg = Math.abs(a[idx + 1] - b[idx + 1]);
          const db = Math.abs(a[idx + 2] - b[idx + 2]);
          // Max channel diff catches color-only changes (e.g. red -> green)
          sum += Math.max(dr, dg, db);
          count++;
        }
      }
      const tileDiff = sum / Math.max(1, count);
      // Downweight top-right (notifications) and bottom-right (PiP webcam)
      const isCornerOverlay =
        (r === 0 && c >= cols - 2) || (r === rows - 1 && c >= cols - 2);
      const weight = isCornerOverlay ? 0.25 : 1.0;
      const weighted = tileDiff * weight;
      if (weighted > maxWeighted) maxWeighted = weighted;
      if (weighted >= 14) changedTiles++;
      totalDiff += weighted;
    }
  }

  return {
    maxWeightedTileDiff: maxWeighted,
    meanTileDiff: totalDiff / (cols * rows),
    changedTiles,
  };
}

/**
 * Measures high-frequency edge density on a 96x54 grayscale thumbnail.
 * Blank screens, loading spinners, empty wallpapers, and heavy blurs have very low edge density.
 */
function computeEdgeDensity(
  rgba: Uint8ClampedArray,
  srcW: number,
  srcH: number,
): number {
  const w = 96;
  const h = 54;
  const small = downsampleRgba(rgba, srcW, srcH, w, h);
  const luma = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    luma[i] = 0.299 * small[o] + 0.587 * small[o + 1] + 0.114 * small[o + 2];
  }
  let sharpEdges = 0;
  const total = (w - 2) * (h - 2);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = y * w + x;
      const gx = Math.abs(luma[idx + 1] - luma[idx - 1]);
      const gy = Math.abs(luma[idx + w] - luma[idx - w]);
      if (gx + gy >= 28) sharpEdges++;
    }
  }
  return sharpEdges / total;
}

/** 64-bit difference hash (dHash) on a 9x8 grayscale grid, masking the right-side PiP column. */
function computeDHash(
  rgba: Uint8ClampedArray,
  srcW: number,
  srcH: number,
): bigint {
  // Crop slightly to exclude far-right 20% where PiP/notifications commonly live
  const cropW = Math.floor(srcW * 0.8);
  const w = 9;
  const h = 8;
  const luma = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(srcH - 1, Math.floor(((y + 0.5) * srcH) / h));
    for (let x = 0; x < w; x++) {
      const sx = Math.min(cropW - 1, Math.floor(((x + 0.5) * cropW) / w));
      const si = (sy * srcW + sx) * 4;
      luma[y * w + x] =
        0.299 * rgba[si] + 0.587 * rgba[si + 1] + 0.114 * rgba[si + 2];
    }
  }
  let hash = 0n;
  let bit = 0n;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w - 1; x++) {
      if (luma[y * w + x] > luma[y * w + x + 1]) {
        hash |= 1n << bit;
      }
      bit++;
    }
  }
  return hash;
}

function hammingDistance64(a: bigint, b: bigint): number {
  let x = a ^ b;
  let dist = 0;
  while (x > 0n) {
    dist += Number(x & 1n);
    x >>= 1n;
  }
  return dist;
}

function l2Normalize(vec: Float32Array): Float32Array {
  let norm = 0;
  for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm;
  return out;
}

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

const VISUAL_TRANSCRIPT_CUE_RE =
  /\b(look at|next slide|as you can see|chart|diagram|dashboard|whiteboard|table|code|here is|notice this|equation|failure|tests pass)\b/i;

// ============================================================================
// Shared Embedded CLIP Engine (Loaded Once, Reused Across AI & Hybrid Predictors)
// ============================================================================

const CLIP_MODEL_ID = "Xenova/clip-vit-base-patch32";

const POSITIVE_PROMPTS = [
  "a presentation slide with text and headings",
  "a technical architecture flowchart or system diagram",
  "a bar chart, line graph, or analytics dashboard",
  "a source code editor or terminal screen",
  "a data comparison table or spreadsheet",
  "a whiteboard with handwritten diagrams or math equations",
];

const NEGATIVE_PROMPTS = [
  "a blank loading screen with a spinner",
  "an empty computer desktop wallpaper with taskbar",
  "a video conference call grid showing people faces",
  "a blurry faded double exposure transition image",
];

class SharedClipEngine {
  private ready = false;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private processor: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private visionModel: any = null;
  private posTextEmbs: Float32Array[] = [];
  private negTextEmbs: Float32Array[] = [];
  private embedCache = new Map<string, { emb: Float32Array; latencyMs: number }>();

  async init(): Promise<void> {
    if (this.ready) return;
    const t0 = performance.now();
    console.log(`[CLIP] Loading ${CLIP_MODEL_ID} (quantized q8)...`);
    const [tokenizer, processor, textModel, visionModel] = await Promise.all([
      AutoTokenizer.from_pretrained(CLIP_MODEL_ID),
      AutoProcessor.from_pretrained(CLIP_MODEL_ID),
      CLIPTextModelWithProjection.from_pretrained(CLIP_MODEL_ID, {
        dtype: "q8",
      }),
      CLIPVisionModelWithProjection.from_pretrained(CLIP_MODEL_ID, {
        dtype: "q8",
      }),
    ]);

    this.processor = processor;
    this.visionModel = visionModel;

    // Pre-encode zero-shot text prompts once (~20ms total)
    const allPrompts = [...POSITIVE_PROMPTS, ...NEGATIVE_PROMPTS];
    const textInputs = tokenizer(allPrompts, {
      padding: true,
      truncation: true,
    });
    const { text_embeds } = await textModel(textInputs);
    const dim = text_embeds.dims[1];
    const data = text_embeds.data as Float32Array;

    this.posTextEmbs = [];
    this.negTextEmbs = [];
    for (let i = 0; i < allPrompts.length; i++) {
      const vec = l2Normalize(data.slice(i * dim, (i + 1) * dim));
      if (i < POSITIVE_PROMPTS.length) this.posTextEmbs.push(vec);
      else this.negTextEmbs.push(vec);
    }

    this.ready = true;
    console.log(
      `[CLIP] Ready in ${Math.round(performance.now() - t0)} ms (${POSITIVE_PROMPTS.length} pos / ${NEGATIVE_PROMPTS.length} neg prompts pre-encoded).`,
    );
  }

  async embedFrame(frame: BenchmarkFrame): Promise<{
    emb: Float32Array;
    latencyMs: number;
    importanceMargin: number;
    bestPos: number;
    bestNeg: number;
  }> {
    await this.init();
    const cached = this.embedCache.get(frame.id);
    let emb: Float32Array;
    let latencyMs: number;

    if (cached) {
      emb = cached.emb;
      latencyMs = cached.latencyMs;
    } else {
      const t0 = performance.now();
      const rawImage = new RawImage(frame.rgba, frame.width, frame.height, 4).rgb();
      const imageInputs = await this.processor(rawImage);
      const { image_embeds } = await this.visionModel(imageInputs);
      emb = l2Normalize(new Float32Array(image_embeds.data as Float32Array));
      latencyMs = performance.now() - t0;
      this.embedCache.set(frame.id, { emb, latencyMs });
    }

    let bestPos = -1;
    for (const p of this.posTextEmbs) {
      const s = cosineSimilarity(emb, p);
      if (s > bestPos) bestPos = s;
    }
    let bestNeg = -1;
    for (const n of this.negTextEmbs) {
      const s = cosineSimilarity(emb, n);
      if (s > bestNeg) bestNeg = s;
    }

    return {
      emb,
      latencyMs,
      importanceMargin: bestPos - bestNeg,
      bestPos,
      bestNeg,
    };
  }
}

export const sharedClipEngine = new SharedClipEngine();

// ============================================================================
// Predictor 1: Current Transcribee Rule-Based Baseline (16x9 Luma + 30s Heartbeat)
// ============================================================================

export function createCurrentRulePredictor(): Predictor {
  let lastDiffData: Uint8ClampedArray | null = null;
  let lastCapturedTs: number | null = null;

  return {
    name: "rule-legacy",
    label: "Legacy Rule-Based (16x9 Luma + 30s Heartbeat)",
    modelFootprintMb: 0,
    resetScenario() {
      lastDiffData = null;
      lastCapturedTs = null;
    },
    async predict(frame) {
      const t0 = performance.now();
      const elapsed =
        lastCapturedTs === null ? Infinity : frame.timestampMs - lastCapturedTs;

      if (lastCapturedTs !== null && elapsed < 4_000) {
        return {
          frameId: frame.id,
          predictedCapture: false,
          latencyMs: performance.now() - t0,
          usedAi: false,
          reason: `min_interval (${elapsed}ms < 4000ms)`,
        };
      }

      const small = downsampleRgba(frame.rgba, frame.width, frame.height, 16, 9);
      const diff = lastDiffData ? computeFrameDiff(lastDiffData, small) : 255;
      const shouldCapture =
        lastCapturedTs === null || diff >= 12 || elapsed >= 30_000;

      if (shouldCapture) {
        lastDiffData = small;
        lastCapturedTs = frame.timestampMs;
      }

      return {
        frameId: frame.id,
        predictedCapture: shouldCapture,
        latencyMs: performance.now() - t0,
        usedAi: false,
        reason:
          lastCapturedTs === frame.timestampMs
            ? diff >= 12
              ? `luma_diff=${diff.toFixed(1)}`
              : `heartbeat_30s (${elapsed}ms)`
            : `skip (diff=${diff.toFixed(1)})`,
      };
    },
  };
}

// ============================================================================
// Predictor 2: Improved Pure Rule-Based (Tile RGB + Edge Density + dHash, No Heartbeat)
// ============================================================================

export function createImprovedRulePredictor(): Predictor {
  let lastTileGrid: Uint8ClampedArray | null = null;
  let capturedHashes: bigint[] = [];
  let lastCapturedTs: number | null = null;

  return {
    name: "rule-improved",
    label: "Weighted Rule-Based (Tile RGB + Edge>=0.045 + dHash)",
    modelFootprintMb: 0,
    resetScenario() {
      lastTileGrid = null;
      capturedHashes = [];
      lastCapturedTs = null;
    },
    async predict(frame) {
      const t0 = performance.now();
      const elapsed =
        lastCapturedTs === null ? Infinity : frame.timestampMs - lastCapturedTs;
      if (lastCapturedTs !== null && elapsed < 4_000) {
        return {
          frameId: frame.id,
          predictedCapture: false,
          latencyMs: performance.now() - t0,
          usedAi: false,
          reason: "min_interval",
        };
      }

      // Filter out blank / loading / heavily blurred transition frames
      const edgeDensity = computeEdgeDensity(frame.rgba, frame.width, frame.height);
      if (edgeDensity < 0.045) {
        return {
          frameId: frame.id,
          predictedCapture: false,
          latencyMs: performance.now() - t0,
          usedAi: false,
          reason: `low_edge_density=${edgeDensity.toFixed(3)}`,
        };
      }

      const grid = downsampleRgba(frame.rgba, frame.width, frame.height, 48, 27);
      const { maxWeightedTileDiff } = lastTileGrid
        ? computeWeightedTileRgbDiff(lastTileGrid, grid)
        : { maxWeightedTileDiff: 255 };

      if (lastTileGrid !== null && maxWeightedTileDiff < 16) {
        return {
          frameId: frame.id,
          predictedCapture: false,
          latencyMs: performance.now() - t0,
          usedAi: false,
          reason: `small_tile_diff=${maxWeightedTileDiff.toFixed(1)}`,
        };
      }

      // Perceptual dHash deduplication against captured history
      const hash = computeDHash(frame.rgba, frame.width, frame.height);
      const minHamming = capturedHashes.reduce(
        (min, h) => Math.min(min, hammingDistance64(hash, h)),
        64,
      );
      if (minHamming <= 5) {
        return {
          frameId: frame.id,
          predictedCapture: false,
          latencyMs: performance.now() - t0,
          usedAi: false,
          reason: `dhash_duplicate (dist=${minHamming})`,
        };
      }

      lastTileGrid = grid;
      capturedHashes.push(hash);
      lastCapturedTs = frame.timestampMs;

      return {
        frameId: frame.id,
        predictedCapture: true,
        latencyMs: performance.now() - t0,
        usedAi: false,
        reason: `tileDiff=${maxWeightedTileDiff.toFixed(1)}, edge=${edgeDensity.toFixed(3)}, dHash=${minHamming}`,
      };
    },
  };
}

// ============================================================================
// Predictor 3: Embedded AI Only — CLIP Vision Embeddings (Cosine Novelty Only)
// ============================================================================

export function createAiVisionEmbedPredictor(): Predictor {
  let capturedEmbeddings: Float32Array[] = [];
  let lastCapturedTs: number | null = null;

  return {
    name: "ai-clip-embed",
    label: "Embedded AI (CLIP Vision Embeddings Only)",
    modelFootprintMb: 88,
    init: () => sharedClipEngine.init(),
    resetScenario() {
      capturedEmbeddings = [];
      lastCapturedTs = null;
    },
    async predict(frame) {
      const elapsed =
        lastCapturedTs === null ? Infinity : frame.timestampMs - lastCapturedTs;
      if (lastCapturedTs !== null && elapsed < 4_000) {
        return {
          frameId: frame.id,
          predictedCapture: false,
          latencyMs: 0.05,
          usedAi: false,
          reason: "min_interval",
        };
      }

      const { emb, latencyMs } = await sharedClipEngine.embedFrame(frame);
      let maxSim = -1;
      for (const prev of capturedEmbeddings) {
        const sim = cosineSimilarity(emb, prev);
        if (sim > maxSim) maxSim = sim;
      }

      const isNovel = capturedEmbeddings.length === 0 || maxSim < 0.92;
      if (isNovel) {
        capturedEmbeddings.push(emb);
        lastCapturedTs = frame.timestampMs;
      }

      return {
        frameId: frame.id,
        predictedCapture: isNovel,
        latencyMs,
        usedAi: true,
        reason: isNovel
          ? `novel_embed (maxSim=${maxSim.toFixed(3)})`
          : `dup_embed (maxSim=${maxSim.toFixed(3)})`,
      };
    },
  };
}

// ============================================================================
// Predictor 4: Embedded AI — CLIP Vision + Zero-Shot Importance Classifier
// ============================================================================

export function createAiClipZeroShotPredictor(): Predictor {
  let capturedEmbeddings: Float32Array[] = [];
  let lastCapturedTs: number | null = null;

  return {
    name: "ai-clip-zeroshot",
    label: "Embedded AI (CLIP Vision + Zero-Shot Filter)",
    modelFootprintMb: 151,
    init: () => sharedClipEngine.init(),
    resetScenario() {
      capturedEmbeddings = [];
      lastCapturedTs = null;
    },
    async predict(frame) {
      const elapsed =
        lastCapturedTs === null ? Infinity : frame.timestampMs - lastCapturedTs;
      if (lastCapturedTs !== null && elapsed < 4_000) {
        return {
          frameId: frame.id,
          predictedCapture: false,
          latencyMs: 0.05,
          usedAi: false,
          reason: "min_interval",
        };
      }

      const { emb, latencyMs, importanceMargin, bestPos, bestNeg } =
        await sharedClipEngine.embedFrame(frame);

      // Reject semantically unimportant scenes (loading, wallpaper, talking heads, blur)
      if (importanceMargin < 0.0) {
        return {
          frameId: frame.id,
          predictedCapture: false,
          latencyMs,
          usedAi: true,
          reason: `unimportant (pos=${bestPos.toFixed(3)} < neg=${bestNeg.toFixed(3)})`,
        };
      }

      let maxSim = -1;
      for (const prev of capturedEmbeddings) {
        const sim = cosineSimilarity(emb, prev);
        if (sim > maxSim) maxSim = sim;
      }

      const isNovel = capturedEmbeddings.length === 0 || maxSim < 0.935;
      if (isNovel) {
        capturedEmbeddings.push(emb);
        lastCapturedTs = frame.timestampMs;
      }

      return {
        frameId: frame.id,
        predictedCapture: isNovel,
        latencyMs,
        usedAi: true,
        reason: isNovel
          ? `important+novel (margin=+${importanceMargin.toFixed(3)}, maxSim=${maxSim.toFixed(3)})`
          : `dup_embed (maxSim=${maxSim.toFixed(3)})`,
      };
    },
  };
}

// ============================================================================
// Predictor 5: Hybrid (Fast Rule Pre-Filter + Embedded CLIP + Transcript Cue)
// ============================================================================

export function createHybridPredictor(): Predictor {
  let lastTileGrid: Uint8ClampedArray | null = null;
  let capturedEmbeddings: Float32Array[] = [];
  let lastCapturedTs: number | null = null;

  return {
    name: "hybrid-rule-clip",
    label: "Hybrid (Weighted Gate + Embedded CLIP + Cue)",
    modelFootprintMb: 151,
    init: () => sharedClipEngine.init(),
    resetScenario() {
      lastTileGrid = null;
      capturedEmbeddings = [];
      lastCapturedTs = null;
    },
    async predict(frame) {
      const t0 = performance.now();
      const elapsed =
        lastCapturedTs === null ? Infinity : frame.timestampMs - lastCapturedTs;
      if (lastCapturedTs !== null && elapsed < 4_000) {
        return {
          frameId: frame.id,
          predictedCapture: false,
          latencyMs: performance.now() - t0,
          usedAi: false,
          reason: "gate:min_interval",
        };
      }

      // Stage 1A: Fast edge-density gate rejects blank/loading/blurry frames in <0.5ms
      const edgeDensity = computeEdgeDensity(frame.rgba, frame.width, frame.height);
      if (edgeDensity < 0.045) {
        return {
          frameId: frame.id,
          predictedCapture: false,
          latencyMs: performance.now() - t0,
          usedAi: false,
          reason: `gate:low_edge=${edgeDensity.toFixed(3)}`,
        };
      }

      // Stage 1B: Fast tile RGB diff gate skips completely static or corner-only frames without waking AI
      const grid = downsampleRgba(frame.rgba, frame.width, frame.height, 48, 27);
      const { maxWeightedTileDiff } = lastTileGrid
        ? computeWeightedTileRgbDiff(lastTileGrid, grid)
        : { maxWeightedTileDiff: 255 };

      const hasTranscriptCue = Boolean(
        frame.transcriptCue && VISUAL_TRANSCRIPT_CUE_RE.test(frame.transcriptCue),
      );
      const tileGateThreshold = hasTranscriptCue ? 8 : 14;

      if (lastTileGrid !== null && maxWeightedTileDiff < tileGateThreshold) {
        return {
          frameId: frame.id,
          predictedCapture: false,
          latencyMs: performance.now() - t0,
          usedAi: false,
          reason: `gate:static_or_corner (tileDiff=${maxWeightedTileDiff.toFixed(1)})`,
        };
      }

      const gateMs = performance.now() - t0;

      // Stage 2: Embedded CLIP AI on surviving candidate frames only!
      const { emb, latencyMs: aiMs, importanceMargin, bestPos, bestNeg } =
        await sharedClipEngine.embedFrame(frame);

      if (importanceMargin < 0.0) {
        return {
          frameId: frame.id,
          predictedCapture: false,
          latencyMs: gateMs + aiMs,
          usedAi: true,
          reason: `ai:unimportant (pos=${bestPos.toFixed(3)} < neg=${bestNeg.toFixed(3)})`,
        };
      }

      let maxSim = -1;
      for (const prev of capturedEmbeddings) {
        const sim = cosineSimilarity(emb, prev);
        if (sim > maxSim) maxSim = sim;
      }

      // Transcript cue slightly relaxes novelty threshold for subtle localized edits
      const noveltyThreshold = hasTranscriptCue ? 0.975 : 0.935;
      const isNovel =
        capturedEmbeddings.length === 0 || maxSim < noveltyThreshold;

      if (isNovel) {
        lastTileGrid = grid;
        capturedEmbeddings.push(emb);
        lastCapturedTs = frame.timestampMs;
      }

      return {
        frameId: frame.id,
        predictedCapture: isNovel,
        latencyMs: gateMs + aiMs,
        usedAi: true,
        reason: isNovel
          ? `ai:capture (margin=+${importanceMargin.toFixed(3)}, sim=${maxSim.toFixed(3)}${hasTranscriptCue ? ", +cue" : ""})`
          : `ai:dup (sim=${maxSim.toFixed(3)})`,
      };
    },
  };
}

// ============================================================================
// Shared Gemini Decision 2 Client (POST /v1beta/decisions, 0 output tokens)
// ============================================================================

const DECISIONS_ENDPOINT =
  "https://generativelanguage.googleapis.com/v1beta/decisions";

function parseRetryDelayMs(message: string | undefined, retryAfterHeader: string | null): number {
  if (retryAfterHeader) {
    const secs = Number(retryAfterHeader);
    if (Number.isFinite(secs) && secs > 0) return Math.ceil(secs * 1000) + 1500;
  }
  const match = message?.match(/retry in\s+(\d+(?:\.\d+)?)\s*s/i);
  if (match) return Math.ceil(Number(match[1]) * 1000) + 1500;
  return 20_000;
}

async function fetchWithRateLimitRetry(
  originalFetch: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
  maxRetries = 4,
): Promise<{ res: Response; backoffMs: number }> {
  let totalBackoffMs = 0;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await originalFetch(input, init);
    if (res.status !== 429 || attempt === maxRetries) {
      return { res, backoffMs: totalBackoffMs };
    }
    let msg: string | undefined;
    try {
      const body = (await res.clone().json()) as DecisionApiResponse;
      msg = body.error?.message;
    } catch {
      // ignore parse failure
    }
    const waitMs = Math.min(parseRetryDelayMs(msg, res.headers.get("retry-after")), 75_000);
    console.log(`[429] Free-tier TPM limit hit; waiting ${(waitMs / 1000).toFixed(1)}s before retry (${attempt + 1}/${maxRetries})...`);
    totalBackoffMs += waitMs;
    await new Promise((r) => setTimeout(r, waitMs));
  }
  throw new Error("Unreachable");
}

interface DecisionApiResponse {
  answers?: {
    is_important_content?: { noul: number; confidence: number };
    is_meaningfully_new?: { noul: number; confidence: number };
  };
  usage?: {
    total_input_tokens?: number;
    total_output_tokens?: number;
  };
  error?: { message?: string };
}

async function callGeminiDecision2(
  apiKey: string,
  currentFrame: BenchmarkFrame,
  capturedHistory: BenchmarkFrame[],
): Promise<{
  isImportantProb: number;
  isNewProb: number;
  latencyMs: number;
  inputTokens: number;
}> {
  const inputParts: Array<Record<string, unknown>> = [
    {
      type: "text",
      text: "Evaluate whether the CURRENT video frame from a recorded meeting/presentation should be saved as an important visual moment.",
    },
  ];

  // Include up to 5 previously captured frames so the model can reject duplicates and trivial overlays
  const recentCaptured = capturedHistory.slice(-5);
  if (recentCaptured.length > 0) {
    inputParts.push({
      type: "text",
      text: `Previously captured moments in this session (${recentCaptured.length}):`,
    });
    for (let i = 0; i < recentCaptured.length; i++) {
      inputParts.push({
        type: "text",
        text: `Previous moment #${i + 1}:`,
      });
      inputParts.push({
        type: "image",
        mime_type: "image/png",
        data: recentCaptured[i].png.toString("base64"),
        resolution: "low",
      });
    }
  } else {
    inputParts.push({
      type: "text",
      text: "No frames have been captured yet in this session.",
    });
  }

  inputParts.push({
    type: "text",
    text: currentFrame.transcriptCue
      ? `CURRENT candidate frame (speaker just said: "${currentFrame.transcriptCue}"):`
      : "CURRENT candidate frame:",
  });
  inputParts.push({
    type: "image",
    mime_type: "image/png",
    data: currentFrame.png.toString("base64"),
    resolution: "low",
  });

  const t0 = performance.now();
  const { res, backoffMs } = await fetchWithRateLimitRetry(
    globalThis.fetch,
    DECISIONS_ENDPOINT,
    {
      method: "POST",
      headers: {
        "x-goog-api-key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gemini-decision-2",
        input: inputParts,
        questions: {
          is_important_content: {
            type: "noul",
            instructions:
              "Is the CURRENT frame a clear, informative presentation slide, architecture diagram, chart, analytics dashboard, code editor, terminal output, data table, or whiteboard? Answer FALSE for blank/loading spinners, empty desktop wallpapers, blurry mid-transition dissolves, or video-call grids showing only talking heads.",
          },
          is_meaningfully_new: {
            type: "noul",
            instructions:
              "If no previous moments exist, answer TRUE. Otherwise, compared to ALL previously captured moments, does the CURRENT frame show genuinely new content (a new slide, newly added bullet/box/equation, newly opened terminal/error, color/status change like FAIL to PASS, or new app view)? Answer FALSE if it is identical to any previous moment, or differs only by PiP speaker webcam movement, mouse cursor position, minor scrolling, or a notification popup toast.",
          },
        },
      }),
    },
  );

  const latencyMs = Math.max(0, performance.now() - t0 - backoffMs);
  const data = (await res.json()) as DecisionApiResponse;
  if (!res.ok || !data.answers) {
    throw new Error(
      `Gemini Decision 2 HTTP ${res.status}: ${data.error?.message ?? JSON.stringify(data)}`,
    );
  }

  return {
    isImportantProb: data.answers.is_important_content?.noul ?? 0,
    isNewProb: data.answers.is_meaningfully_new?.noul ?? 0,
    latencyMs,
    inputTokens: data.usage?.total_input_tokens ?? 0,
  };
}

// ============================================================================
// Predictor 6: Cloud AI — Gemini Decision 2 (Every Frame after Min Interval)
// ============================================================================

export function createGeminiDecision2Predictor(apiKey: string): Predictor {
  let capturedHistory: BenchmarkFrame[] = [];
  let lastCapturedTs: number | null = null;

  return {
    name: "gemini-decision-2",
    label: "Cloud AI Only (Gemini Decision 2, Slide Prompt)",
    modelFootprintMb: 0,
    resetScenario() {
      capturedHistory = [];
      lastCapturedTs = null;
    },
    async predict(frame) {
      const elapsed =
        lastCapturedTs === null ? Infinity : frame.timestampMs - lastCapturedTs;
      if (lastCapturedTs !== null && elapsed < 4_000) {
        return {
          frameId: frame.id,
          predictedCapture: false,
          latencyMs: 0.05,
          usedAi: false,
          apiInputTokens: 0,
          reason: "min_interval",
        };
      }

      const { isImportantProb, isNewProb, latencyMs, inputTokens } =
        await callGeminiDecision2(apiKey, frame, capturedHistory);

      const shouldCapture = isImportantProb >= 0.5 && isNewProb >= 0.5;
      if (shouldCapture) {
        capturedHistory.push(frame);
        lastCapturedTs = frame.timestampMs;
      }

      return {
        frameId: frame.id,
        predictedCapture: shouldCapture,
        latencyMs,
        usedAi: true,
        apiInputTokens: inputTokens,
        reason: `imp=${isImportantProb.toFixed(2)}, new=${isNewProb.toFixed(2)}`,
      };
    },
  };
}

// ============================================================================
// Predictor 7: Hybrid (Local Rule Pre-Filter + Gemini Decision 2 Cloud API)
// ============================================================================

export function createHybridDecision2Predictor(apiKey: string): Predictor {
  let lastTileGrid: Uint8ClampedArray | null = null;
  let capturedHistory: BenchmarkFrame[] = [];
  let lastCapturedTs: number | null = null;

  return {
    name: "hybrid-rule-d2",
    label: "Hybrid (Weighted Gate + Decision 2, Slide Prompt)",
    modelFootprintMb: 0,
    resetScenario() {
      lastTileGrid = null;
      capturedHistory = [];
      lastCapturedTs = null;
    },
    async predict(frame) {
      const t0 = performance.now();
      const elapsed =
        lastCapturedTs === null ? Infinity : frame.timestampMs - lastCapturedTs;
      if (lastCapturedTs !== null && elapsed < 4_000) {
        return {
          frameId: frame.id,
          predictedCapture: false,
          latencyMs: performance.now() - t0,
          usedAi: false,
          apiInputTokens: 0,
          reason: "gate:min_interval",
        };
      }

      // Stage 1A: Skip low-edge blank/loading/heavily blurred frames locally
      const edgeDensity = computeEdgeDensity(frame.rgba, frame.width, frame.height);
      if (edgeDensity < 0.045) {
        return {
          frameId: frame.id,
          predictedCapture: false,
          latencyMs: performance.now() - t0,
          usedAi: false,
          apiInputTokens: 0,
          reason: `gate:low_edge=${edgeDensity.toFixed(3)}`,
        };
      }

      // Stage 1B: Skip unchanged/static frames locally (use gentle threshold so subtle edits still reach Decision 2)
      const grid = downsampleRgba(frame.rgba, frame.width, frame.height, 48, 27);
      const { maxWeightedTileDiff } = lastTileGrid
        ? computeWeightedTileRgbDiff(lastTileGrid, grid)
        : { maxWeightedTileDiff: 255 };

      const hasTranscriptCue = Boolean(
        frame.transcriptCue && VISUAL_TRANSCRIPT_CUE_RE.test(frame.transcriptCue),
      );
      const tileGateThreshold = hasTranscriptCue ? 2.5 : 8;

      if (lastTileGrid !== null && maxWeightedTileDiff < tileGateThreshold) {
        return {
          frameId: frame.id,
          predictedCapture: false,
          latencyMs: performance.now() - t0,
          usedAi: false,
          apiInputTokens: 0,
          reason: `gate:static (tileDiff=${maxWeightedTileDiff.toFixed(1)})`,
        };
      }

      const gateMs = performance.now() - t0;

      // Stage 2: Call Gemini Decision 2 ONLY on surviving candidate frames
      const { isImportantProb, isNewProb, latencyMs: aiMs, inputTokens } =
        await callGeminiDecision2(apiKey, frame, capturedHistory);

      const shouldCapture = isImportantProb >= 0.5 && isNewProb >= 0.5;
      if (shouldCapture) {
        lastTileGrid = grid;
        capturedHistory.push(frame);
        lastCapturedTs = frame.timestampMs;
      }

      return {
        frameId: frame.id,
        predictedCapture: shouldCapture,
        latencyMs: gateMs + aiMs,
        usedAi: true,
        apiInputTokens: inputTokens,
        reason: `d2:imp=${isImportantProb.toFixed(2)}, new=${isNewProb.toFixed(2)}`,
      };
    },
  };
}

// ============================================================================
// Current Production Pipeline Helpers (src/lib/services/videoCapture.ts + gemini.ts)
// Constants match VideoCaptureManager verbatim.
// ============================================================================

const PROD_DIFF_WIDTH = 48;
const PROD_DIFF_HEIGHT = 27;
const PROD_EDGE_WIDTH = 96;
const PROD_EDGE_HEIGHT = 54;
const PROD_MIN_EDGE_DENSITY = 0.01;
const PROD_MAX_LOCAL_HISTORY = 12;
const PROD_DECISION_JPEG_QUALITY = 75;
const PROD_MAX_DECISION_HISTORY = 5;
const PROD_MIN_AUTO_FRAME_INTERVAL_MS = 4_000;

const decisionJpegCache = new WeakMap<BenchmarkFrame, Promise<string>>();

function getDecisionJpegDataUrl(frame: BenchmarkFrame): Promise<string> {
  let cached = decisionJpegCache.get(frame);
  if (!cached) {
    cached = sharp(frame.png)
      .jpeg({ quality: PROD_DECISION_JPEG_QUALITY })
      .toBuffer()
      .then((buf) => `data:image/jpeg;base64,${buf.toString("base64")}`);
    decisionJpegCache.set(frame, cached);
  }
  return cached;
}

/**
 * Invokes the real production `evaluateVideoMomentDecision` (via GoogleClassifier)
 * while capturing exact `usage.total_input_tokens` from the underlying HTTP response.
 */
async function callProductionDecisionWithMetrics(params: {
  apiKey: string;
  model: string;
  currentFrameDataUrl: string;
  previousFrameDataUrls: string[];
  source: "screen" | "camera";
  recentTranscript?: string;
}): Promise<{
  shouldCapture: boolean;
  isImportantProb: number;
  isNewProb: number;
  latencyMs: number;
  inputTokens: number;
}> {
  const originalFetch = globalThis.fetch;
  let capturedInputTokens = 0;
  let totalBackoffMs = 0;

  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const urlStr =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (urlStr.includes("/decisions")) {
      const { res, backoffMs } = await fetchWithRateLimitRetry(originalFetch, input, init);
      totalBackoffMs += backoffMs;
      try {
        const body = (await res.clone().json()) as DecisionApiResponse;
        capturedInputTokens = body.usage?.total_input_tokens ?? 0;
      } catch {
        // Ignore non-JSON bodies
      }
      return res;
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const t0 = performance.now();
  try {
    const result = await evaluateVideoMomentDecision(params);
    const latencyMs = Math.max(0, performance.now() - t0 - totalBackoffMs);
    return {
      ...result,
      latencyMs,
      inputTokens: capturedInputTokens,
    };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// ============================================================================
// Current Production Local-Only Fallback (No Google API Key)
// Matches VideoCaptureManager.maybeCaptureAutoFrame when useDecisionApi === false.
// ============================================================================

export function createCurrentLocalOnlyPredictor(): Predictor {
  let recentCaptured: CapturedGridEntry[] = [];
  let lastCheckedGrid: Uint8ClampedArray | null = null;
  let lastCheckedEdgeDensity: number | null = null;
  let lastCapturedTs: number | null = null;

  return {
    name: "current-local-only",
    label: "Current Prod (Local Fallback — Sharpness + Corner Tile + History)",
    modelFootprintMb: 0,
    resetScenario() {
      recentCaptured = [];
      lastCheckedGrid = null;
      lastCheckedEdgeDensity = null;
      lastCapturedTs = null;
    },
    async predict(frame) {
      const t0 = performance.now();
      const elapsed =
        lastCapturedTs === null ? Infinity : frame.timestampMs - lastCapturedTs;
      if (lastCapturedTs !== null && elapsed < PROD_MIN_AUTO_FRAME_INTERVAL_MS) {
        return {
          frameId: frame.id,
          predictedCapture: false,
          latencyMs: performance.now() - t0,
          usedAi: false,
          reason: "gate:min_interval",
        };
      }

      const edgeSmall = downsampleRgba(
        frame.rgba,
        frame.width,
        frame.height,
        PROD_EDGE_WIDTH,
        PROD_EDGE_HEIGHT,
      );
      const quality = prodComputeFrameQuality(
        edgeSmall,
        PROD_EDGE_WIDTH,
        PROD_EDGE_HEIGHT,
      );
      const currentGrid = downsampleRgba(
        frame.rgba,
        frame.width,
        frame.height,
        PROD_DIFF_WIDTH,
        PROD_DIFF_HEIGHT,
      );
      const hasCue = hasVisualTranscriptCue(frame.transcriptCue);

      const evaluation = evaluateLocalVideoMoment({
        currentGrid,
        quality,
        source: "screen",
        hasCue,
        recentCaptured,
        lastCheckedGrid,
        lastCheckedEdgeDensity,
      });

      if (!evaluation.shouldCapture) {
        return {
          frameId: frame.id,
          predictedCapture: false,
          latencyMs: performance.now() - t0,
          usedAi: false,
          reason: `local:${evaluation.reason} (edge=${quality.edgeDensity.toFixed(3)}, sharp=${quality.sharpnessRatio.toFixed(2)}, minDiff=${evaluation.minHistoryDiff.toFixed(1)})`,
        };
      }

      lastCheckedGrid = currentGrid;
      lastCheckedEdgeDensity = quality.edgeDensity;
      recentCaptured = [
        ...recentCaptured.slice(-(PROD_MAX_LOCAL_HISTORY - 1)),
        { grid: currentGrid, edgeDensity: quality.edgeDensity },
      ];
      lastCapturedTs = frame.timestampMs;

      return {
        frameId: frame.id,
        predictedCapture: true,
        latencyMs: performance.now() - t0,
        usedAi: false,
        reason: `local:${evaluation.reason} (minDiff=${evaluation.minHistoryDiff.toFixed(1)}, edge=${quality.edgeDensity.toFixed(3)}, sharp=${quality.sharpnessRatio.toFixed(2)}${hasCue ? ", +cue" : ""})`,
      };
    },
  };
}

// ============================================================================
// Current Production Pipeline (Uniform Gate + lastCheckedGrid + Real Decision API)
// Matches VideoCaptureManager.maybeCaptureAutoFrame + evaluateVideoMomentDecision.
// ============================================================================

export function createCurrentProductionDecisionPredictor(
  apiKey: string,
  model: string = DEFAULT_DECISION_MODEL,
  name: string = "current-prod-d2",
  label: string = `Current Prod (${model} + Uniform Gate + Checked Cache)`,
): Predictor {
  let lastCapturedGrid: Uint8ClampedArray | null = null;
  let lastCheckedGrid: Uint8ClampedArray | null = null;
  let recentCapturedDataUrls: string[] = [];
  let lastCapturedTs: number | null = null;

  return {
    name,
    label,
    modelFootprintMb: 0,
    resetScenario() {
      lastCapturedGrid = null;
      lastCheckedGrid = null;
      recentCapturedDataUrls = [];
      lastCapturedTs = null;
    },
    async predict(frame) {
      const t0 = performance.now();
      const elapsed =
        lastCapturedTs === null ? Infinity : frame.timestampMs - lastCapturedTs;
      if (lastCapturedTs !== null && elapsed < PROD_MIN_AUTO_FRAME_INTERVAL_MS) {
        return {
          frameId: frame.id,
          predictedCapture: false,
          latencyMs: performance.now() - t0,
          usedAi: false,
          apiInputTokens: 0,
          reason: "gate:min_interval",
        };
      }

      const edgeSmall = downsampleRgba(
        frame.rgba,
        frame.width,
        frame.height,
        PROD_EDGE_WIDTH,
        PROD_EDGE_HEIGHT,
      );
      const edgeDensity = prodComputeEdgeDensity(
        edgeSmall,
        PROD_EDGE_WIDTH,
        PROD_EDGE_HEIGHT,
      );
      if (edgeDensity < PROD_MIN_EDGE_DENSITY) {
        return {
          frameId: frame.id,
          predictedCapture: false,
          latencyMs: performance.now() - t0,
          usedAi: false,
          apiInputTokens: 0,
          reason: `gate:low_edge=${edgeDensity.toFixed(3)}`,
        };
      }

      const currentGrid = downsampleRgba(
        frame.rgba,
        frame.width,
        frame.height,
        PROD_DIFF_WIDTH,
        PROD_DIFF_HEIGHT,
      );
      const hasCue = hasVisualTranscriptCue(frame.transcriptCue);
      const gateThreshold = hasCue ? 2.5 : 8;

      const diffFromCaptured = lastCapturedGrid
        ? prodComputeTileRgbDiff(
            lastCapturedGrid,
            currentGrid,
            PROD_DIFF_WIDTH,
            PROD_DIFF_HEIGHT,
          )
        : 255;
      if (lastCapturedGrid !== null && diffFromCaptured < gateThreshold) {
        return {
          frameId: frame.id,
          predictedCapture: false,
          latencyMs: performance.now() - t0,
          usedAi: false,
          apiInputTokens: 0,
          reason: `gate:unchanged_captured (diff=${diffFromCaptured.toFixed(1)}<${gateThreshold})`,
        };
      }

      if (lastCheckedGrid !== null) {
        const diffFromChecked = prodComputeTileRgbDiff(
          lastCheckedGrid,
          currentGrid,
          PROD_DIFF_WIDTH,
          PROD_DIFF_HEIGHT,
        );
        if (diffFromChecked < gateThreshold) {
          return {
            frameId: frame.id,
            predictedCapture: false,
            latencyMs: performance.now() - t0,
            usedAi: false,
            apiInputTokens: 0,
            reason: `gate:unchanged_checked (diff=${diffFromChecked.toFixed(1)}<${gateThreshold})`,
          };
        }
      }

      const gateMs = performance.now() - t0;
      const candidateDataUrl = await getDecisionJpegDataUrl(frame);

      const decision = await callProductionDecisionWithMetrics({
        apiKey,
        model,
        currentFrameDataUrl: candidateDataUrl,
        previousFrameDataUrls: recentCapturedDataUrls,
        source: "screen",
        recentTranscript: frame.transcriptCue,
      });

      lastCheckedGrid = currentGrid;
      if (decision.shouldCapture) {
        lastCapturedGrid = currentGrid;
        lastCapturedTs = frame.timestampMs;
        recentCapturedDataUrls = [
          ...recentCapturedDataUrls.slice(-(PROD_MAX_DECISION_HISTORY - 1)),
          candidateDataUrl,
        ];
      }

      return {
        frameId: frame.id,
        predictedCapture: decision.shouldCapture,
        latencyMs: gateMs + decision.latencyMs,
        usedAi: true,
        apiInputTokens: decision.inputTokens,
        reason: `prod:imp=${decision.isImportantProb.toFixed(2)}, new=${decision.isNewProb.toFixed(2)}${hasCue ? ", +cue" : ""}`,
      };
    },
  };
}
