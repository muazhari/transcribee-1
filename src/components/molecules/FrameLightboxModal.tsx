"use client";

import React, { useEffect } from "react";
import { Transcript, VideoFrame } from "../../lib/services/db";
import { formatMsToTime } from "../../lib/utils/transcriptUtils";
import { triggerBlobDownload } from "../../lib/utils/exportUtils";
import Button from "../atoms/Button";

interface FrameLightboxModalProps {
  frames: VideoFrame[];
  activeFrame: VideoFrame | null;
  transcripts: Transcript[];
  onChangeFrame: (frame: VideoFrame) => void;
  onClose: () => void;
  onAskAi?: (frame: VideoFrame) => void;
  onJumpToPlayback?: (timestampMs: number) => void;
}

function findMatchingTranscript(
  transcripts: Transcript[],
  timestampMs: number,
): Transcript | undefined {
  const exact = transcripts.find(
    (t) => timestampMs >= t.startTimestamp && timestampMs <= t.endTimestamp,
  );
  if (exact) return exact;
  let nearest: Transcript | undefined;
  let bestDist = Infinity;
  for (const t of transcripts) {
    const dist = Math.min(
      Math.abs(timestampMs - t.startTimestamp),
      Math.abs(timestampMs - t.endTimestamp),
    );
    if (dist < bestDist) {
      bestDist = dist;
      nearest = t;
    }
  }
  return bestDist <= 15_000 ? nearest : undefined;
}

export default function FrameLightboxModal({
  frames,
  activeFrame,
  transcripts,
  onChangeFrame,
  onClose,
  onAskAi,
  onJumpToPlayback,
}: FrameLightboxModalProps) {
  const currentIndex = activeFrame
    ? frames.findIndex((f) => f.id === activeFrame.id)
    : -1;
  const hasPrev = currentIndex > 0;
  const hasNext = currentIndex !== -1 && currentIndex < frames.length - 1;

  useEffect(() => {
    if (!activeFrame) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      } else if (e.key === "ArrowLeft" && hasPrev) {
        onChangeFrame(frames[currentIndex - 1]);
      } else if (e.key === "ArrowRight" && hasNext) {
        onChangeFrame(frames[currentIndex + 1]);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [activeFrame, currentIndex, frames, hasPrev, hasNext, onChangeFrame, onClose]);

  if (!activeFrame) return null;

  const timeLabel = formatMsToTime(activeFrame.timestamp);
  const matchingTranscript = findMatchingTranscript(
    transcripts,
    activeFrame.timestamp,
  );

  const handleDownload = async () => {
    try {
      const res = await fetch(activeFrame.dataUrl);
      const blob = await res.blob();
      const safeTs = timeLabel.replace(/:/g, "-");
      triggerBlobDownload(
        URL.createObjectURL(blob),
        `video-moment-${safeTs}.jpg`,
      );
    } catch (err) {
      console.error("Failed to download video frame:", err);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Video frame preview"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="w-full max-w-4xl max-h-[90vh] bg-neutral-900 border border-white/15 rounded-2xl shadow-2xl flex flex-col overflow-hidden text-white"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-4 sm:px-6 py-3 border-b border-white/10 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            {!matchingTranscript && (
              <span className="px-2 py-0.5 rounded bg-violet-600/30 border border-violet-500/40 text-xs font-mono text-violet-200">
                {timeLabel}
              </span>
            )}
            {activeFrame.isManual && (
              <span className="text-xs text-neutral-300">📌 Manual</span>
            )}
            {currentIndex !== -1 && (
              <span className="text-xs text-neutral-400 font-mono">
                {currentIndex + 1} / {frames.length}
              </span>
            )}
          </div>
          <Button
            variant="ghost"
            size="none"
            className="!p-1.5 !rounded-md"
            onClick={onClose}
            aria-label="Close frame preview"
          >
            ✕
          </Button>
        </div>

        {/* Image Viewer */}
        <div className="relative bg-black flex items-center justify-center min-h-[220px] max-h-[60vh] overflow-hidden">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={activeFrame.dataUrl}
            alt={`Video frame preview at ${timeLabel}`}
            className="max-w-full max-h-[60vh] object-contain"
          />

          {hasPrev && (
            <button
              type="button"
              onClick={() => onChangeFrame(frames[currentIndex - 1])}
              aria-label="Previous frame"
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
          {hasNext && (
            <button
              type="button"
              onClick={() => onChangeFrame(frames[currentIndex + 1])}
              aria-label="Next frame"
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

        {/* Transcript Context Excerpt */}
        {matchingTranscript && (
          <div className="px-4 sm:px-6 py-3 border-t border-white/10 bg-neutral-950/70">
            <div className="text-[0.625rem] font-bold uppercase tracking-wider text-violet-400 mb-1">
              Speaker {matchingTranscript.speakerId} ·{" "}
              {formatMsToTime(matchingTranscript.startTimestamp)}
            </div>
            <p className="text-sm text-neutral-200 line-clamp-3">
              {matchingTranscript.text}
            </p>
          </div>
        )}

        {/* Actions */}
        <div className="px-4 sm:px-6 py-3 border-t border-white/10 flex flex-wrap items-center justify-end gap-2 bg-neutral-950">
          {onAskAi && (
            <Button
              variant="primary"
              size="sm"
              className="!rounded-lg"
              onClick={() => {
                onAskAi(activeFrame);
                onClose();
              }}
            >
              🤖 Ask AI
            </Button>
          )}
          {onJumpToPlayback && (
            <Button
              variant="secondary"
              size="sm"
              className="!rounded-lg"
              onClick={() => {
                onJumpToPlayback(activeFrame.timestamp);
                onClose();
              }}
            >
              🔊 Jump to Playback
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            className="!rounded-lg"
            onClick={handleDownload}
          >
            📥 Download (.jpg)
          </Button>
        </div>
      </div>
    </div>
  );
}
