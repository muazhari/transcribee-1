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
  MAX_CHAT_VIDEO_FRAMES,
  selectContextFrames,
  TOKENS_PER_VIDEO_FRAME,
} from "../lib/services/screenVideo";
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
import {
  estimateSrtLength,
  generateSrtContent,
} from "@/lib/utils/exportUtils";

type ChatTurn = { role: "user" | "assistant"; content: string };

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
      chatHistory
        .slice(c)
        .reduce((acc, msg) => acc + msg.content.length, 0) +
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
  const [includeScreenContext, setIncludeScreenContext] = useState(true);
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

  const contextFrames = useMemo(() => {
    const base =
      includeScreenContext && videoFrames.length > 0
        ? selectContextFrames(videoFrames, MAX_CHAT_VIDEO_FRAMES)
        : [];
    if (pinnedFrame && !base.some((f) => f.id === pinnedFrame.id)) {
      return [...base, pinnedFrame].sort((a, b) => a.timestamp - b.timestamp);
    }
    return base;
  }, [includeScreenContext, videoFrames, pinnedFrame]);

  const videoFrameTokens = contextFrames.length * TOKENS_PER_VIDEO_FRAME;

  const tokenLimit =
    GEMINI_MODELS[config.aiModel] ?? GEMINI_MODELS[DEFAULT_GEMINI_MODEL];
  const totalChars =
    SYSTEM_PROMPT_PREFIX.length +
    transcriptsCharLength +
    1 +
    chatHistoryCharLength +
    1 +
    question.length;
  const tokenCount = Math.ceil(totalChars / 4) + videoFrameTokens;
  const tokenPct = (tokenCount / tokenLimit) * 100;
  const tokenLimitExceeded = tokenPct >= 85;
  const tokenLimitTruncated = tokenPct >= 100;

  const abortControllerRef = useRef<AbortController | null>(null);
  const activeSessionIdRef = useRef<string | undefined>(activeSession?.id);
  const clearGenRef = useRef(0);

  // Sync ref and abort in-flight stream when switching sessions or unmounting
  useEffect(() => {
    activeSessionIdRef.current = activeSession?.id;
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

  const handleAsk = async (queryText: string) => {
    if (!queryText.trim()) return;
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
    setQuestion("");
    onClearPinnedFrame?.();
    dispatch(appendChatMessage({ role: "user", content: queryText }));
    dispatch(setLoading(true));
    setStreamedResponse("");

    // Compile active transcripts context (oldest turns dropped if over the token limit)
    const fitted = fitToTokenLimit(
      transcripts,
      chatHistory,
      queryText,
      tokenLimit,
      framesToSend.length * TOKENS_PER_VIDEO_FRAME,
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
          thinkingLevel: config.aiThinkingLevel ?? DEFAULT_GEMINI_THINKING_LEVEL,
          context: contextText,
          chatHistory: fitted.chatHistory,
          question: queryText,
          videoFrames:
            framesToSend.length > 0
              ? framesToSend.map((f) => ({
                  timestampMs: f.timestamp,
                  dataUrl: f.dataUrl,
                }))
              : undefined,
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
        controller.signal,
      );

      if (clearGenRef.current !== clearGen) return;
      if (activeSessionIdRef.current === sessionId) {
        dispatch(appendChatMessage({ role: "assistant", content: result }));
      }
      await db.saveChatPair({
        id: crypto.randomUUID(),
        sessionId,
        question: queryText,
        answer: result,
        timestamp: new Date(),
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
            question: queryText,
            answer: `${currentResponse} *(Chat cancelled)*`,
            timestamp: new Date(),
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
    dispatch(setLoading(false));
    dispatch(clearChatHistory());
    if (activeSession) {
      await db.clearChatPairs(activeSession.id);
    }
  };

  const suggestionPrompts = [
    "Summarize this transcript",
    "What are the main action items?",
    "Compare what each speaker said",
    ...(videoFrames.length > 0
      ? ["Explain what was shown on screen"]
      : []),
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

  return (
    <div className="w-full min-w-0 h-full bg-neutral-950 lg:border-l border-white/10 flex flex-col text-white">
      {/* Header */}
      <div className="px-6 pt-5 pb-4 border-b border-white/10 flex flex-row gap-3">
        {/* Token capacity meter */}
        <TokenMeter tokenCount={tokenCount} tokenLimit={tokenLimit} />

        {chatHistory.length > 0 && (
          <Button onClick={handleClear} variant="clear" size="none">
            Clear
          </Button>
        )}
      </div>

      {/* Screen Context Toggle Bar */}
      {videoFrames.length > 0 && (
        <div className="px-6 py-2 border-b border-white/10 bg-neutral-900/50 flex items-center justify-between gap-2">
          <button
            type="button"
            aria-pressed={includeScreenContext}
            onClick={() => setIncludeScreenContext((prev) => !prev)}
            className={`flex items-center gap-2 text-xs font-semibold px-2.5 py-1 rounded-lg border transition-colors cursor-pointer ${
              includeScreenContext
                ? "bg-violet-600/20 border-violet-500/40 text-violet-200 hover:bg-violet-600/30"
                : "bg-neutral-900 border-white/10 text-neutral-400 hover:text-white"
            }`}
          >
            <span>🖥️</span>
            <span>Screen Context</span>
            <span className="text-[0.625rem] px-1.5 py-0.5 rounded-full bg-black/30 font-mono">
              {includeScreenContext
                ? videoFrames.length > MAX_CHAT_VIDEO_FRAMES
                  ? `${Math.min(videoFrames.length, MAX_CHAT_VIDEO_FRAMES)} / ${videoFrames.length} frames`
                  : `${videoFrames.length} ${videoFrames.length === 1 ? "frame" : "frames"}`
                : "Off"}
            </span>
          </button>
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
          <ChatMessage key={i} role={msg.role} content={msg.content} />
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
        {pinnedFrame && (
          <div className="flex items-center gap-2.5 p-2 rounded-lg bg-neutral-900 border border-violet-500/30">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={pinnedFrame.dataUrl}
              alt={`Pinned screen at ${formatMsToTime(pinnedFrame.timestamp)}`}
              className="w-14 aspect-video object-cover rounded border border-white/10 shrink-0"
            />
            <span className="text-xs text-violet-200 font-medium truncate flex-1">
              Pinned screen @ {formatMsToTime(pinnedFrame.timestamp)}
            </span>
            <button
              type="button"
              onClick={() => onClearPinnedFrame?.()}
              aria-label="Remove pinned screen"
              className="text-neutral-400 hover:text-white text-xs px-1.5 py-0.5 rounded hover:bg-white/10 cursor-pointer"
            >
              ✕
            </button>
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
              disabled={!activeSession || !question.trim()}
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
