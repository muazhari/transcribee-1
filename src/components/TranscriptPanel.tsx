"use client";

import { useRef, useEffect, useState, useMemo, useSyncExternalStore } from "react";
import { useAppSelector } from "../lib/store/storeHooks";
import { VideoFrame } from "../lib/services/db";
import { AudioCaptureManager } from "../lib/services/audioCapture";
import {
  findNearestFrame,
  videoCaptureManager,
} from "../lib/services/videoCapture";
import { getDefaultSessionTitle } from "../lib/utils/transcriptUtils";

import TranscriptBlock from "./molecules/TranscriptBlock";
import RecordingControls from "./molecules/RecordingControls";
import VideoFrameStrip from "./molecules/VideoFrameStrip";
import FrameLightboxModal from "./molecules/FrameLightboxModal";
import WarningBanner from "./atoms/WarningBanner";
import Button from "./atoms/Button";

interface TranscriptPanelProps {
  onRenameSession: (title: string) => void;
  startRecording: () => void;
  stopRecording: () => void;
  toggleVideoCapture: () => void;
  captureVideoMoment: () => void;
  onAskAiAboutFrame: (frame: VideoFrame) => void;
  onJumpToPlayback: (timestampMs: number) => void;
}

const SCROLL_BOTTOM_THRESHOLD = 60; // px from bottom

export default function TranscriptPanel({
  onRenameSession,
  startRecording,
  stopRecording,
  toggleVideoCapture,
  captureVideoMoment,
  onAskAiAboutFrame,
  onJumpToPlayback,
}: TranscriptPanelProps) {
  const activeSession = useAppSelector(
    (state) => state.persistence.activeSession,
  );
  const videoFrames = useAppSelector((state) => state.persistence.videoFrames);
  const videoRanges = useAppSelector((state) => state.persistence.videoRanges);
  const transcripts = useAppSelector(
    (state) => state.transcription.transcripts,
  );
  const enableVideoCapture = useAppSelector(
    (state) => state.config.enableVideoCapture,
  );
  const videoCaptureSource = useAppSelector(
    (state) => state.config.videoCaptureSource,
  );
  const {
    isRecording,
    streamHealth,
    isReconnecting,
    keepAliveActive,
    isCapturingVideo,
    videoStreamVersion,
    videoMomentStatus,
    streamError,
  } = useAppSelector((state) => state.mediaControl);

  const hasDisplayMedia = useSyncExternalStore(
    () => () => {},
    () => Boolean(navigator.mediaDevices?.getDisplayMedia),
    () => true,
  );
  const hasUserMedia = useSyncExternalStore(
    () => () => {},
    () => Boolean(navigator.mediaDevices?.getUserMedia),
    () => true,
  );
  const canCaptureVideo =
    videoCaptureSource === "camera" ? hasUserMedia : hasDisplayMedia;

  const containerRef = useRef<HTMLDivElement>(null);
  const liveVideoRef = useRef<HTMLVideoElement>(null);
  const [previewExpanded, setPreviewExpanded] = useState(true);
  const [lightboxFrame, setLightboxFrame] = useState<VideoFrame | null>(null);
  const isAutoScrollLocked = useRef(true);
  const pinKey = `${activeSession?.id ?? ""}:${isRecording}`;
  const [unpinnedKey, setUnpinnedKey] = useState<string | null>(null);
  const showScrollBottom = unpinnedKey === pinKey;

  const nearestFrameByTranscriptId = useMemo(() => {
    const map = new Map<string, VideoFrame | undefined>();
    if (videoFrames.length === 0) return map;
    for (const t of transcripts) {
      map.set(
        t.id,
        findNearestFrame(videoFrames, t.startTimestamp, {
          endTimestampMs: t.endTimestamp,
          videoRanges,
        }),
      );
    }
    return map;
  }, [transcripts, videoFrames, videoRanges]);

  // Attach live video MediaStream to preview video element
  useEffect(() => {
    const el = liveVideoRef.current;
    if (!el) return;
    if (isCapturingVideo && previewExpanded) {
      const stream = videoCaptureManager.getLiveStream();
      if (el.srcObject !== stream) {
        el.srcObject = stream;
      }
      el.play().catch(() => {});
    } else {
      el.srcObject = null;
    }
  }, [isCapturingVideo, previewExpanded, videoStreamVersion]);

  const scrollToBottom = () => {
    isAutoScrollLocked.current = true;
    setUnpinnedKey(null);
    const el = containerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  // Auto-scroll when new transcripts or tokens arrive, unless user has scrolled up
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !isAutoScrollLocked.current) return;
    el.scrollTop = el.scrollHeight;
  }, [transcripts]);

  // Re-pin scroll to bottom when session changes or recording starts
  useEffect(() => {
    isAutoScrollLocked.current = true;
    const el = containerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [activeSession?.id, isRecording]);

  if (!activeSession) {
    return (
      <div className="flex-1 h-full flex flex-col bg-neutral-900 text-white justify-center items-center p-8 text-neutral-500">
        <span className="text-4xl mb-3">🎙️</span>
        <h3 className="font-bold text-lg text-neutral-400">
          Ready to transcribe
        </h3>
        <p className="text-neutral-500 text-sm max-w-sm mt-1 text-center">
          Select an existing session from the session panel or click &quot;New
          Session&quot; to start recording and transcribing in real-time.
        </p>
      </div>
    );
  }

  const handleScroll = () => {
    const el = containerRef.current;
    if (!el) return;
    const isAtBottom =
      el.scrollHeight - el.scrollTop - el.clientHeight < SCROLL_BOTTOM_THRESHOLD;
    isAutoScrollLocked.current = isAtBottom;
    setUnpinnedKey(!isAtBottom && transcripts.length > 0 ? pinKey : null);
  };

  const handleTranscriptClick = (startTimestamp: number, endTimestamp: number) =>
    AudioCaptureManager.playTokenAudio(
      activeSession.id,
      startTimestamp,
      endTimestamp,
    );

  const defaultTitle = getDefaultSessionTitle(activeSession.createdAt);
  const sourceIcon = videoCaptureSource === "camera" ? "📷" : "🖥️";
  const sourceLabel = videoCaptureSource === "camera" ? "Camera" : "Screen";

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-neutral-900 text-white min-w-0 overflow-hidden">
      {/* Session Title Header */}
      <div className="px-6 pt-5 pb-4 border-b border-white/10 flex items-center gap-3 min-w-0">
        <input
          type="text"
          value={activeSession.title || ""}
          onChange={(e) => onRenameSession(e.target.value)}
          placeholder={defaultTitle}
          className="text-lg font-bold bg-transparent border-b border-transparent hover:border-white/20 focus:border-violet-500 focus:outline-none py-0.5 min-w-0 flex-1 text-white placeholder-neutral-500 transition-colors truncate"
        />
        {canCaptureVideo && (
          <Button
            type="button"
            onClick={toggleVideoCapture}
            variant={isCapturingVideo ? "danger" : "secondary"}
            size="sm"
            aria-pressed={isRecording ? isCapturingVideo : enableVideoCapture}
            title={
              isRecording
                ? isCapturingVideo
                  ? "Stop video capture"
                  : `Start ${sourceLabel.toLowerCase()} video capture`
                : `Toggle video capture (${sourceLabel})`
            }
            className={`shrink-0 !px-3.5 !py-2 !rounded-xl text-xs font-bold border whitespace-nowrap ${
              !isRecording && enableVideoCapture
                ? "!bg-violet-600/20 !border-violet-500/50 !text-violet-200 hover:!bg-violet-600/30"
                : ""
            }`}
          >
            <span>{isCapturingVideo ? "⏹️" : sourceIcon}</span>
            <span>
              {isRecording
                ? isCapturingVideo
                  ? "Stop Video"
                  : "Start Video"
                : enableVideoCapture
                  ? "Video: On"
                  : "Video: Off"}
            </span>
          </Button>
        )}
      </div>

      {streamError && (
        <WarningBanner type="error">
          <strong>Stream Error:</strong> {streamError}
        </WarningBanner>
      )}

      {isCapturingVideo && videoMomentStatus?.method === "offline-fallback" && (
        <WarningBanner type="warning">
          <strong>Video Moments Fallback:</strong>{" "}
          {videoMomentStatus.model ?? "Decision API"} failed
          {videoMomentStatus.fallbackReason
            ? ` (${videoMomentStatus.fallbackReason})`
            : ""}{" "}
          — using offline capture.
        </WarningBanner>
      )}

      {isCapturingVideo &&
        videoMomentStatus?.method === "online" &&
        videoMomentStatus.fallbackReason && (
          <WarningBanner type="warning">
            <strong>Video Moments Error:</strong>{" "}
            {videoMomentStatus.model ?? "Decision API"} failed (
            {videoMomentStatus.fallbackReason}) — auto-capture skipped.
          </WarningBanner>
        )}

      {/* Live Video Preview Bar */}
      {isCapturingVideo && (
        <div className="px-4 sm:px-6 py-3 border-b border-white/10 bg-neutral-950/70 flex flex-col gap-2 shrink-0">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="inline-block w-2 h-2 rounded-full bg-red-500 animate-pulse" />
              <span className="text-[0.6875rem] font-bold uppercase tracking-wider text-red-300">
                Live Video
              </span>
              <span className="px-1.5 py-0.5 rounded bg-neutral-800 border border-white/10 text-[0.625rem] font-semibold text-neutral-300">
                {sourceLabel}
              </span>
              {videoMomentStatus && (
                <span
                  data-testid="video-moment-method-badge"
                  title={
                    videoMomentStatus.method === "online"
                      ? videoMomentStatus.fallbackReason
                        ? `${videoMomentStatus.model ?? "Decision API"} failed: ${videoMomentStatus.fallbackReason}`
                        : `Video moments evaluated online with ${videoMomentStatus.model ?? "Decision API"}`
                      : videoMomentStatus.method === "offline-fallback"
                        ? `${videoMomentStatus.model ?? "Decision API"} failed${videoMomentStatus.fallbackReason ? `: ${videoMomentStatus.fallbackReason}` : ""} — fell back to offline detection`
                        : "Video moments evaluated offline"
                  }
                  className={`px-1.5 py-0.5 rounded border text-[0.625rem] font-semibold whitespace-nowrap ${
                    videoMomentStatus.method === "online" &&
                    !videoMomentStatus.fallbackReason
                      ? "bg-violet-950/60 border-violet-500/40 text-violet-200"
                      : videoMomentStatus.method === "offline-fallback" ||
                          (videoMomentStatus.method === "online" &&
                            videoMomentStatus.fallbackReason)
                        ? "bg-orange-950/60 border-orange-500/40 text-orange-200"
                        : "bg-neutral-800 border-white/10 text-neutral-300"
                  }`}
                >
                  {videoMomentStatus.method === "online"
                    ? `${videoMomentStatus.fallbackReason ? "⚠️" : "✨"} ${videoMomentStatus.model ?? "Online"}`
                    : videoMomentStatus.method === "offline-fallback"
                      ? "⚠️ Offline Fallback"
                      : "⚡ Offline"}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={captureVideoMoment}
                className="px-2.5 py-1 rounded-lg bg-violet-600/20 hover:bg-violet-600/35 border border-violet-500/40 text-violet-200 text-xs font-semibold cursor-pointer transition-colors"
              >
                📸 Capture Moment
              </button>
              <button
                type="button"
                onClick={() => setPreviewExpanded((prev) => !prev)}
                className="px-2.5 py-1 rounded-lg bg-neutral-800 hover:bg-neutral-700 border border-white/10 text-neutral-300 text-xs font-semibold cursor-pointer transition-colors"
              >
                {previewExpanded ? "Collapse" : "Expand"}
              </button>
            </div>
          </div>
          {previewExpanded && (
            <div className="w-full max-h-[36vh] aspect-video mx-auto rounded-xl overflow-hidden border border-white/10 bg-black flex items-center justify-center">
              <video
                ref={liveVideoRef}
                autoPlay
                muted
                playsInline
                className="w-full h-full object-contain"
              />
            </div>
          )}
        </div>
      )}

      {/* Video Moments Strip */}
      <VideoFrameStrip
        frames={videoFrames}
        onSelectFrame={setLightboxFrame}
      />

      {/* Live Transcript Content Panel */}
      <div className="flex-1 min-h-0 relative flex flex-col">
        <div
          ref={containerRef}
          onScroll={handleScroll}
          className="flex-1 overflow-y-auto p-6 flex flex-col gap-6"
        >
          {transcripts.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center text-neutral-500 text-center py-16">
              <span className="text-2xl animate-bounce mb-3">💬</span>
              <p className="text-sm max-w-xs">
                Listening for transcription... Start speaking or turn on system
                audio output.
              </p>
            </div>
          ) : (
            transcripts.map((transcript) => (
              <TranscriptBlock
                key={transcript.id}
                transcript={transcript}
                onPlaySegment={handleTranscriptClick}
                nearestFrame={nearestFrameByTranscriptId.get(transcript.id)}
                onInspectFrame={setLightboxFrame}
              />
            ))
          )}
        </div>

        {/* Floating jump to latest button */}
        {showScrollBottom && transcripts.length > 0 && (
          <button
            onClick={scrollToBottom}
            className="absolute bottom-4 right-6 bg-violet-600 hover:bg-violet-500 text-white text-xs font-semibold px-3 py-1.5 rounded-full shadow-lg shadow-violet-950/40 flex items-center gap-1.5 transition-all z-10 cursor-pointer"
          >
            <span>↓ Jump to latest</span>
          </button>
        )}
      </div>

      {/* Dashboard Recording controls */}
      <RecordingControls
        isRecording={isRecording}
        onStartStop={() => (isRecording ? stopRecording() : startRecording())}
        streamHealth={streamHealth}
        isReconnecting={isReconnecting}
        keepAliveActive={keepAliveActive}
      />

      {/* Frame Lightbox Modal */}
      <FrameLightboxModal
        frames={videoFrames}
        activeFrame={lightboxFrame}
        transcripts={transcripts}
        onChangeFrame={setLightboxFrame}
        onClose={() => setLightboxFrame(null)}
        onAskAi={onAskAiAboutFrame}
        onJumpToPlayback={onJumpToPlayback}
      />
    </div>
  );
}
