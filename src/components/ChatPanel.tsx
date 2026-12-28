"use client";

import React, { useState, useRef, useEffect, useMemo } from "react";
import { useAppDispatch, useAppSelector } from "../lib/store/storeHooks";
import {
  askGeminiStream,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_THINKING_LEVEL,
  GEMINI_MODELS,
  SYSTEM_PROMPT_PREFIX,
} from "../lib/services/gemini";
import { db, Transcript, VideoFrame } from "../lib/services/db";
import {
  DEFAULT_VIDEO_CONTEXT_RATIO,
  getMaxContextFrames,
  selectContextFrames,
  TOKENS_PER_VIDEO_FRAME,
  VIDEO_CONTEXT_RATIOS,
} from "../lib/services/videoCapture";
import { formatMsToTime } from "../lib/utils/transcriptUtils";
import {
  appendChatMessage,
  clearChatHistory,
  setLoading,
} from "../lib/store/slices/chatContextSlice";

import Button from "./atoms/Button";
import Input from "./atoms/Input";
import ChatMessage from "./molecules/ChatMessage";
import TokenMeter from "./atoms/TokenMeter";
import WarningBanner from "./atoms/WarningBanner";
import { estimateSrtLength, generateSrtContent } from "@/lib/utils/exportUtils";

type ChatTurn = { role: "user" | "assistant"; content: string };

interface PastedImage {
  id: string;
  dataUrl: string;
}

const MAX_PASTED_IMAGES = 5;

// Smart FIFO: drop the oldest transcript segments (whole speaker turns), then the oldest chat
// messages, until the prompt fits under the token limit. Only affects the prompt, never stored data.
export function fitToTokenLimit(
  transcripts: Transcript[],
  chatHistory: ChatTurn[],
  question: string,
  tokenLimit: number,
  extraTokens: number = 0,
) {
  const tokensFor = (t: number, c: number) => {
    const chatLen =
      chatHistory.slice(c).reduce((acc, msg) => acc + msg.content.length, 0) +
      Math.max(0, chatHistory.length - c - 1);
    const totalChars =
      SYSTEM_PROMPT_PREFIX.length +
      estimateSrtLength(transcripts.slice(t)) +
      1 +
      chatLen +
      1 +
      question.length;
    return Math.ceil(totalChars / 4) + extraTokens;
  };
  // Smallest index in [0, n] that satisfies fits() (fits is monotonic: dropping more never grows the prompt)
  const firstFit = (n: number, fits: (i: number) => boolean) => {
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (fits(mid)) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  };

  const t = firstFit(transcripts.length, (i) => tokensFor(i, 0) < tokenLimit);
  let c =
    tokensFor(t, 0) < tokenLimit
      ? 0
      : firstFit(
          chatHistory.length,
          (i) => tokensFor(transcripts.length, i) < tokenLimit,
        );
  // Gemini requires multi-turn history to start with a user turn, never an orphan assistant reply
  while (c < chatHistory.length && chatHistory[c].role === "assistant") {
    c++;
  }
  return {
    transcripts: transcripts.slice(t),
    chatHistory: chatHistory.slice(c),
  };
}

interface ChatPanelProps {
  pinnedFrame?: VideoFrame | null;
  onClearPinnedFrame?: () => void;
}

export default function ChatPanel({
  pinnedFrame = null,
  onClearPinnedFrame,
}: ChatPanelProps) {
  const dispatch = useAppDispatch();

  const activeSession = useAppSelector(
    (state) => state.persistence.activeSession,
  );
  const videoFrames = useAppSelector((state) => state.persistence.videoFrames);
  const transcripts = useAppSelector(
    (state) => state.transcription.transcripts,
  );

  const chatHistory = useAppSelector((state) => state.chatContext.chatHistory);
  const isLoading = useAppSelector((state) => state.chatContext.isLoading);
  const config = useAppSelector((state) => state.config);

  const [question, setQuestion] = useState("");
  const [streamedResponse, setStreamedResponse] = useState("");
  const [includeVideoContext, setIncludeVideoContext] = useState(true);
  const [videoContextRatio, setVideoContextRatio] = useState<number>(
    DEFAULT_VIDEO_CONTEXT_RATIO,
  );
  const [pastedImages, setPastedImages] = useState<PastedImage[]>([]);
  const containerRef = useRef<HTMLDivElement>(null);

  // Auto-scroll chat history
  useEffect(() => {
    const el = containerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [chatHistory, streamedResponse, isLoading]);

  const transcriptsCharLength = useMemo(
    () => estimateSrtLength(transcripts),
    [transcripts],
  );
  const chatHistoryCharLength = useMemo(
    () =>
      chatHistory.reduce((acc, msg) => acc + msg.content.length, 0) +
      Math.max(0, chatHistory.length - 1),
    [chatHistory],
  );

  const maxContextFrames = useMemo(
    () => getMaxContextFrames(videoFrames.length, videoContextRatio),
    [videoFrames.length, videoContextRatio],
  );

  const contextFrames = useMemo(() => {
    const base =
      includeVideoContext && videoFrames.length > 0
        ? selectContextFrames(videoFrames, maxContextFrames)
        : [];
    if (pinnedFrame && !base.some((f) => f.id === pinnedFrame.id)) {
      return [...base, pinnedFrame].sort((a, b) => a.timestamp - b.timestamp);
    }
    return base;
  }, [includeVideoContext, videoFrames, maxContextFrames, pinnedFrame]);

  const imageTokens =
    (contextFrames.length + pastedImages.length) * TOKENS_PER_VIDEO_FRAME;

  const tokenLimit =
    GEMINI_MODELS[config.aiModel] ?? GEMINI_MODELS[DEFAULT_GEMINI_MODEL];
  const totalChars =
    SYSTEM_PROMPT_PREFIX.length +
    transcriptsCharLength +
    1 +
    chatHistoryCharLength +
    1 +
    question.length;
  const tokenCount = Math.ceil(totalChars / 4) + imageTokens;
  const tokenPct = (tokenCount / tokenLimit) * 100;
  const tokenLimitExceeded = tokenPct >= 85;
  const tokenLimitTruncated = tokenPct >= 100;

  const abortControllerRef = useRef<AbortController | null>(null);
  const activeSessionIdRef = useRef<string | undefined>(activeSession?.id);
  const clearGenRef = useRef(0);

  // Sync ref, clear transient pasted images, and abort in-flight stream when switching sessions
  useEffect(() => {
    activeSessionIdRef.current = activeSession?.id;
    Promise.resolve().then(() => setPastedImages([]));
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
    };
  }, [activeSession?.id]);

  const handleCancel = () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const clipboard = e.clipboardData;
    if (!clipboard) return;

    const imageFiles: File[] = [];
    if (clipboard.items && clipboard.items.length > 0) {
      for (const item of Array.from(clipboard.items)) {
        if (item.kind === "file" && item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) imageFiles.push(file);
        }
      }
    }
    if (
      imageFiles.length === 0 &&
      clipboard.files &&
      clipboard.files.length > 0
    ) {
      for (const file of Array.from(clipboard.files)) {
        if (file.type.startsWith("image/")) {
          imageFiles.push(file);
        }
      }
    }
    if (imageFiles.length === 0) return;

    e.preventDefault();
    const remaining = Math.max(0, MAX_PASTED_IMAGES - pastedImages.length);
    const toRead = imageFiles.slice(0, remaining);
    for (const file of toRead) {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result !== "string") return;
        const dataUrl = reader.result;
        setPastedImages((prev) =>
          prev.length >= MAX_PASTED_IMAGES
            ? prev
            : [...prev, { id: crypto.randomUUID(), dataUrl }],
        );
      };
      reader.readAsDataURL(file);
    }
  };

  const handleAsk = async (queryText: string) => {
    const trimmed = queryText.trim();
    if (!trimmed && pastedImages.length === 0) return;
    if (!activeSession) {
      alert("No active session loaded.");
      return;
    }
    if (!config.googleApiKey) {
      alert("Please configure your Google AI API Key in Settings first.");
      return;
    }

    const sessionId = activeSession.id;
    const clearGen = clearGenRef.current;
    const controller = new AbortController();
    abortControllerRef.current = controller;

    const framesToSend = contextFrames;
    const imagesToSend = pastedImages.map((img) => img.dataUrl);
    const displayText = trimmed || "Please analyze the attached image(s).";

    setQuestion("");
    setPastedImages([]);
    onClearPinnedFrame?.();
    dispatch(
      appendChatMessage({
        role: "user",
        content: displayText,
        ...(imagesToSend.length > 0 ? { images: imagesToSend } : {}),
      }),
    );
    dispatch(setLoading(true));
    setStreamedResponse("");

    // Compile active transcripts context (oldest turns dropped if over the token limit)
    const fitted = fitToTokenLimit(
      transcripts,
      chatHistory,
      displayText,
      tokenLimit,
      (framesToSend.length + imagesToSend.length) * TOKENS_PER_VIDEO_FRAME,
    );
    const contextText =
      generateSrtContent(fitted.transcripts) ||
      "No transcription records available yet.";

    let currentResponse = "";
    try {
      const result = await askGeminiStream(
        {
          apiKey: config.googleApiKey,
          model: config.aiModel,
          thinkingLevel:
            config.aiThinkingLevel ?? DEFAULT_GEMINI_THINKING_LEVEL,
          context: contextText,
          chatHistory: fitted.chatHistory,
          question: displayText,
          videoFrames:
            framesToSend.length > 0
              ? framesToSend.map((f) => ({
                  timestampMs: f.timestamp,
                  dataUrl: f.dataUrl,
                }))
              : undefined,
          attachedImages: imagesToSend.length > 0 ? imagesToSend : undefined,
          signal: controller.signal,
        },
        (chunk) => {
          currentResponse += chunk;
          if (
            activeSessionIdRef.current === sessionId &&
            clearGenRef.current === clearGen
          ) {
            setStreamedResponse(currentResponse);
          }
        },
      );

      if (clearGenRef.current !== clearGen) return;
      if (activeSessionIdRef.current === sessionId) {
        dispatch(appendChatMessage({ role: "assistant", content: result }));
      }
      await db.saveChatPair({
        id: crypto.randomUUID(),
        sessionId,
        question: displayText,
        answer: result,
        timestamp: new Date(),
        ...(imagesToSend.length > 0 ? { images: imagesToSend } : {}),
      });
    } catch (error: unknown) {
      if (clearGenRef.current !== clearGen) return;
      const isAborted =
        (error instanceof Error &&
          (error.name === "AbortError" || error.message.includes("Aborted"))) ||
        controller.signal.aborted;

      const isSameSession = activeSessionIdRef.current === sessionId;
      if (isAborted) {
        if (currentResponse.trim()) {
          const chat = {
            id: crypto.randomUUID(),
            sessionId,
            question: displayText,
            answer: `${currentResponse} *(Chat cancelled)*`,
            timestamp: new Date(),
            ...(imagesToSend.length > 0 ? { images: imagesToSend } : {}),
          };
          if (isSameSession) {
            dispatch(
              appendChatMessage({ role: "assistant", content: chat.answer }),
            );
          }
          await db.saveChatPair(chat);
        } else if (isSameSession) {
          dispatch(
            appendChatMessage({
              role: "assistant",
              content: "*(Chat cancelled)*",
            }),
          );
        }
      } else {
        console.error("Gemini Chat Error:", error);
        const errMsg = error instanceof Error ? error.message : String(error);
        if (isSameSession) {
          dispatch(
            appendChatMessage({
              role: "assistant",
              content: `Error: Failed to process query. ${errMsg}`,
            }),
          );
        }
      }
    } finally {
      if (
        abortControllerRef.current === controller ||
        abortControllerRef.current === null
      ) {
        setStreamedResponse("");
        dispatch(setLoading(false));
        abortControllerRef.current = null;
      }
    }
  };

  const handleClear = async () => {
    clearGenRef.current++;
    handleCancel();
    setStreamedResponse("");
    setPastedImages([]);
    dispatch(setLoading(false));
    dispatch(clearChatHistory());
    if (activeSession) {
      await db.clearChatPairs(activeSession.id);
    }
  };

  const suggestionPrompts = [
    "Summarize",
    "What are the main action items?",
    ...(videoFrames.length > 0 ? ["Explain what was shown in the video"] : []),
  ];

  if (!activeSession) {
    return (
      <div className="w-full min-w-0 flex-1 h-full flex flex-col bg-neutral-900 lg:border-l border-white/10 text-white justify-center items-center p-8 text-neutral-500">
        <span className="text-4xl mb-3">🤖</span>
        <h3 className="font-bold text-lg text-neutral-400">Ready to chat</h3>
        <p className="text-neutral-500 text-sm max-w-sm mt-1 text-center">
          Select a session from the session list to begin asking questions.
        </p>
      </div>
    );
  }

  const canSend = Boolean(question.trim() || pastedImages.length > 0);

  return (
    <div className="w-full min-w-0 h-full bg-neutral-950 lg:border-l border-white/10 flex flex-col text-white">
      {/* Header: Token Load + Clear */}
      <div className="px-6 pt-5 pb-4 border-b border-white/10 flex flex-row items-center gap-3">
        <TokenMeter tokenCount={tokenCount} tokenLimit={tokenLimit} />
        {chatHistory.length > 0 && (
          <Button onClick={handleClear} variant="clear" size="none">
            Clear
          </Button>
        )}
      </div>

      {/* Video Context Bar */}
      {videoFrames.length > 0 && (
        <div
          aria-label="Video context"
          className="px-6 py-2.5 border-b border-white/10 bg-neutral-900/50 flex items-center justify-between gap-3"
        >
          <button
            type="button"
            aria-pressed={includeVideoContext}
            onClick={() => setIncludeVideoContext((prev) => !prev)}
            className={`flex items-center gap-2 text-xs font-semibold px-2.5 py-1 rounded-lg border transition-colors cursor-pointer ${
              includeVideoContext
                ? "bg-violet-600/20 border-violet-500/40 text-violet-200 hover:bg-violet-600/30"
                : "bg-neutral-900 border-white/10 text-neutral-400 hover:text-white"
            }`}
          >
            <span>🎬</span>
            <span>Video Context</span>
            <span className="text-[0.625rem] px-1.5 py-0.5 rounded-full bg-black/30 font-mono">
              {includeVideoContext
                ? maxContextFrames < videoFrames.length
                  ? `${maxContextFrames} / ${videoFrames.length} frames`
                  : `${videoFrames.length} ${videoFrames.length === 1 ? "frame" : "frames"}`
                : "Off"}
            </span>
          </button>
          {includeVideoContext ? (
            <select
              aria-label="Video context frame ratio"
              value={videoContextRatio}
              onChange={(e) => setVideoContextRatio(Number(e.target.value))}
              className="bg-neutral-900 border border-white/10 rounded-md px-2 py-1 text-[0.6875rem] text-neutral-200 focus:outline-none focus:border-violet-500 cursor-pointer shrink-0"
            >
              {VIDEO_CONTEXT_RATIOS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          ) : (
            <span className="text-[0.6875rem] text-neutral-500 truncate">
              Excluded
            </span>
          )}
        </div>
      )}

      {/* Warnings & Notices */}
      {tokenLimitTruncated && (
        <WarningBanner type="error">
          <strong>Context Window Full:</strong> Exceeded 100% capacity. The
          oldest speaker turns are left out of the AI context (your saved
          transcript is untouched).
        </WarningBanner>
      )}
      {!tokenLimitTruncated && tokenLimitExceeded && (
        <WarningBanner type="warning">
          <strong>Warning:</strong> Active token volume has passed 85% threshold
          constraints. Truncation is imminent.
        </WarningBanner>
      )}

      {/* History */}
      <div
        ref={containerRef}
        className="flex-1 overflow-y-auto p-6 flex flex-col gap-4"
      >
        {chatHistory.length === 0 && !isLoading && (
          <div className="flex-1 flex flex-col items-center justify-center text-center p-4 text-neutral-500 my-auto">
            <span className="text-3xl mb-2">🤖</span>
            <p className="text-sm font-semibold text-neutral-400">
              Ask questions about this transcript
            </p>
            <p className="text-xs text-neutral-500 mt-1 max-w-xs">
              AI will reference the full transcript as context.
            </p>

            {/* Suggestions */}
            <div className="mt-6 flex flex-col gap-2 w-full">
              {suggestionPrompts.map((prompt, i) => (
                <Button
                  key={i}
                  onClick={() => handleAsk(prompt)}
                  disabled={!activeSession}
                  variant="secondary"
                  size="none"
                  className="!text-left !justify-start !font-normal !w-full !p-3 !rounded-lg text-sm bg-neutral-900 border border-white/5 hover:border-violet-500/40 hover:bg-neutral-900/80"
                >
                  {prompt}
                </Button>
              ))}
            </div>
          </div>
        )}

        {/* Message sequence */}
        {chatHistory.map((msg, i) => (
          <ChatMessage
            key={i}
            role={msg.role}
            content={msg.content}
            images={msg.images}
          />
        ))}

        {/* Streaming text container */}
        {isLoading && streamedResponse && (
          <ChatMessage
            role="assistant"
            content={streamedResponse}
            isStreaming
          />
        )}

        {/* Loading skeleton */}
        {isLoading && !streamedResponse && <ChatMessage isSkeleton />}
      </div>

      {/* Input */}
      <div className="p-4 border-t border-white/10 bg-neutral-950 flex flex-col gap-2">
        {(pinnedFrame || pastedImages.length > 0) && (
          <div className="flex flex-col gap-2">
            {pinnedFrame && (
              <div className="flex items-center gap-2.5 p-2 rounded-lg bg-neutral-900 border border-violet-500/30">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={pinnedFrame.dataUrl}
                  alt={`Pinned frame at ${formatMsToTime(pinnedFrame.timestamp)}`}
                  className="w-14 aspect-video object-cover rounded border border-white/10 shrink-0"
                />
                <span className="text-xs text-violet-200 font-medium truncate flex-1">
                  Pinned frame @ {formatMsToTime(pinnedFrame.timestamp)}
                </span>
                <button
                  type="button"
                  onClick={() => onClearPinnedFrame?.()}
                  aria-label="Remove pinned frame"
                  className="text-neutral-400 hover:text-white text-xs px-1.5 py-0.5 rounded hover:bg-white/10 cursor-pointer"
                >
                  ✕
                </button>
              </div>
            )}
            {pastedImages.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {pastedImages.map((img) => (
                  <div
                    key={img.id}
                    className="relative w-16 h-12 rounded-lg overflow-hidden border border-violet-500/40 bg-neutral-900 shrink-0"
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={img.dataUrl}
                      alt="Pasted attachment"
                      className="w-full h-full object-cover"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        setPastedImages((prev) =>
                          prev.filter((item) => item.id !== img.id),
                        )
                      }
                      aria-label="Remove attached image"
                      className="absolute top-0.5 right-0.5 w-4 h-4 rounded-full bg-black/80 hover:bg-red-600 text-white text-[0.5625rem] flex items-center justify-center cursor-pointer"
                    >
                      ✕
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (isLoading) {
              handleCancel();
            } else {
              handleAsk(question);
            }
          }}
          className="flex items-center gap-2"
        >
          <Input
            type="text"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            onPaste={handlePaste}
            disabled={!activeSession || isLoading}
            variant="dark"
            className="!px-4 !py-3 !text-sm flex-1"
            placeholder={
              isLoading ? "Generating response..." : "Type your question..."
            }
          />
          {isLoading ? (
            <Button
              type="button"
              onClick={handleCancel}
              variant="danger"
              size="none"
              className="!p-3 !rounded-lg shrink-0"
            >
              Cancel
            </Button>
          ) : (
            <Button
              type="submit"
              disabled={!activeSession || !canSend}
              variant="primary"
              size="none"
              className="!p-3 !rounded-lg shrink-0"
            >
              Send
            </Button>
          )}
        </form>
      </div>
    </div>
  );
}
