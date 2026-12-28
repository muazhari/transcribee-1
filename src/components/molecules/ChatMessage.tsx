"use client";

import React, { useState, useRef, useEffect } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import Button from "../atoms/Button";

interface ChatMessageProps {
  role?: "user" | "assistant";
  content?: string;
  images?: string[];
  videoFrameCount?: number;
  isStreaming?: boolean;
  isSkeleton?: boolean;
}

const remarkPlugins = [remarkGfm, remarkMath];
const rehypePlugins = [rehypeKatex];

const markdownComponents = {
  p: (props: React.HTMLAttributes<HTMLParagraphElement>) => (
    <p className="whitespace-pre-wrap" {...props} />
  ),
  a: (props: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a
      target="_blank"
      rel="noopener noreferrer"
      className="underline hover:opacity-80"
      {...props}
    />
  ),
  ul: (props: React.HTMLAttributes<HTMLUListElement>) => (
    <ul className="list-disc list-inside space-y-1" {...props} />
  ),
  ol: (props: React.HTMLAttributes<HTMLOListElement>) => (
    <ol className="list-decimal list-inside space-y-1" {...props} />
  ),
  pre: (props: React.HTMLAttributes<HTMLPreElement>) => (
    <pre
      className="bg-black/40 p-2.5 rounded-lg text-xs font-mono overflow-x-auto border border-white/10 my-2"
      {...props}
    />
  ),
  code: ({ className, ...props }: React.HTMLAttributes<HTMLElement>) =>
    className ? (
      <code className={className} {...props} />
    ) : (
      <code
        className="bg-black/30 px-1.5 py-0.5 rounded text-xs font-mono"
        {...props}
      />
    ),
};

export default function ChatMessage({
  role = "assistant",
  content = "",
  images,
  videoFrameCount,
  isStreaming = false,
  isSkeleton = false,
}: ChatMessageProps) {
  const isAssistant = role === "assistant";
  const [copied, setCopied] = useState(false);
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const timerRef = useRef<NodeJS.Timeout | null>(null);

  const imageCount = images?.length ?? 0;
  const previewSrc =
    previewIndex != null && images && previewIndex < imageCount
      ? images[previewIndex]
      : null;

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  useEffect(() => {
    if (previewSrc == null || previewIndex == null) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPreviewIndex(null);
      } else if (e.key === "ArrowLeft" && previewIndex > 0) {
        setPreviewIndex(previewIndex - 1);
      } else if (e.key === "ArrowRight" && previewIndex < imageCount - 1) {
        setPreviewIndex(previewIndex + 1);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [previewSrc, previewIndex, imageCount]);

  const handleCopy = async () => {
    if (!content) return;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(content);
      } else {
        const textArea = document.createElement("textarea");
        textArea.value = content;
        textArea.style.position = "fixed";
        textArea.style.opacity = "0";
        document.body.appendChild(textArea);
        textArea.select();
        document.execCommand("copy");
        document.body.removeChild(textArea);
      }
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error("Failed to copy message:", err);
    }
  };

  if (isSkeleton) {
    return (
      <div className="flex flex-col gap-2 max-w-[85%] bg-neutral-900 text-neutral-200 self-start rounded-2xl rounded-tl-none p-4 border border-white/5 w-full animate-pulse">
        <div className="w-16 h-2 bg-neutral-800 rounded" />
        <div className="w-full h-3 bg-neutral-800 rounded" />
        <div className="w-3/4 h-3 bg-neutral-800 rounded" />
      </div>
    );
  }

  return (
    <div
      className={`group relative flex flex-col gap-1 max-w-[85%] min-w-0 rounded-2xl p-4 text-sm font-medium leading-relaxed ${
        isAssistant
          ? "bg-neutral-900 text-neutral-200 self-start rounded-tl-none border border-white/5"
          : "bg-gradient-to-tr from-violet-600 to-indigo-600 text-white self-end rounded-tr-none"
      }`}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={`text-xs uppercase tracking-wider font-extrabold ${
              isAssistant && isStreaming
                ? "text-violet-400 animate-pulse"
                : "opacity-60"
            }`}
          >
            {isAssistant ? (isStreaming ? "AI is writing..." : "AI") : "You"}
          </span>
          {videoFrameCount != null && videoFrameCount > 0 && (
            <span
              className="text-[0.625rem] px-1.5 py-0.5 rounded-full bg-black/25 border border-white/15 font-mono text-white/90 whitespace-nowrap"
              title={`${videoFrameCount} video context ${videoFrameCount === 1 ? "frame" : "frames"} attached`}
            >
              🎬 {videoFrameCount} {videoFrameCount === 1 ? "frame" : "frames"}
            </span>
          )}
        </div>
        {content && !isStreaming && (
          <Button
            size="none"
            variant="ghost"
            className="h-6 min-w-0 px-2 rounded-md text-xs opacity-70 hover:opacity-100"
            onClick={handleCopy}
          >
            {copied ? "✔️" : "📋"}
          </Button>
        )}
      </div>
      {images && images.length > 0 && (
        <div className="flex flex-wrap gap-2 my-1 min-w-0">
          {images.map((src, idx) => (
            <button
              key={idx}
              type="button"
              onClick={() => setPreviewIndex(idx)}
              aria-label={`Preview attached image ${idx + 1}`}
              className="block max-w-[min(12rem,100%)] rounded-lg overflow-hidden border border-white/15 cursor-zoom-in hover:border-white/40 transition-colors focus:outline-none focus:ring-2 focus:ring-white/60"
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={src}
                alt={`Attached image ${idx + 1}`}
                className="block w-auto max-w-full max-h-36 object-cover"
              />
            </button>
          ))}
        </div>
      )}
      <div className="markdown-content text-sm leading-relaxed space-y-2 break-words [&_.katex-display]:overflow-x-auto [&_.katex-display]:py-1">
        <ReactMarkdown
          remarkPlugins={remarkPlugins}
          rehypePlugins={rehypePlugins}
          components={markdownComponents}
        >
          {content}
        </ReactMarkdown>
      </div>
      {previewSrc != null && previewIndex != null && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Chat image preview"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
          onClick={() => setPreviewIndex(null)}
        >
          <div
            className="w-full max-w-4xl max-h-[90vh] bg-neutral-900 border border-white/15 rounded-2xl shadow-2xl flex flex-col overflow-hidden text-white"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 sm:px-6 py-3 border-b border-white/10 flex items-center justify-between gap-3">
              <span className="text-xs text-neutral-300 font-mono">
                {imageCount > 1
                  ? `${previewIndex + 1} / ${imageCount}`
                  : "Attached image"}
              </span>
              <Button
                variant="ghost"
                size="none"
                className="!p-1.5 !rounded-md"
                onClick={() => setPreviewIndex(null)}
                aria-label="Close image preview"
              >
                ✕
              </Button>
            </div>
            <div className="relative bg-black flex items-center justify-center min-h-[220px] max-h-[80vh] overflow-hidden">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={previewSrc}
                alt={`Attached image ${previewIndex + 1} preview`}
                className="max-w-full max-h-[80vh] object-contain"
              />
              {previewIndex > 0 && (
                <button
                  type="button"
                  onClick={() => setPreviewIndex(previewIndex - 1)}
                  aria-label="Previous image"
                  className="absolute left-3 top-1/2 -translate-y-1/2 w-10 h-10 rounded-full bg-black/70 hover:bg-violet-600 text-white border border-white/15 flex items-center justify-center cursor-pointer transition-colors"
                >
                  <svg
                    className="w-5 h-5"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.25"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <polyline points="15 18 9 12 15 6" />
                  </svg>
                </button>
              )}
              {previewIndex < imageCount - 1 && (
                <button
                  type="button"
                  onClick={() => setPreviewIndex(previewIndex + 1)}
                  aria-label="Next image"
                  className="absolute right-3 top-1/2 -translate-y-1/2 w-10 h-10 rounded-full bg-black/70 hover:bg-violet-600 text-white border border-white/15 flex items-center justify-center cursor-pointer transition-colors"
                >
                  <svg
                    className="w-5 h-5"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.25"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <polyline points="9 18 15 12 9 6" />
                  </svg>
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
