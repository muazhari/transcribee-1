import {
  ChatGoogleGenerativeAI,
  type GoogleGenerativeAIChatInput,
} from "@langchain/google-genai";
import { GoogleClassifier } from "@langchain/google";
import {
  SystemMessage,
  HumanMessage,
  AIMessage,
} from "@langchain/core/messages";
import { formatMsToTime } from "../utils/transcriptUtils";

type ThinkingLevel = NonNullable<
  GoogleGenerativeAIChatInput["thinkingConfig"]
>["thinkingLevel"];

export const SYSTEM_PROMPT_PREFIX =
  "You are an AI Assistant answering queries based on the following real-time text and media:\n\n";

export const DEFAULT_GEMINI_MODEL = "gemini-helium";
export const DEFAULT_GEMINI_THINKING_LEVEL = "low";

export const GEMINI_MODELS: Record<string, number> = {
  "gemini-4-neon": 1_000_000,
  "gemini-4-carbon": 1_000_000,
  "gemini-helium": 1_000_000,
  "gemini-4-hydrogen": 1_000_000,
  "gemini-3.5-flash-lite": 1_000_000,
};

export const GEMINI_MODEL_OPTIONS = Object.keys(GEMINI_MODELS);

export const GEMINI_THINKING_LEVELS = ["low", "medium", "high"];

export const DEFAULT_DECISION_MODEL = "gemini-decision-2";
export const GEMINI_DECISION_MODEL_OPTIONS = [
  "gemini-decision-2",
  "gemini-decision-1",
];

export interface VideoMomentDecisionInput {
  apiKey: string;
  model: string;
  currentFrameDataUrl: string;
  previousFrameDataUrls: string[];
  source?: "screen" | "camera";
  recentTranscript?: string;
  signal?: AbortSignal;
}

export interface VideoMomentDecisionResult {
  shouldCapture: boolean;
  isImportantProb: number;
  isNewProb: number;
}

export interface GeminiVideoFrameInput {
  timestampMs: number;
  dataUrl: string;
}

export interface GeminiQueryConfig {
  apiKey: string;
  model: string;
  thinkingLevel?: string;
  context: string;
  chatHistory: {
    role: "user" | "assistant";
    content: string;
    images?: string[];
  }[];
  question: string;
  videoFrames?: GeminiVideoFrameInput[];
  attachedImages?: string[];
  signal?: AbortSignal;
}

type MessageContentBlock =
  | { type: "text"; text: string }
  | { type: "media"; mimeType: string; data: string };

export function parseDataUrl(
  dataUrl: string,
  fallbackMime: string,
): { mimeType: string; data: string } | null {
  const commaIdx = dataUrl.indexOf(",");
  if (commaIdx === -1) return null;
  const meta = dataUrl.slice(0, commaIdx);
  const data = dataUrl.slice(commaIdx + 1);
  if (!meta.startsWith("data:") || !data) return null;
  const mimeType = meta.replace(/^data:/, "").split(";")[0] || fallbackMime;
  return { mimeType, data };
}

function appendAttachedImages(
  blocks: MessageContentBlock[],
  images: string[],
) {
  for (const dataUrl of images) {
    const parsed = parseDataUrl(dataUrl, "image/png");
    if (!parsed) continue;
    blocks.push(
      { type: "text", text: "[Attached image]" },
      { type: "media", mimeType: parsed.mimeType, data: parsed.data },
    );
  }
}

export async function askGeminiStream(
  config: GeminiQueryConfig,
  onChunk: (chunk: string) => void,
): Promise<string> {
  const activeSignal = config.signal;
  const modelName = config.model;
  const thinkingLevel = config.thinkingLevel?.trim().toUpperCase();

  // Initialize the Gemini chat model via LangChain
  const model = new ChatGoogleGenerativeAI({
    model: modelName,
    apiKey: config.apiKey,
    temperature: 1,
    ...(thinkingLevel
      ? {
          thinkingConfig: {
            thinkingLevel: thinkingLevel as ThinkingLevel,
          },
        }
      : {}),
  });

  // Build final user message (multimodal when video frames or attached images are present)
  let userMessage: HumanMessage;
  const hasVideoFrames = Boolean(
    config.videoFrames && config.videoFrames.length > 0,
  );
  const hasAttachedImages = Boolean(
    config.attachedImages && config.attachedImages.length > 0,
  );
  if (hasVideoFrames || hasAttachedImages) {
    const contentBlocks: MessageContentBlock[] = [];

    if (hasVideoFrames) {
      contentBlocks.push({
        type: "text",
        text: "Timestamped video frames from this session (aligned with the transcript timestamps):",
      });
      for (const frame of config.videoFrames!) {
        const parsed = parseDataUrl(frame.dataUrl, "image/jpeg");
        if (!parsed) continue;
        contentBlocks.push(
          {
            type: "text",
            text: `[Video frame at ${formatMsToTime(frame.timestampMs)}]`,
          },
          {
            type: "media",
            mimeType: parsed.mimeType,
            data: parsed.data,
          },
        );
      }
    }

    if (hasAttachedImages) {
      appendAttachedImages(contentBlocks, config.attachedImages!);
    }

    contentBlocks.push({
      type: "text",
      text: config.question || "Please analyze the attached image(s).",
    });
    userMessage = new HumanMessage({ content: contentBlocks });
  } else {
    userMessage = new HumanMessage(config.question);
  }

  // Compile prompt message sequence (preserve attached images on earlier user turns)
  const messages = [
    new SystemMessage(`${SYSTEM_PROMPT_PREFIX}${config.context}`),
    ...config.chatHistory.map((msg) => {
      if (msg.role === "assistant") {
        return new AIMessage(msg.content);
      }
      if (msg.images && msg.images.length > 0) {
        const contentBlocks: MessageContentBlock[] = [];
        appendAttachedImages(contentBlocks, msg.images);
        if (contentBlocks.length > 0) {
          contentBlocks.push({ type: "text", text: msg.content });
          return new HumanMessage({ content: contentBlocks });
        }
      }
      return new HumanMessage(msg.content);
    }),
    userMessage,
  ];

  // Stream responses using LangChain stream method
  const stream = await model.stream(messages, { signal: activeSignal });

  let fullResponse = "";
  for await (const chunk of stream) {
    if (activeSignal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const text = chunk.text;
    if (text) {
      fullResponse += text;
      onChunk(text);
    }
  }

  return fullResponse;
}

export async function evaluateVideoMomentDecision(
  input: VideoMomentDecisionInput,
): Promise<VideoMomentDecisionResult> {
  const currentParsed = parseDataUrl(input.currentFrameDataUrl, "image/jpeg");
  if (!currentParsed) {
    throw new Error("Invalid current frame data URL.");
  }

  const sourceLabel =
    input.source === "camera"
      ? "camera feed"
      : input.source === "screen"
        ? "screen capture"
        : "screen or camera capture";

  const state: Array<string | { type: "image"; mime_type: string; data: string }> = [
    `Evaluate whether the CURRENT video frame from a recorded ${sourceLabel} should be saved as a notable visual moment.`,
  ];

  const recentPrevious = input.previousFrameDataUrls.slice(-5);
  if (recentPrevious.length > 0) {
    state.push(
      `Previously captured moments in this session (${recentPrevious.length}):`,
    );
    recentPrevious.forEach((dataUrl, i) => {
      const parsed = parseDataUrl(dataUrl, "image/jpeg");
      if (!parsed) return;
      state.push(`Previous moment #${i + 1}:`, {
        type: "image",
        mime_type: parsed.mimeType,
        data: parsed.data,
      });
    });
  } else {
    state.push("No frames have been captured yet in this session.");
  }

  const transcriptText = input.recentTranscript?.trim();
  state.push(
    transcriptText
      ? `CURRENT candidate frame (speaker just said: "${transcriptText}"):`
      : "CURRENT candidate frame:",
    {
      type: "image",
      mime_type: currentParsed.mimeType,
      data: currentParsed.data,
    },
  );

  const classifier = new GoogleClassifier({
    model: input.model,
    apiKey: input.apiKey,
    mediaResolution: "low",
    maxRetries: 1,
  });

  const result = await classifier.invoke(
    {
      state,
      questions: {
        is_important_content: {
          type: "noul",
          instructions:
            "Is the CURRENT frame a clear, usable visual moment showing meaningful screen or camera activity — such as any app, webpage, document, slide, chart, diagram, code, terminal, design, media, dialog, status change, whiteboard, physical object, product, paper/note, environment, scene, person performing an action, or demonstration? Answer FALSE only for unusable noise: blank or solid-color screens, loading spinners, empty idle desktop/lock screens, covered or pitch-dark camera lenses, or heavily blurred/unreadable mid-transition frames.",
        },
        is_meaningfully_new: {
          type: "noul",
          instructions:
            "If no previous moments exist, answer TRUE. Otherwise, compared to ALL previously captured moments, does the CURRENT frame show a genuinely new visual state, scene, subject, action, or content (such as a new screen/app/page/window, dialog or error appearing, visual status/color change, newly added or updated text/elements, or a new camera scene, object, angle, or notable activity)? Answer FALSE if it is essentially identical to any previous moment, or differs only by tiny camera jitter/compression noise, mouse cursor movement, subtle micro-scroll, or a transient notification popup.",
        },
      },
    },
    { signal: input.signal },
  );

  const isImportantProb = result.nouls.is_important_content?.noul ?? 0;
  const isNewProb = result.nouls.is_meaningfully_new?.noul ?? 0;
  return {
    shouldCapture: isImportantProb >= 0.5 && isNewProb >= 0.5,
    isImportantProb,
    isNewProb,
  };
}
