"use client";

import React, { useRef, useEffect, useState, useMemo, useCallback } from "react";
import { useAppSelector } from "../lib/store/storeHooks";
import { VideoFrame } from "../lib/services/db";
import { AudioCaptureManager } from "../lib/services/audioCapture";
import {
  CompiledVideoSegment,
  findNearestFrame,
  VideoCaptureManager,
  VideoTimeRange,
} from "../lib/services/videoCapture";
import { formatMsToTime } from "../lib/utils/transcriptUtils";

import PlaybackControls from "./molecules/PlaybackControls";
import TranscriptBlock from "./molecules/TranscriptBlock";
import VideoFrameStrip from "./molecules/VideoFrameStrip";
import FrameLightboxModal from "./molecules/FrameLightboxModal";

interface PlaybackPanelProps {
  initialSeekMs?: number | null;
  onInitialSeekHandled?: () => void;
  onAskAiAboutFrame?: (frame: VideoFrame) => void;
}

interface VideoSegmentWithUrl extends CompiledVideoSegment {
  url: string;
}

interface WebkitDocument extends Document {
  webkitFullscreenElement?: Element | null;
}

const SPEED_RATES = [0.5, 1.0, 1.25, 1.5, 2.0] as const;

export default function PlaybackPanel({
  initialSeekMs = null,
  onInitialSeekHandled,
  onAskAiAboutFrame,
}: PlaybackPanelProps) {
  const activeSession = useAppSelector(
    (state) => state.persistence.activeSession,
  );
  const videoFrames = useAppSelector((state) => state.persistence.videoFrames);
  const storeVideoRanges = useAppSelector(
    (state) => state.persistence.videoRanges,
  );
  const transcripts = useAppSelector(
    (state) => state.transcription.transcripts,
  );

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const videoStageRef = useRef<HTMLDivElement | null>(null);
  const videoContainerRef = useRef<HTMLDivElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const videoUrlsRef = useRef<string[]>([]);
  const pendingSeekRef = useRef<number | null>(null);
  const prevActiveTranscriptIdRef = useRef<string | null>(null);
  const fsHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isHoveringFsControlsRef = useRef(false);
  const isInteractingFsControlsRef = useRef(false);
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null);
  const lastPointerTypeRef = useRef<string>("mouse");

  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [videoSegments, setVideoSegments] = useState<VideoSegmentWithUrl[]>([]);
  const [loadingAudio, setLoadingAudio] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [volume, setVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [showVideo, setShowVideo] = useState(true);
  const [showCaptions, setShowCaptions] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showFsControls, setShowFsControls] = useState(true);
  const [lightboxFrame, setLightboxFrame] = useState<VideoFrame | null>(null);

  const hasAudio = Boolean(audioUrl);
  const hasVideo = videoSegments.length > 0;
  const activeSessionId = activeSession?.id;

  const timeMs = currentTime * 1000;

  const effectiveVideoRanges = useMemo<VideoTimeRange[]>(() => {
    if (videoSegments.length > 0) {
      return videoSegments.map((s) => ({
        startTimestamp: s.startTimestamp,
        endTimestamp: s.endTimestamp,
      }));
    }
    return storeVideoRanges;
  }, [videoSegments, storeVideoRanges]);

  const activeTranscript = transcripts.find(
    (t) => timeMs >= t.startTimestamp && timeMs <= t.endTimestamp,
  );
  const activeTranscriptId = activeTranscript ? activeTranscript.id : null;

  const activeFrame = useMemo(
    () =>
      videoFrames.length > 0
        ? findNearestFrame(videoFrames, timeMs, {
            videoRanges: effectiveVideoRanges,
          })
        : undefined,
    [videoFrames, timeMs, effectiveVideoRanges],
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
  const hasActiveSegment = Boolean(activeSegment);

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

  const clearFsHideTimer = useCallback(() => {
    if (fsHideTimerRef.current) {
      clearTimeout(fsHideTimerRef.current);
      fsHideTimerRef.current = null;
    }
  }, []);

  const scheduleFsHide = useCallback(
    (delayMs = 3000) => {
      clearFsHideTimer();
      if (
        !isFullscreen ||
        !isPlaying ||
        !hasActiveSegment ||
        isHoveringFsControlsRef.current ||
        isInteractingFsControlsRef.current
      ) {
        return;
      }
      fsHideTimerRef.current = setTimeout(() => {
        if (
          !isHoveringFsControlsRef.current &&
          !isInteractingFsControlsRef.current
        ) {
          setShowFsControls(false);
        }
      }, delayMs);
    },
    [clearFsHideTimer, isFullscreen, isPlaying, hasActiveSegment],
  );

  // Track fullscreen state for videoContainerRef
  useEffect(() => {
    const handleFsChange = () => {
      const fsEl =
        document.fullscreenElement ??
        (document as WebkitDocument).webkitFullscreenElement ??
        null;
      const active = fsEl === videoContainerRef.current;
      setIsFullscreen(active);
      setShowFsControls(true);
      if (!active) {
        clearFsHideTimer();
        isHoveringFsControlsRef.current = false;
        isInteractingFsControlsRef.current = false;
        lastPointerPosRef.current = null;
      }
    };
    document.addEventListener("fullscreenchange", handleFsChange);
    document.addEventListener("webkitfullscreenchange", handleFsChange);
    return () => {
      document.removeEventListener("fullscreenchange", handleFsChange);
      document.removeEventListener("webkitfullscreenchange", handleFsChange);
      clearFsHideTimer();
    };
  }, [clearFsHideTimer]);

  const revealFsControls = useCallback(() => {
    setShowFsControls(true);
    scheduleFsHide(3000);
  }, [scheduleFsHide]);

  // Keep fullscreen controls visible when paused, exited, or in a video gap; auto-hide during playback
  useEffect(() => {
    if (!isFullscreen) {
      clearFsHideTimer();
      isHoveringFsControlsRef.current = false;
      isInteractingFsControlsRef.current = false;
      lastPointerPosRef.current = null;
      Promise.resolve().then(() => setShowFsControls(true));
      return;
    }
    if (!isPlaying || !hasActiveSegment) {
      clearFsHideTimer();
      Promise.resolve().then(() => setShowFsControls(true));
      return;
    }
    scheduleFsHide(3000);
  }, [isFullscreen, isPlaying, hasActiveSegment, clearFsHideTimer, scheduleFsHide]);

  // Clear slider/button drag state on global pointer release while fullscreen
  useEffect(() => {
    if (!isFullscreen) return;
    const handlePointerRelease = () => {
      if (!isInteractingFsControlsRef.current) return;
      isInteractingFsControlsRef.current = false;
      if (!isHoveringFsControlsRef.current) {
        scheduleFsHide(3000);
      }
    };
    window.addEventListener("pointerup", handlePointerRelease);
    window.addEventListener("pointercancel", handlePointerRelease);
    return () => {
      window.removeEventListener("pointerup", handlePointerRelease);
      window.removeEventListener("pointercancel", handlePointerRelease);
    };
  }, [isFullscreen, scheduleFsHide]);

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
          VideoCaptureManager.getSessionVideoSegments(activeSessionId),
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

  const applySeek = useCallback(
    (seconds: number, autoPlay = false) => {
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
          const localTime = Math.max(
            0,
            safeSec - targetSeg.startTimestamp / 1000,
          );
          video.currentTime = localTime;
        }
        if (autoPlay && video.paused) {
          video
            .play()
            .catch((err) => console.error("Video playback failed:", err));
        }
      }
    },
    [hasAudio, activeSegment, videoSegments],
  );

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

  // Gently scroll ONLY the playback panel to follow the active transcript when user is focused on transcripts
  useEffect(() => {
    const prevId = prevActiveTranscriptIdRef.current;
    prevActiveTranscriptIdRef.current = activeTranscriptId;

    if (!isPlaying || !activeTranscriptId || isFullscreen || lightboxFrame) {
      return;
    }
    if (typeof document !== "undefined" && document.visibilityState !== "visible") {
      return;
    }

    const panelEl = scrollContainerRef.current;
    if (!panelEl) return;

    const activeEl = document.activeElement;
    if (
      (activeEl && activeEl !== document.body && !panelEl.contains(activeEl)) ||
      activeEl instanceof HTMLInputElement ||
      activeEl instanceof HTMLTextAreaElement ||
      activeEl instanceof HTMLSelectElement ||
      (activeEl instanceof HTMLElement && activeEl.isContentEditable)
    ) {
      return;
    }

    const containerRect = panelEl.getBoundingClientRect();
    if (
      hasVideo &&
      showVideo &&
      videoStageRef.current &&
      videoStageRef.current.getBoundingClientRect().bottom >
        containerRect.top + 24
    ) {
      return;
    }

    const card = document.getElementById(
      `transcript-card-${activeTranscriptId}`,
    );
    if (!card) return;
    const prevCard = prevId
      ? document.getElementById(`transcript-card-${prevId}`)
      : null;

    const isVisibleInContainer = (el: HTMLElement) => {
      const rect = el.getBoundingClientRect();
      return (
        rect.bottom > containerRect.top + 8 &&
        rect.top < containerRect.bottom - 8
      );
    };

    const cardRect = card.getBoundingClientRect();
    if (
      cardRect.top >= containerRect.top &&
      cardRect.bottom <= containerRect.bottom
    ) {
      return;
    }

    if (!isVisibleInContainer(card) && !(prevCard && isVisibleInContainer(prevCard))) {
      return;
    }

    const padding = 12;
    const targetTop =
      cardRect.bottom > containerRect.bottom - padding
        ? panelEl.scrollTop + (cardRect.bottom - containerRect.bottom) + padding
        : panelEl.scrollTop + (cardRect.top - containerRect.top) - padding;

    panelEl.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
  }, [
    isPlaying,
    activeTranscriptId,
    isFullscreen,
    lightboxFrame,
    hasVideo,
    showVideo,
  ]);

  const handlePlayPause = useCallback(() => {
    const master = hasAudio ? audioRef.current : videoRef.current;
    if (!master) return;
    if (isPlaying) {
      master.pause();
    } else {
      master.play().catch((err) => console.error("Playback failed:", err));
    }
  }, [hasAudio, isPlaying]);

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

  const handleSkip = useCallback(
    (seconds: number) => {
      const target = Math.max(
        0,
        Math.min(
          duration || currentTime + Math.max(0, seconds),
          currentTime + seconds,
        ),
      );
      applySeek(target, false);
    },
    [duration, currentTime, applySeek],
  );

  // Fullscreen keyboard shortcuts (Space, ArrowLeft, ArrowRight)
  useEffect(() => {
    if (!isFullscreen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "BUTTON" || tag === "TEXTAREA") return;
      if (e.code === "Space") {
        e.preventDefault();
        handlePlayPause();
        revealFsControls();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        handleSkip(-5);
        revealFsControls();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        handleSkip(5);
        revealFsControls();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isFullscreen, handlePlayPause, handleSkip, revealFsControls]);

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
      const fsEl =
        document.fullscreenElement ??
        (document as WebkitDocument).webkitFullscreenElement;
      if (fsEl) {
        await document.exitFullscreen();
      } else if (el.requestFullscreen) {
        await el.requestFullscreen();
      }
    } catch (err) {
      console.warn("Fullscreen failed:", err);
    }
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
  const formatTime = (secs: number) =>
    formatMsToTime(isNaN(secs) ? 0 : Math.round(secs * 1000));

  return (
    <div
      ref={scrollContainerRef}
      className="flex-1 min-h-0 flex flex-col bg-neutral-900 text-white min-w-0 overflow-y-auto"
    >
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

      {/* Synchronized Video Stage */}
      {hasVideo && (
        <div ref={videoStageRef} className="px-4 sm:px-6 pt-3 shrink-0">
          <div className="bg-neutral-950/90 border border-white/10 rounded-2xl overflow-hidden shadow-xl">
            {/* Stage Toolbar */}
            <div className="px-3 sm:px-4 py-2 border-b border-white/10 flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-xs font-bold text-neutral-200 whitespace-nowrap">
                  🎬 Video
                </span>
                {videoSegments.length > 1 && activeSegmentIndex !== -1 && (
                  <span className="text-[0.625rem] px-1.5 py-0.5 rounded bg-neutral-800 text-neutral-400 font-mono">
                    Part {activeSegmentIndex + 1}/{videoSegments.length}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1.5 flex-wrap">
                <div
                  role="group"
                  aria-label="Video visibility"
                  className="flex bg-neutral-900 border border-white/5 p-0.5 rounded-lg"
                >
                  <button
                    type="button"
                    aria-pressed={showVideo}
                    onClick={() => setShowVideo(true)}
                    className={`px-2.5 py-0.5 rounded text-[0.625rem] font-bold transition-colors cursor-pointer ${
                      showVideo
                        ? "bg-violet-600 text-white"
                        : "text-neutral-400 hover:text-white"
                    }`}
                  >
                    Show
                  </button>
                  <button
                    type="button"
                    aria-pressed={!showVideo}
                    onClick={() => setShowVideo(false)}
                    className={`px-2.5 py-0.5 rounded text-[0.625rem] font-bold transition-colors cursor-pointer ${
                      !showVideo
                        ? "bg-violet-600 text-white"
                        : "text-neutral-400 hover:text-white"
                    }`}
                  >
                    Hide
                  </button>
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
                {canPip && showVideo && (
                  <button
                    type="button"
                    onClick={handleTogglePip}
                    title="Picture in Picture"
                    className="px-2 py-1 rounded-lg text-[0.625rem] font-bold bg-neutral-900 border border-white/10 text-neutral-300 hover:text-white cursor-pointer"
                  >
                    PiP
                  </button>
                )}
                {showVideo && (
                  <button
                    type="button"
                    onClick={handleToggleFullscreen}
                    title="Fullscreen"
                    className="px-2 py-1 rounded-lg text-[0.625rem] font-bold bg-neutral-900 border border-white/10 text-neutral-300 hover:text-white cursor-pointer"
                  >
                    ⛶
                  </button>
                )}
              </div>
            </div>

            {showVideo && (
              <div
                ref={videoContainerRef}
                onPointerMove={
                  isFullscreen
                    ? (e) => {
                        const prev = lastPointerPosRef.current;
                        if (
                          !prev ||
                          Math.hypot(e.clientX - prev.x, e.clientY - prev.y) > 1
                        ) {
                          lastPointerPosRef.current = {
                            x: e.clientX,
                            y: e.clientY,
                          };
                          revealFsControls();
                        }
                      }
                    : undefined
                }
                onPointerEnter={isFullscreen ? revealFsControls : undefined}
                onPointerDown={
                  isFullscreen
                    ? (e) => {
                        lastPointerTypeRef.current = e.pointerType;
                        revealFsControls();
                      }
                    : undefined
                }
                onPointerLeave={
                  isFullscreen
                    ? () => {
                        isHoveringFsControlsRef.current = false;
                        if (
                          isPlaying &&
                          hasActiveSegment &&
                          !isInteractingFsControlsRef.current
                        ) {
                          scheduleFsHide(600);
                        }
                      }
                    : undefined
                }
                onFocusCapture={isFullscreen ? revealFsControls : undefined}
                className={`relative isolate bg-black flex items-center justify-center overflow-hidden ${
                  isFullscreen
                    ? `w-full h-full max-h-none aspect-auto ${isPlaying && !showFsControls ? "cursor-none" : ""}`
                    : "w-full max-h-[42vh] aspect-video mx-auto"
                }`}
              >
                {activeSegment ? (
                  <video
                    ref={videoRef}
                    src={activeSegment.url}
                    muted={hasAudio ? true : isMuted}
                    playsInline
                    onClick={
                      isFullscreen
                        ? () => {
                            if (
                              lastPointerTypeRef.current === "touch" &&
                              !showFsControls
                            ) {
                              revealFsControls();
                              return;
                            }
                            handlePlayPause();
                            revealFsControls();
                          }
                        : undefined
                    }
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
                    className={`relative z-0 block w-full h-full object-contain ${isFullscreen && !(isPlaying && !showFsControls) ? "cursor-pointer" : ""}`}
                  />
                ) : (
                  <div className="relative z-10 flex flex-col items-center justify-center gap-2 p-6 text-center text-neutral-400">
                    <span className="text-sm font-medium">
                      No video at {formatMsToTime(timeMs)}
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
                  <div
                    className={`pointer-events-none absolute inset-x-4 z-20 flex justify-center transition-all ${
                      isFullscreen
                        ? showFsControls
                          ? "bottom-28"
                          : "bottom-6"
                        : "bottom-3"
                    }`}
                  >
                    <div className="max-w-[90%] px-3 py-1.5 rounded-lg bg-black/80 text-white text-xs sm:text-sm font-medium text-center shadow-lg">
                      <span className="text-violet-300 font-bold mr-1.5">
                        S{activeTranscript.speakerId}:
                      </span>
                      <span>{activeTranscript.text}</span>
                    </div>
                  </div>
                )}

                {/* Fullscreen Playback Controls Overlay */}
                {isFullscreen && showFsControls && (
                  <div
                    aria-label="Fullscreen playback controls"
                    onClick={(e) => e.stopPropagation()}
                    onPointerEnter={() => {
                      isHoveringFsControlsRef.current = true;
                      clearFsHideTimer();
                      setShowFsControls(true);
                    }}
                    onPointerLeave={() => {
                      isHoveringFsControlsRef.current = false;
                      scheduleFsHide(2000);
                    }}
                    onPointerDown={() => {
                      isInteractingFsControlsRef.current = true;
                      clearFsHideTimer();
                      setShowFsControls(true);
                    }}
                    className="absolute inset-x-0 bottom-0 z-30 [transform:translate3d(0,0,0)] px-5 pt-10 pb-4 bg-gradient-to-t from-black/95 via-black/75 to-transparent text-white flex flex-col gap-2.5"
                  >
                    {/* Timeline */}
                    <div className="flex items-center gap-3">
                      <span className="text-xs font-mono text-neutral-200 w-11 text-right">
                        {formatTime(currentTime)}
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={duration || 100}
                        step={0.1}
                        value={currentTime}
                        onChange={handleTimelineChange}
                        aria-label="Fullscreen playback timeline"
                        className="flex-1 h-1.5 bg-white/25 rounded-lg appearance-none cursor-pointer accent-violet-500 focus:outline-none"
                      />
                      <span className="text-xs font-mono text-neutral-200 w-11 text-left">
                        {formatTime(duration)}
                      </span>
                    </div>

                    {/* Buttons Row */}
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => handleSkip(-5)}
                          title="Rewind 5s"
                          className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white text-xs cursor-pointer"
                        >
                          ⏪
                        </button>
                        <button
                          type="button"
                          onClick={handlePlayPause}
                          title={isPlaying ? "Pause" : "Play"}
                          className="w-9 h-9 rounded-full bg-violet-600 hover:bg-violet-500 text-white text-sm flex items-center justify-center cursor-pointer"
                        >
                          {isPlaying ? "⏸️" : "▶️"}
                        </button>
                        <button
                          type="button"
                          onClick={handleStop}
                          title="Stop & Reset"
                          className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white text-xs cursor-pointer"
                        >
                          ⏹️
                        </button>
                        <button
                          type="button"
                          onClick={() => handleSkip(5)}
                          title="Forward 5s"
                          className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white text-xs cursor-pointer"
                        >
                          ⏩
                        </button>
                        <div className="flex items-center gap-2 ml-2">
                          <button
                            type="button"
                            onClick={() => setIsMuted(!isMuted)}
                            title={isMuted ? "Unmute" : "Mute"}
                            className="px-2 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white text-xs cursor-pointer"
                          >
                            {isMuted || volume === 0
                              ? "🔇"
                              : volume < 0.5
                                ? "🔉"
                                : "🔊"}
                          </button>
                          <input
                            type="range"
                            min={0}
                            max={1}
                            step={0.05}
                            value={isMuted ? 0 : volume}
                            onChange={(e) => {
                              setVolume(parseFloat(e.target.value));
                              setIsMuted(false);
                            }}
                            aria-label="Fullscreen volume slider"
                            className="w-20 h-1 bg-white/25 rounded-lg appearance-none cursor-pointer accent-violet-500"
                          />
                        </div>
                      </div>

                      <div className="flex items-center gap-2">
                        <div className="flex bg-black/50 border border-white/15 p-0.5 rounded-lg">
                          {SPEED_RATES.map((rate) => (
                            <button
                              key={rate}
                              type="button"
                              onClick={() => setPlaybackRate(rate)}
                              className={`px-2 py-1 rounded text-[0.625rem] font-bold cursor-pointer ${
                                playbackRate === rate
                                  ? "bg-violet-600 text-white"
                                  : "text-neutral-300 hover:text-white"
                              }`}
                            >
                              {rate}x
                            </button>
                          ))}
                        </div>
                        <button
                          type="button"
                          onClick={() => setShowCaptions((prev) => !prev)}
                          aria-pressed={showCaptions}
                          className={`px-2.5 py-1.5 rounded-lg text-xs font-bold border cursor-pointer ${
                            showCaptions
                              ? "bg-violet-600/40 border-violet-400/60 text-white"
                              : "bg-white/10 border-white/15 text-neutral-300 hover:text-white"
                          }`}
                        >
                          CC
                        </button>
                        <button
                          type="button"
                          onClick={handleToggleFullscreen}
                          title="Exit Fullscreen"
                          className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white text-xs font-bold cursor-pointer"
                        >
                          ✕ Exit
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Main Control Panel Card */}
      <div className="px-4 sm:px-6 py-3 shrink-0">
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

      {/* Video Moments Timeline Strip */}
      <VideoFrameStrip
        frames={videoFrames}
        activeFrameId={activeFrame?.id ?? null}
        onSelectFrame={(frame) => applySeek(frame.timestamp / 1000, false)}
        onInspectFrame={setLightboxFrame}
      />

      {/* Transcript List (scrolls naturally with the panel so all segments stay reachable) */}
      <div className="px-4 sm:px-6 pt-3 pb-16 flex flex-col gap-3">
        {transcripts.length === 0 ? (
          <div className="flex flex-col items-center justify-center text-neutral-500 text-center py-12">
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
                  ? findNearestFrame(videoFrames, transcript.startTimestamp, {
                      endTimestampMs: transcript.endTimestamp,
                      videoRanges: effectiveVideoRanges,
                    })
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
