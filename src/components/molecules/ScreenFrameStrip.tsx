"use client";

import React, { useState } from "react";
import { VideoFrame } from "../../lib/services/db";
import { formatMsToTime } from "../../lib/utils/transcriptUtils";

interface ScreenFrameStripProps {
  frames: VideoFrame[];
  activeFrameId?: string | null;
  onSelectFrame: (frame: VideoFrame) => void;
  onInspectFrame?: (frame: VideoFrame) => void;
  defaultCollapsed?: boolean;
}

export default function ScreenFrameStrip({
  frames,
  activeFrameId = null,
  onSelectFrame,
  onInspectFrame,
  defaultCollapsed = false,
}: ScreenFrameStripProps) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);

  if (frames.length === 0) return null;

  return (
    <div className="border-b border-white/10 bg-neutral-950/60 shrink-0">
      <button
        type="button"
        onClick={() => setCollapsed((prev) => !prev)}
        className="w-full px-4 sm:px-6 py-2 flex items-center justify-between text-xs font-semibold text-neutral-300 hover:text-white transition-colors cursor-pointer"
        aria-expanded={!collapsed}
      >
        <span className="flex items-center gap-2">
          <span>🖼️</span>
          <span>Screen Moments ({frames.length})</span>
        </span>
        <span className="text-[0.625rem] text-neutral-500">
          {collapsed ? "▼ Show" : "▲ Hide"}
        </span>
      </button>

      {!collapsed && (
        <div className="px-4 sm:px-6 pb-3 flex items-center gap-2.5 overflow-x-auto">
          {frames.map((frame) => {
            const isActive = activeFrameId === frame.id;
            const timeLabel = formatMsToTime(frame.timestamp);
            return (
              <div
                key={frame.id}
                className={`group relative aspect-video w-28 sm:w-32 shrink-0 rounded-lg overflow-hidden border transition-all ${
                  isActive
                    ? "border-violet-500 ring-2 ring-violet-500/40"
                    : "border-white/10 hover:border-violet-400/60"
                }`}
              >
                <button
                  type="button"
                  onClick={() => onSelectFrame(frame)}
                  aria-label={`Screen moment at ${timeLabel}`}
                  className="w-full h-full block cursor-pointer focus:outline-none"
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={frame.dataUrl}
                    alt={`Screen capture at ${timeLabel}`}
                    className="w-full h-full object-cover bg-neutral-900"
                  />
                </button>
                <span className="pointer-events-none absolute bottom-1 left-1 px-1.5 py-0.5 rounded bg-black/75 text-[0.625rem] font-mono text-white leading-none">
                  {timeLabel}
                </span>
                {frame.isManual && (
                  <span
                    className="pointer-events-none absolute top-1 left-1 px-1 py-0.5 rounded bg-violet-600/90 text-[0.625rem] leading-none"
                    title="Captured manually"
                  >
                    📌
                  </span>
                )}
                {onInspectFrame && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onInspectFrame(frame);
                    }}
                    aria-label={`Inspect screen moment at ${timeLabel}`}
                    title="Inspect frame"
                    className="absolute top-1 right-1 px-1.5 py-0.5 rounded bg-black/75 hover:bg-violet-600 text-white text-[0.625rem] opacity-80 group-hover:opacity-100 transition-opacity cursor-pointer"
                  >
                    🔍
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
