import {
  ChatGoogleGenerativeAI,
  type GoogleGenerativeAIChatInput,
} from "@langchain/google-genai";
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
  "You are an AI Assistant answering queries based on the following real-time transcript:\n\n";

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

export interface GeminiVideoFrameInput {
  timestampMs: number;
  dataUrl: string;
}

export interface GeminiQueryConfig {
  apiKey: string;
  model: string;
  thinkingLevel?: string;
  context: string;
  chatHistory: { role: "user" | "assistant"; content: string }[];
  question: string;
  videoFrames?: GeminiVideoFrameInput[];
  attachedImages?: string[];
  signal?: AbortSignal;
}

export async function askGeminiStream(
  config: GeminiQueryConfig,
  onChunk: (chunk: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  const activeSignal = signal || config.signal;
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
  const hasVideoFrames = Boolean(config.videoFrames && config.videoFrames.length > 0);
  const hasAttachedImages = Boolean(
    config.attachedImages && config.attachedImages.length > 0,
  );
  if (hasVideoFrames || hasAttachedImages) {
    const contentBlocks: Array<
      | { type: "text"; text: string }
      | { type: "media"; mimeType: string; data: string }
    > = [];

    if (hasVideoFrames) {
      contentBlocks.push({
        type: "text",
        text: "Timestamped video frames from this session (aligned with the transcript timestamps):",
      });
      for (const frame of config.videoFrames!) {
        const commaIdx = frame.dataUrl.indexOf(",");
        if (commaIdx === -1) continue;
        const meta = frame.dataUrl.slice(0, commaIdx);
        const base64 = frame.dataUrl.slice(commaIdx + 1);
        const mimeType =
          meta.replace(/^data:/, "").split(";")[0] || "image/jpeg";
        contentBlocks.push(
          {
            type: "text",
            text: `[Video frame at ${formatMsToTime(frame.timestampMs)}]`,
          },
          {
            type: "media",
            mimeType,
            data: base64,
          },
        );
      }
    }

    if (hasAttachedImages) {
      for (const dataUrl of config.attachedImages!) {
        const commaIdx = dataUrl.indexOf(",");
        if (commaIdx === -1) continue;
        const meta = dataUrl.slice(0, commaIdx);
        const base64 = dataUrl.slice(commaIdx + 1);
        const mimeType =
          meta.replace(/^data:/, "").split(";")[0] || "image/png";
        contentBlocks.push(
          {
            type: "text",
            text: "[Attached image]",
          },
          {
            type: "media",
            mimeType,
            data: base64,
          },
        );
      }
    }

    contentBlocks.push({
      type: "text",
      text: config.question || "Please analyze the attached image(s).",
    });
    userMessage = new HumanMessage({ content: contentBlocks });
  } else {
    userMessage = new HumanMessage(config.question);
  }

  // Compile prompt message sequence
  const messages = [
    new SystemMessage(`${SYSTEM_PROMPT_PREFIX}${config.context}`),
    ...config.chatHistory.map((msg) =>
      msg.role === "assistant"
        ? new AIMessage(msg.content)
        : new HumanMessage(msg.content),
    ),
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
