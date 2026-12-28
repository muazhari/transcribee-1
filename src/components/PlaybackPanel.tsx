"use client";

import React, { useRef, useEffect, useState, useMemo } from "react";
import { useAppSelector } from "../lib/store/storeHooks";
import { VideoFrame } from "../lib/services/db";
import { AudioCaptureManager } from "../lib/services/audioCapture";
import {
  CompiledVideoSegment,
  findNearestFrame,
  ScreenVideoManager,
} from "../lib/services/screenVideo";
import {
  formatMsToTime,
  getDefaultSessionTitle,
} from "../lib/utils/transcriptUtils";

import PlaybackControls from "./molecules/PlaybackControls";
import TranscriptBlock from "./molecules/TranscriptBlock";
import ScreenFrameStrip from "./molecules/ScreenFrameStrip";
import FrameLightboxModal from "./molecules/FrameLightboxModal";

interface PlaybackPanelProps {
  initialSeekMs?: number | null;
  onInitialSeekHandled?: () => void;
  onAskAiAboutFrame?: (frame: VideoFrame) => void;
}

interface VideoSegmentWithUrl extends CompiledVideoSegment {
  url: string;
}

type VideoViewMode = "compact" | "theater" | "hidden";

export default function PlaybackPanel({
  initialSeekMs = null,
  onInitialSeekHandled,
  onAskAiAboutFrame,
}: PlaybackPanelProps) {
  const activeSession = useAppSelector(
    (state) => state.persistence.activeSession,
  );
  const videoFrames = useAppSelector((state) => state.persistence.videoFrames);
  const transcripts = useAppSelector(
    (state) => state.transcription.transcripts,
  );

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const videoContainerRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const videoUrlsRef = useRef<string[]>([]);
  const pendingSeekRef = useRef<number | null>(null);

  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [videoSegments, setVideoSegments] = useState<VideoSegmentWithUrl[]>([]);
  const [loadingAudio, setLoadingAudio] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [volume, setVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [videoViewMode, setVideoViewMode] = useState<VideoViewMode>("compact");
  const [showCaptions, setShowCaptions] = useState(true);
  const [lightboxFrame, setLightboxFrame] = useState<VideoFrame | null>(null);

  const hasAudio = Boolean(audioUrl);
  const hasVideo = videoSegments.length > 0;
  const activeSessionId = activeSession?.id;

  const timeMs = currentTime * 1000;

  const activeTranscript = transcripts.find(
    (t) => timeMs >= t.startTimestamp && timeMs <= t.endTimestamp,
  );
  const activeTranscriptId = activeTranscript ? activeTranscript.id : null;

  const activeFrame = useMemo(
    () => (videoFrames.length > 0 ? findNearestFrame(videoFrames, timeMs) : undefined),
    [videoFrames, timeMs],
  );

  const activeSegmentIndex = useMemo(() => {
    if (videoSegments.length === 0) return -1;
    const matchIdx = videoSegments.findIndex(
      (seg) => timeMs >= seg.startTimestamp && timeMs <= seg.endTimestamp,
    );
    if (matchIdx !== -1) return matchIdx;
    if (timeMs === 0 && videoSegments[0].startTimestamp === 0) return 0;
    return -1;
  }, [videoSegments, timeMs]);

  const activeSegment =
    activeSegmentIndex !== -1 ? videoSegments[activeSegmentIndex] : null;

  // Fallback segment shown when user clicks "Jump to video" in a gap
  const nearestVideoSegment = useMemo(() => {
    if (videoSegments.length === 0) return null;
    const next = videoSegments.find((s) => s.startTimestamp >= timeMs);
    return next ?? videoSegments[videoSegments.length - 1];
  }, [videoSegments, timeMs]);

  // Track pending seek requested from Live view Lightbox
  useEffect(() => {
    if (initialSeekMs !== null && initialSeekMs !== undefined) {
      pendingSeekRef.current = initialSeekMs / 1000;
    }
  }, [initialSeekMs]);

  // Compile WAV URL & Video segment URLs when activeSessionId changes
  useEffect(() => {
    let active = true;
    const revokeAll = () => {
      if (audioUrlRef.current) {
        URL.revokeObjectURL(audioUrlRef.current);
        audioUrlRef.current = null;
      }
      for (const u of videoUrlsRef.current) {
        URL.revokeObjectURL(u);
      }
      videoUrlsRef.current = [];
    };

    if (!activeSessionId) {
      Promise.resolve().then(() => {
        setAudioUrl(null);
        setVideoSegments([]);
      });
      return;
    }

    const loadMedia = async () => {
      setLoadingAudio(true);
      try {
        const [url, segments] = await Promise.all([
          AudioCaptureManager.getSessionAudioWavUrl(activeSessionId),
          ScreenVideoManager.getSessionVideoSegments(activeSessionId),
        ]);
        const withUrls: VideoSegmentWithUrl[] = segments.map((seg) => ({
          ...seg,
          url: URL.createObjectURL(seg.blob),
        }));

        if (!active) {
          if (url) URL.revokeObjectURL(url);
          for (const s of withUrls) URL.revokeObjectURL(s.url);
          return;
        }

        audioUrlRef.current = url;
        videoUrlsRef.current = withUrls.map((s) => s.url);
        setAudioUrl(url);
        setVideoSegments(withUrls);
        setCurrentTime(0);
        setDuration(0);
        setIsPlaying(false);
      } catch (e) {
        console.error("Failed to compile session media:", e);
      } finally {
        if (active) setLoadingAudio(false);
      }
    };

    loadMedia();

    return () => {
      active = false;
      revokeAll();
    };
  }, [activeSessionId]);

  const applySeek = (seconds: number, autoPlay = false) => {
    const safeSec = Math.max(0, seconds);
    setCurrentTime(safeSec);

    const audio = audioRef.current;
    const video = videoRef.current;

    if (hasAudio && audio) {
      audio.currentTime = safeSec;
      if (video && activeSegment) {
        const localTime = Math.max(
          0,
          safeSec - activeSegment.startTimestamp / 1000,
        );
        video.currentTime = localTime;
      }
      if (autoPlay && audio.paused) {
        audio.play().catch((err) => console.error("Playback failed:", err));
      }
    } else if (video) {
      const targetSeg =
        videoSegments.find(
          (s) =>
            safeSec * 1000 >= s.startTimestamp &&
            safeSec * 1000 <= s.endTimestamp,
        ) ?? videoSegments[0];
      if (targetSeg) {
        const localTime = Math.max(0, safeSec - targetSeg.startTimestamp / 1000);
        video.currentTime = localTime;
      }
      if (autoPlay && video.paused) {
        video.play().catch((err) => console.error("Video playback failed:", err));
      }
    }
  };

  // Sync playbackRate to audio & video elements
  useEffect(() => {
    if (audioRef.current) audioRef.current.playbackRate = playbackRate;
    if (videoRef.current) videoRef.current.playbackRate = playbackRate;
  }, [playbackRate, audioUrl, activeSegment?.url]);

  // Sync volume & mute (when audio is master clock, video is always muted to avoid echo)
  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.volume = volume;
      audioRef.current.muted = isMuted;
    }
    if (videoRef.current) {
      videoRef.current.muted = hasAudio ? true : isMuted;
      if (!hasAudio) videoRef.current.volume = volume;
    }
  }, [volume, isMuted, hasAudio, audioUrl, activeSegment?.url]);

  // Sync video element clock to audio master clock
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !hasAudio || !activeSegment) return;

    const localTime = Math.max(
      0,
      timeMs / 1000 - activeSegment.startTimestamp / 1000,
    );
    if (Math.abs(video.currentTime - localTime) > 0.35) {
      try {
        video.currentTime = localTime;
      } catch {
        // ignore if metadata not yet loaded
      }
    }

    if (isPlaying && video.paused) {
      video.play().catch(() => {});
    } else if (!isPlaying && !video.paused) {
      video.pause();
    }
  }, [hasAudio, activeSegment, isPlaying, timeMs]);

  // Apply pending seek from Lightbox once audio/video is ready
  const handleMediaReady = (mediaDuration: number) => {
    if (Number.isFinite(mediaDuration) && mediaDuration > 0) {
      setDuration(mediaDuration);
    }
    if (pendingSeekRef.current !== null) {
      const target = pendingSeekRef.current;
      pendingSeekRef.current = null;
      applySeek(target, false);
      onInitialSeekHandled?.();
    }
  };

  // Scroll active transcript segment to the top of the container
  useEffect(() => {
    if (activeTranscriptId && scrollContainerRef.current) {
      const card = document.getElementById(
        `transcript-card-${activeTranscriptId}`,
      );
      if (card) {
        const container = scrollContainerRef.current;
        const rootFontSize =
          typeof window !== "undefined"
            ? parseFloat(getComputedStyle(document.documentElement).fontSize) ||
              16
            : 16;
        const offset = 0.75 * rootFontSize;
        const targetScrollTop = card.offsetTop - offset;
        container.scrollTo({
          top: Math.max(0, targetScrollTop),
          behavior: "smooth",
        });
      }
    }
  }, [activeTranscriptId]);

  const handlePlayPause = () => {
    const master = hasAudio ? audioRef.current : videoRef.current;
    if (!master) return;
    if (isPlaying) {
      master.pause();
    } else {
      master.play().catch((err) => console.error("Playback failed:", err));
    }
  };

  const handleStop = () => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
    }
    if (videoRef.current) {
      videoRef.current.pause();
      videoRef.current.currentTime = 0;
    }
    setIsPlaying(false);
    setCurrentTime(0);
  };

  const handleSkip = (seconds: number) => {
    const target = Math.max(
      0,
      Math.min(duration || currentTime + Math.max(0, seconds), currentTime + seconds),
    );
    applySeek(target, false);
  };

  const handleTimelineChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    applySeek(parseFloat(e.target.value), false);
  };

  const handleTranscriptClick = (startTimestampMs: number) => {
    applySeek(startTimestampMs / 1000, true);
  };

  const handleTogglePip = async () => {
    const video = videoRef.current;
    if (!video || typeof document === "undefined") return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else if (document.pictureInPictureEnabled) {
        await video.requestPictureInPicture();
      }
    } catch (err) {
      console.warn("Picture-in-Picture failed:", err);
    }
  };

  const handleToggleFullscreen = async () => {
    const el = videoContainerRef.current;
    if (!el || typeof document === "undefined") return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (el.requestFullscreen) {
        await el.requestFullscreen();
      }
    } catch (err) {
      console.warn("Fullscreen failed:", err);
    }
  };

  const handleQuickExportVideo = async () => {
    if (!activeSession) return;
    const defaultTitle = getDefaultSessionTitle(activeSession.createdAt);
    const baseFilename =
      (activeSession.title || defaultTitle)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "") || "session";
    await ScreenVideoManager.exportSessionVideos(activeSession.id, baseFilename);
  };

  if (!activeSession) {
    return (
      <div className="flex-1 h-full flex flex-col bg-neutral-900 text-white justify-center items-center p-8 text-neutral-500">
        <span className="text-4xl mb-3">🔊</span>
        <h3 className="font-bold text-lg text-neutral-400">Ready to play</h3>
        <p className="text-neutral-500 text-sm max-w-sm mt-1 text-center">
          Select a session from the session list to begin audio playback.
        </p>
      </div>
    );
  }

  const canPip =
    typeof document !== "undefined" && Boolean(document.pictureInPictureEnabled);

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-neutral-900 text-white min-w-0 overflow-hidden">
      {/* Hidden Audio Primitive (Master Clock when present) */}
      {audioUrl && (
        <audio
          ref={audioRef}
          src={audioUrl}
          onPlay={() => setIsPlaying(true)}
          onPause={() => setIsPlaying(false)}
          onEnded={() => setIsPlaying(false)}
          onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
          onDurationChange={(e) => setDuration(e.currentTarget.duration)}
          onLoadedMetadata={(e) => handleMediaReady(e.currentTarget.duration)}
          style={{ display: "none" }}
        />
      )}

      {/* Synchronized Screen Video Stage */}
      {hasVideo && (
        <div className="px-4 sm:px-6 pt-3 shrink-0">
          <div className="bg-neutral-950/90 border border-white/10 rounded-2xl overflow-hidden shadow-xl">
            {/* Stage Toolbar */}
            <div className="px-3 sm:px-4 py-2 border-b border-white/10 flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-xs font-bold text-neutral-200 whitespace-nowrap">
                  🎬 Screen Recording
                </span>
                {videoSegments.length > 1 && activeSegmentIndex !== -1 && (
                  <span className="text-[0.625rem] px-1.5 py-0.5 rounded bg-neutral-800 text-neutral-400 font-mono">
                    Part {activeSegmentIndex + 1}/{videoSegments.length}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1.5 flex-wrap">
                <div className="flex bg-neutral-900 border border-white/5 p-0.5 rounded-lg">
                  {(["compact", "theater", "hidden"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setVideoViewMode(mode)}
                      className={`px-2 py-0.5 rounded text-[0.625rem] font-bold capitalize transition-colors cursor-pointer ${
                        videoViewMode === mode
                          ? "bg-violet-600 text-white"
                          : "text-neutral-400 hover:text-white"
                      }`}
                    >
                      {mode}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => setShowCaptions((prev) => !prev)}
                  aria-pressed={showCaptions}
                  className={`px-2 py-1 rounded-lg text-[0.625rem] font-bold border transition-colors cursor-pointer ${
                    showCaptions
                      ? "bg-violet-600/25 border-violet-500/40 text-violet-200"
                      : "bg-neutral-900 border-white/10 text-neutral-400 hover:text-white"
                  }`}
                >
                  CC
                </button>
                {canPip && videoViewMode !== "hidden" && (
                  <button
                    type="button"
                    onClick={handleTogglePip}
                    title="Picture in Picture"
                    className="px-2 py-1 rounded-lg text-[0.625rem] font-bold bg-neutral-900 border border-white/10 text-neutral-300 hover:text-white cursor-pointer"
                  >
                    PiP
                  </button>
                )}
                {videoViewMode !== "hidden" && (
                  <button
                    type="button"
                    onClick={handleToggleFullscreen}
                    title="Fullscreen"
                    className="px-2 py-1 rounded-lg text-[0.625rem] font-bold bg-neutral-900 border border-white/10 text-neutral-300 hover:text-white cursor-pointer"
                  >
                    ⛶
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleQuickExportVideo}
                  title="Export screen video (.webm)"
                  className="px-2 py-1 rounded-lg text-[0.625rem] font-bold bg-neutral-900 border border-white/10 text-neutral-300 hover:text-violet-200 cursor-pointer"
                >
                  📥 .webm
                </button>
              </div>
            </div>

            {videoViewMode !== "hidden" && (
              <div
                ref={videoContainerRef}
                className={`relative w-full bg-black flex items-center justify-center overflow-hidden ${
                  videoViewMode === "theater"
                    ? "max-h-[48vh] aspect-video mx-auto"
                    : "max-h-56 sm:max-h-64 aspect-video mx-auto"
                }`}
              >
                {activeSegment ? (
                  <video
                    ref={videoRef}
                    src={activeSegment.url}
                    muted={hasAudio ? true : isMuted}
                    playsInline
                    onPlay={() => {
                      if (!hasAudio) setIsPlaying(true);
                    }}
                    onPause={() => {
                      if (!hasAudio) setIsPlaying(false);
                    }}
                    onEnded={() => {
                      if (!hasAudio) setIsPlaying(false);
                    }}
                    onTimeUpdate={(e) => {
                      if (!hasAudio) {
                        setCurrentTime(
                          activeSegment.startTimestamp / 1000 +
                            e.currentTarget.currentTime,
                        );
                      }
                    }}
                    onLoadedMetadata={(e) => {
                      if (!hasAudio) {
                        handleMediaReady(
                          activeSegment.startTimestamp / 1000 +
                            e.currentTarget.duration,
                        );
                      } else {
                        const localTime = Math.max(
                          0,
                          timeMs / 1000 - activeSegment.startTimestamp / 1000,
                        );
                        e.currentTarget.currentTime = localTime;
                        e.currentTarget.playbackRate = playbackRate;
                      }
                    }}
                    className="w-full h-full object-contain"
                  />
                ) : (
                  <div className="flex flex-col items-center justify-center gap-2 p-6 text-center text-neutral-400">
                    <span className="text-sm font-medium">
                      No screen video at {formatMsToTime(timeMs)}
                    </span>
                    {nearestVideoSegment && (
                      <button
                        type="button"
                        onClick={() =>
                          applySeek(
                            nearestVideoSegment.startTimestamp / 1000,
                            false,
                          )
                        }
                        className="px-3 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-500 text-white text-xs font-semibold cursor-pointer transition-colors"
                      >
                        Jump to video (
                        {formatMsToTime(nearestVideoSegment.startTimestamp)})
                      </button>
                    )}
                  </div>
                )}

                {showCaptions && activeTranscript && activeSegment && (
                  <div className="pointer-events-none absolute bottom-3 inset-x-4 flex justify-center">
                    <div className="max-w-[90%] px-3 py-1.5 rounded-lg bg-black/80 text-white text-xs sm:text-sm font-medium text-center shadow-lg">
                      <span className="text-violet-300 font-bold mr-1.5">
                        S{activeTranscript.speakerId}:
                      </span>
                      <span>{activeTranscript.text}</span>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Main Control Panel Card */}
      <div className="px-4 sm:px-6 py-3 sm:py-4 shrink-0">
        <PlaybackControls
          isPlaying={isPlaying}
          currentTime={currentTime}
          duration={duration}
          playbackRate={playbackRate}
          volume={volume}
          isMuted={isMuted}
          loadingAudio={loadingAudio}
          hasAudioUrl={hasAudio || hasVideo}
          onPlayPause={handlePlayPause}
          onStop={handleStop}
          onSkip={handleSkip}
          onTimelineChange={handleTimelineChange}
          onPlaybackRateChange={setPlaybackRate}
          onVolumeChange={(val) => {
            setVolume(val);
            setIsMuted(false);
          }}
          onToggleMute={() => setIsMuted(!isMuted)}
        />
      </div>

      {/* Screen Moments Timeline Strip */}
      <ScreenFrameStrip
        frames={videoFrames}
        activeFrameId={activeFrame?.id ?? null}
        onSelectFrame={(frame) => applySeek(frame.timestamp / 1000, false)}
        onInspectFrame={setLightboxFrame}
      />

      {/* Scrollable Transcript List */}
      <div
        ref={scrollContainerRef}
        className="flex-1 overflow-y-auto px-6 pt-2 pb-[60vh] flex flex-col gap-4 relative"
      >
        {transcripts.length === 0 ? (
          <div className="flex-1 flex flex-col items-center justify-center text-neutral-500 text-center py-16">
            <span className="text-2xl mb-2">💬</span>
            <p className="text-sm max-w-xs">
              No transcripts available for this session.
            </p>
          </div>
        ) : (
          transcripts.map((transcript) => (
            <TranscriptBlock
              key={transcript.id}
              transcript={transcript}
              isActive={activeTranscriptId === transcript.id}
              onSeekToTimestamp={handleTranscriptClick}
              nearestFrame={
                videoFrames.length > 0
                  ? findNearestFrame(videoFrames, transcript.startTimestamp)
                  : undefined
              }
              onInspectFrame={setLightboxFrame}
            />
          ))
        )}
      </div>

      <FrameLightboxModal
        frames={videoFrames}
        activeFrame={lightboxFrame}
        transcripts={transcripts}
        onChangeFrame={setLightboxFrame}
        onClose={() => setLightboxFrame(null)}
        onAskAi={onAskAiAboutFrame}
      />
    </div>
  );
}
