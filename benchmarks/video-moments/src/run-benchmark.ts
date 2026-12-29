import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { generateBenchmarkDataset, type BenchmarkFrame } from "./dataset";
import {
  createAiClipZeroShotPredictor,
  createAiVisionEmbedPredictor,
  createCurrentLocalOnlyPredictor,
  createCurrentProductionDecisionPredictor,
  createCurrentRulePredictor,
  createGeminiDecision2Predictor,
  createHybridDecision2Predictor,
  createHybridPredictor,
  createImprovedRulePredictor,
  type FramePrediction,
  type Predictor,
} from "./predictors";
import { TOKENS_PER_VIDEO_FRAME } from "../../../src/lib/services/videoCapture";
import { DEFAULT_DECISION_MODEL } from "../../../src/lib/services/gemini";

const DECISION_USD_PER_1M_INPUT_TOKENS = 0.1;

function loadGoogleApiKey(): string | undefined {
  if (process.env.GOOGLE_AI_API_KEY) return process.env.GOOGLE_AI_API_KEY.trim();
  const rootEnv = resolve(import.meta.dir, "../../../.env");
  if (!existsSync(rootEnv)) return undefined;
  const content = readFileSync(rootEnv, "utf8");
  const match = content.match(/^GOOGLE_AI_API_KEY=(.+)$/m);
  return match?.[1]?.trim();
}

interface PredictorMetrics {
  name: string;
  label: string;
  modelFootprintMb: number;
  tp: number;
  fp: number;
  tn: number;
  fn: number;
  precision: number;
  recall: number;
  f1: number;
  fpr: number;
  capturedCount: number;
  geminiChatTokensUsed: number;
  apiInputTokensUsed: number;
  apiCostUsd: number;
  meanLatencyMs: number;
  p95LatencyMs: number;
  totalLatencyMs: number;
  aiCalls: number;
  aiCallRate: number;
  fpByCategory: Record<string, number>;
  fnByCategory: Record<string, number>;
  byScenario: Record<string, { tp: number; fp: number; tn: number; fn: number; aiCalls: number }>;
  missedFrames: string[];
  falsePositiveFrames: string[];
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

async function evaluatePredictor(
  predictor: Predictor,
  frames: BenchmarkFrame[],
): Promise<PredictorMetrics> {
  if (predictor.init) {
    await predictor.init();
  }

  let currentScenario = "";
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  let aiCalls = 0;
  let apiInputTokensUsed = 0;
  const latencies: number[] = [];
  const fpByCategory: Record<string, number> = {};
  const fnByCategory: Record<string, number> = {};
  const byScenario: Record<string, { tp: number; fp: number; tn: number; fn: number; aiCalls: number }> = {};
  const missedFrames: string[] = [];
  const falsePositiveFrames: string[] = [];
  const predictions: FramePrediction[] = [];

  for (const frame of frames) {
    if (frame.scenario !== currentScenario) {
      currentScenario = frame.scenario;
      predictor.resetScenario();
    }

    const s = (byScenario[frame.scenario] ??= { tp: 0, fp: 0, tn: 0, fn: 0, aiCalls: 0 });
    const pred = await predictor.predict(frame);
    predictions.push(pred);
    latencies.push(pred.latencyMs);
    if (pred.usedAi) {
      aiCalls++;
      s.aiCalls++;
    }
    if (pred.apiInputTokens) apiInputTokensUsed += pred.apiInputTokens;

    if (frame.shouldCapture && pred.predictedCapture) {
      tp++;
      s.tp++;
    } else if (!frame.shouldCapture && pred.predictedCapture) {
      fp++;
      s.fp++;
      fpByCategory[frame.category] = (fpByCategory[frame.category] ?? 0) + 1;
      falsePositiveFrames.push(`${frame.id} (${frame.category}: ${pred.reason})`);
    } else if (!frame.shouldCapture && !pred.predictedCapture) {
      tn++;
      s.tn++;
    } else {
      fn++;
      s.fn++;
      fnByCategory[frame.category] = (fnByCategory[frame.category] ?? 0) + 1;
      missedFrames.push(`${frame.id} (${frame.category}: ${pred.reason})`);
    }
  }

  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const fpr = fp + tn > 0 ? fp / (fp + tn) : 0;
  const totalLatencyMs = latencies.reduce((a, b) => a + b, 0);
  const meanLatencyMs = totalLatencyMs / Math.max(1, latencies.length);
  const p95LatencyMs = percentile(latencies, 95);
  const capturedCount = tp + fp;

  return {
    name: predictor.name,
    label: predictor.label,
    modelFootprintMb: predictor.modelFootprintMb,
    tp,
    fp,
    tn,
    fn,
    precision,
    recall,
    f1,
    fpr,
    capturedCount,
    geminiChatTokensUsed: capturedCount * TOKENS_PER_VIDEO_FRAME,
    apiInputTokensUsed,
    apiCostUsd: (apiInputTokensUsed / 1_000_000) * DECISION_USD_PER_1M_INPUT_TOKENS,
    meanLatencyMs,
    p95LatencyMs,
    totalLatencyMs,
    aiCalls,
    aiCallRate: aiCalls / Math.max(1, frames.length),
    fpByCategory,
    fnByCategory,
    byScenario,
    missedFrames,
    falsePositiveFrames,
  };
}

function pct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

interface ParsedArgs {
  only: Set<string> | null;
  force: boolean;
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const onlyList: string[] = [];
  let force = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--force") {
      force = true;
    } else if (arg === "--only") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--only requires a comma-separated list of strategy names.");
      }
      i++;
      onlyList.push(
        ...next
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (arg.startsWith("--only=")) {
      onlyList.push(
        ...arg
          .slice("--only=".length)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    }
  }
  return {
    only: onlyList.length > 0 ? new Set(onlyList) : null,
    force,
  };
}

interface CachedBenchmarkFile {
  generatedAt: string;
  dataset: {
    totalFrames: number;
    importantFrames: number;
    noiseFrames: number;
    scenarios: string[];
  };
  results: PredictorMetrics[];
}

async function main() {
  const { only, force } = parseCliArgs(process.argv.slice(2));
  const outPath = resolve(import.meta.dir, "../results.json");

  console.log("=== Video Moments Prediction Benchmark ===");
  console.log("Generating realistic 640x360 synthetic video timeline dataset...");
  const frames = await generateBenchmarkDataset();
  const positives = frames.filter((f) => f.shouldCapture).length;
  const negatives = frames.length - positives;
  const scenarios = Array.from(new Set(frames.map((f) => f.scenario)));
  console.log(
    `Dataset ready: ${frames.length} frames (${positives} important moments, ${negatives} unimportant/noise frames)\n`,
  );

  const googleApiKey = loadGoogleApiKey();
  const predictors: Predictor[] = [
    createCurrentRulePredictor(),
    createCurrentLocalOnlyPredictor(),
    createImprovedRulePredictor(),
    createAiVisionEmbedPredictor(),
    createAiClipZeroShotPredictor(),
    createHybridPredictor(),
    ...(googleApiKey
      ? [
          createGeminiDecision2Predictor(googleApiKey),
          createHybridDecision2Predictor(googleApiKey),
          createCurrentProductionDecisionPredictor(
            googleApiKey,
            DEFAULT_DECISION_MODEL,
            "current-prod-d2",
            `Current Prod (${DEFAULT_DECISION_MODEL} + Uniform Gate + Checked Cache)`,
          ),
          createCurrentProductionDecisionPredictor(
            googleApiKey,
            "gemini-decision-1",
            "current-prod-d1",
            "Current Prod (gemini-decision-1 + Uniform Gate + Checked Cache)",
          ),
        ]
      : []),
  ];

  if (!googleApiKey) {
    console.warn("Warning: GOOGLE_AI_API_KEY not found in .env — skipping Gemini Decision 2.");
  }

  if (only) {
    const knownNames = new Set(predictors.map((p) => p.name));
    const unknown = Array.from(only).filter((name) => !knownNames.has(name));
    if (unknown.length > 0) {
      throw new Error(
        `Unknown strategy name(s) in --only: ${unknown.join(", ")}. Known: ${Array.from(knownNames).join(", ")}`,
      );
    }
  }

  const cachedByName = new Map<string, PredictorMetrics>();
  if (only && !force && existsSync(outPath)) {
    const cached = JSON.parse(readFileSync(outPath, "utf8")) as CachedBenchmarkFile;
    const datasetMatches =
      cached.dataset?.totalFrames === frames.length &&
      cached.dataset?.importantFrames === positives &&
      JSON.stringify(cached.dataset?.scenarios) === JSON.stringify(scenarios);
    if (datasetMatches && Array.isArray(cached.results)) {
      for (const entry of cached.results) {
        cachedByName.set(entry.name, entry);
      }
      console.log(
        `Cache loaded from ${outPath} (${cachedByName.size} strategies; generated ${cached.generatedAt}).\n`,
      );
    } else {
      console.warn("Cached results.json dataset mismatch — ignoring cache.\n");
    }
  }

  const results: PredictorMetrics[] = [];
  for (const predictor of predictors) {
    const shouldRun =
      force || !only || only.has(predictor.name) || !cachedByName.has(predictor.name);
    if (!shouldRun) {
      const reused = cachedByName.get(predictor.name)!;
      console.log(`Reusing cached result: ${predictor.name} (${reused.label})`);
      results.push(reused);
      continue;
    }
    console.log(`Running: ${predictor.label}...`);
    const metrics = await evaluatePredictor(predictor, frames);
    results.push(metrics);
  }

  console.log("\n==================== SUMMARY TABLE ====================\n");
  const tableRows = results.map((r) => ({
    Strategy: r.name,
    Precision: pct(r.precision),
    Recall: pct(r.recall),
    F1: pct(r.f1),
    FPR: pct(r.fpr),
    "TP/FP/FN": `${r.tp}/${r.fp}/${r.fn}`,
    "Mean ms": r.meanLatencyMs.toFixed(1),
    "P95 ms": r.p95LatencyMs.toFixed(1),
    "AI Calls": `${r.aiCalls}/${frames.length}`,
    "API Tok": r.apiInputTokensUsed,
    "Chat Tok": r.geminiChatTokensUsed,
    "API Cost": r.apiCostUsd > 0 ? `$${r.apiCostUsd.toFixed(5)}` : "$0",
    "Model MB": r.modelFootprintMb,
  }));
  console.table(tableRows);

  console.log("\n==================== ERROR BREAKDOWN ====================\n");
  for (const r of results) {
    console.log(`--- ${r.label} ---`);
    console.log(
      `  False Positives (${r.fp}): ${
        r.falsePositiveFrames.length > 0 ? r.falsePositiveFrames.join(" | ") : "None"
      }`,
    );
    console.log(
      `  Missed Important (${r.fn}): ${
        r.missedFrames.length > 0 ? r.missedFrames.join(" | ") : "None"
      }`,
    );
  }

  writeFileSync(
    outPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        dataset: {
          totalFrames: frames.length,
          importantFrames: positives,
          noiseFrames: negatives,
          scenarios,
        },
        results,
      },
      null,
      2,
    ),
  );
  console.log(`\nSaved full benchmark results to: ${outPath}`);
}

main().catch((err) => {
  console.error("Benchmark failed:", err);
  process.exit(1);
});
