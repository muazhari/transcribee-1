import React from "react";
import Button from "../atoms/Button";
import { formatMsToTime } from "@/lib/utils/transcriptUtils";

export const PLAYBACK_SPEED_RATES = [0.5, 1.0, 1.25, 1.5, 2.0] as const;

export const formatSecondsToTime = (secs: number) =>
  formatMsToTime(Number.isFinite(secs) ? Math.round(secs * 1000) : 0);

interface PlaybackControlsProps {
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  playbackRate: number;
  volume: number;
  isMuted: boolean;
  loadingAudio: boolean;
  hasAudioUrl: boolean;
  onPlayPause: () => void;
  onStop: () => void;
  onSkip: (seconds: number) => void;
  onTimelineChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onPlaybackRateChange: (rate: number) => void;
  onVolumeChange: (val: number) => void;
  onToggleMute: () => void;
}

export default function PlaybackControls({
  isPlaying,
  currentTime,
  duration,
  playbackRate,
  volume,
  isMuted,
  loadingAudio,
  hasAudioUrl,
  onPlayPause,
  onStop,
  onSkip,
  onTimelineChange,
  onPlaybackRateChange,
  onVolumeChange,
  onToggleMute,
}: PlaybackControlsProps) {
  if (loadingAudio) {
    return (
      <div className="flex flex-col items-center justify-center py-4 gap-2">
        <div className="w-7 h-7 rounded-full border-2 border-t-violet-500 border-neutral-800 animate-spin" />
        <span className="text-xs text-neutral-400">
          Compiling session audio...
        </span>
      </div>
    );
  }

  if (!hasAudioUrl) {
    return (
      <div className="flex flex-col items-center justify-center py-4 text-neutral-500">
        <span className="text-2xl mb-1">🔇</span>
        <span className="text-xs">No audio recorded for this session.</span>
      </div>
    );
  }

  return (
    <div className="bg-neutral-950/80 border border-white/10 px-4 py-3 rounded-2xl flex flex-col gap-3 shadow-lg shadow-neutral-950/30">
      {/* Timeline Slider */}
      <div className="flex items-center gap-3">
        <span className="text-[0.625rem] font-mono text-neutral-400 w-10 text-right">
          {formatSecondsToTime(currentTime)}
        </span>
        <input
          type="range"
          min={0}
          max={duration || 100}
          step={0.1}
          value={currentTime}
          onChange={onTimelineChange}
          aria-label="Playback timeline"
          className="flex-1 min-w-0 h-1.5 bg-neutral-800 rounded-lg appearance-none cursor-pointer accent-violet-500 focus:outline-none focus:ring-1 focus:ring-violet-500"
        />
        <span className="text-[0.625rem] font-mono text-neutral-400 w-10 text-left">
          {formatSecondsToTime(duration)}
        </span>
      </div>

      {/* Transport + Speed + Volume */}
      <div className="flex flex-wrap items-center justify-center gap-x-5 gap-y-3">
        {/* Playback States */}
        <div className="flex items-center justify-center gap-2 shrink-0">
          <Button
            onClick={() => onSkip(-5)}
            variant="secondary"
            size="none"
            className="!px-2.5 !py-2 !rounded-full text-neutral-400 hover:text-white text-xs"
            title="Rewind 5s"
          >
            <span>⏪</span>
          </Button>
          <Button
            onClick={onPlayPause}
            variant="primary"
            size="none"
            className="w-10 h-10 !rounded-full text-white text-base shadow-md shadow-violet-950/30"
            title={isPlaying ? "Pause" : "Play"}
          >
            {isPlaying ? "⏸️" : "▶️"}
          </Button>
          <Button
            onClick={onStop}
            variant="secondary"
            size="none"
            className="!p-2 !rounded-full text-neutral-400 hover:text-white text-xs"
            title="Stop & Reset"
          >
            ⏹️
          </Button>
          <Button
            onClick={() => onSkip(5)}
            variant="secondary"
            size="none"
            className="!px-2.5 !py-2 !rounded-full text-neutral-400 hover:text-white text-xs"
            title="Forward 5s"
          >
            <span>⏩</span>
          </Button>
        </div>

        <div className="flex items-center justify-center gap-x-3 gap-y-2 min-w-0 max-w-full flex-wrap">
          {/* Speed Toggles */}
          <div className="flex flex-row flex-nowrap items-center justify-center gap-0.5 bg-neutral-900 border border-white/5 p-0.5 rounded-lg shrink-0">
            {PLAYBACK_SPEED_RATES.map((rate) => (
              <button
                key={rate}
                onClick={() => onPlaybackRateChange(rate)}
                type="button"
                className={`px-2 py-1 rounded-md text-[0.625rem] font-bold transition-all cursor-pointer ${
                  playbackRate === rate
                    ? "bg-violet-600 text-white shadow-sm"
                    : "text-neutral-400 hover:text-white"
                }`}
              >
                {rate}x
              </button>
            ))}
          </div>

          {/* Volume Controls */}
          <div className="flex items-center justify-center gap-2 shrink-0">
            <Button
              onClick={onToggleMute}
              variant="secondary"
              size="none"
              className="!p-1.5 !rounded-lg hover:border-violet-500/20 text-neutral-400 hover:text-white text-xs"
              title={isMuted ? "Unmute" : "Mute"}
            >
              {isMuted || volume === 0
                ? "🔇"
                : volume < 0.5
                  ? "🔉"
                  : "🔊"}
            </Button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={isMuted ? 0 : volume}
              onChange={(e) => onVolumeChange(parseFloat(e.target.value))}
              className="w-20 sm:w-24 h-1 bg-neutral-800 rounded-lg appearance-none cursor-pointer accent-violet-500 focus:outline-none"
              title="Volume slider"
            />
          </div>
        </div>
      </div>
    </div>
  );
}
