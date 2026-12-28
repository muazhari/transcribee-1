import React from "react";
import Badge from "../atoms/Badge";
import Button from "../atoms/Button";

interface RecordingControlsProps {
  isRecording: boolean;
  onStartStop: () => void;
  streamHealth: "good" | "poor" | "none";
  isReconnecting: boolean;
  keepAliveActive: boolean;
  enableScreenVideo?: boolean;
  isCapturingVideo?: boolean;
  hasDisplayMedia?: boolean;
  onToggleScreenVideo?: () => void;
}

export default function RecordingControls({
  isRecording,
  onStartStop,
  streamHealth,
  isReconnecting,
  keepAliveActive,
  enableScreenVideo = false,
  isCapturingVideo = false,
  hasDisplayMedia = false,
  onToggleScreenVideo,
}: RecordingControlsProps) {
  return (
    <div className="px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:p-6 border-t border-white/10 bg-neutral-950/80 flex flex-col sm:flex-row sm:flex-wrap items-center justify-center gap-2.5 sm:gap-4 shrink-0 w-full">
      {isRecording && (
        <div className="flex items-center justify-center gap-2 flex-wrap sm:contents">
          <Badge
            variant={
              isReconnecting
                ? "yellow"
                : streamHealth === "good"
                  ? "green"
                  : "red"
            }
            pulsing
            className="sm:order-1"
          >
            {isReconnecting
              ? "Reconnecting..."
              : `${streamHealth.toUpperCase()}`}
          </Badge>
          {keepAliveActive && (
            <Badge
              variant="violet"
              className="sm:order-3"
              title="Background and sleep resilience active"
            >
              🛡️ Alive
            </Badge>
          )}
        </div>
      )}
      <Button
        onClick={onStartStop}
        variant={isRecording ? "danger" : "primary"}
        size="none"
        className={`w-full max-w-xs sm:w-auto sm:max-w-none sm:order-2 px-6 sm:px-8 py-3 sm:py-3.5 rounded-full text-sm font-bold shadow-lg flex items-center justify-center gap-2 whitespace-nowrap ${
          isRecording
            ? "shadow-red-950/20 animate-pulse"
            : "shadow-violet-950/20"
        }`}
      >
        <span>{isRecording ? "⏹️" : "🎙️"}</span>
        <span>{isRecording ? "Stop Recording" : "Start Recording"}</span>
      </Button>
      {hasDisplayMedia && onToggleScreenVideo && (
        <Button
          type="button"
          onClick={onToggleScreenVideo}
          variant={isCapturingVideo ? "danger" : "secondary"}
          size="none"
          aria-pressed={isRecording ? isCapturingVideo : enableScreenVideo}
          title={
            isRecording
              ? isCapturingVideo
                ? "Stop screen video capture"
                : "Add screen video capture"
              : "Toggle screen video recording"
          }
          className={`sm:order-4 px-4 py-2 rounded-full text-xs font-semibold border whitespace-nowrap ${
            !isRecording && enableScreenVideo
              ? "!bg-violet-600/20 !border-violet-500/50 !text-violet-200 hover:!bg-violet-600/30"
              : ""
          }`}
        >
          <span>🖥️</span>
          <span>
            {isRecording
              ? isCapturingVideo
                ? "Stop Screen"
                : "Share Screen"
              : enableScreenVideo
                ? "Screen: On"
                : "Screen: Off"}
          </span>
        </Button>
      )}
    </div>
  );
}
