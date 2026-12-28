"use client";

import React, { useRef, useEffect, useState, useSyncExternalStore } from "react";
import { useAppSelector } from "../lib/store/storeHooks";
import { VideoFrame } from "../lib/services/db";
import { AudioCaptureManager } from "../lib/services/audioCapture";
import {
  findNearestFrame,
  screenVideoManager,
  ScreenVideoManager,
} from "../lib/services/screenVideo";
import {
  generateSrtContent,
  downloadFile,
  triggerBlobDownload,
} from "../lib/utils/exportUtils";
import { getDefaultSessionTitle } from "../lib/utils/transcriptUtils";

import ExportDropdown from "./molecules/ExportDropdown";
import TranscriptBlock from "./molecules/TranscriptBlock";
import RecordingControls from "./molecules/RecordingControls";
import ScreenFrameStrip from "./molecules/ScreenFrameStrip";
import FrameLightboxModal from "./molecules/FrameLightboxModal";
import WarningBanner from "./atoms/WarningBanner";

interface TranscriptPanelProps {
  onRenameSession: (title: string) => void;
  startRecording: () => void;
  stopRecording: () => void;
  toggleScreenVideo: () => void;
  captureScreenMoment: () => void;
  onAskAiAboutFrame: (frame: VideoFrame) => void;
  onJumpToPlayback: (timestampMs: number) => void;
}

const SCROLL_BOTTOM_THRESHOLD = 60; // px from bottom

export default function TranscriptPanel({
  onRenameSession,
  startRecording,
  stopRecording,
  toggleScreenVideo,
  captureScreenMoment,
  onAskAiAboutFrame,
  onJumpToPlayback,
}: TranscriptPanelProps) {
  const activeSession = useAppSelector(
    (state) => state.persistence.activeSession,
  );
  const videoFrames = useAppSelector((state) => state.persistence.videoFrames);
  const hasVideo = useAppSelector((state) => state.persistence.hasVideo);
  const transcripts = useAppSelector(
    (state) => state.transcription.transcripts,
  );
  const enableScreenVideo = useAppSelector(
    (state) => state.config.enableScreenVideo,
  );
  const {
    isRecording,
    streamHealth,
    isReconnecting,
    keepAliveActive,
    isCapturingVideo,
    streamError,
  } = useAppSelector((state) => state.mediaControl);

  const hasDisplayMedia = useSyncExternalStore(
    () => () => {},
    () => Boolean(navigator.mediaDevices?.getDisplayMedia),
    () => true,
  );

  const containerRef = useRef<HTMLDivElement>(null);
  const liveVideoRef = useRef<HTMLVideoElement>(null);
  const [exportingAudio, setExportingAudio] = useState(false);
  const [exportingVideo, setExportingVideo] = useState(false);
  const [previewExpanded, setPreviewExpanded] = useState(true);
  const [lightboxFrame, setLightboxFrame] = useState<VideoFrame | null>(null);
  const isAutoScrollLocked = useRef(true);
  const pinKey = `${activeSession?.id ?? ""}:${isRecording}`;
  const [unpinnedKey, setUnpinnedKey] = useState<string | null>(null);
  const showScrollBottom = unpinnedKey === pinKey;

  // Attach live screen MediaStream to preview video element
  useEffect(() => {
    const el = liveVideoRef.current;
    if (!el) return;
    if (isCapturingVideo && previewExpanded) {
      el.srcObject = screenVideoManager.getLiveStream();
      el.play().catch(() => {});
    } else {
      el.srcObject = null;
    }
  }, [isCapturingVideo, previewExpanded]);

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
  const baseFilename =
    (activeSession.title || defaultTitle)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "session";

  const handleExportSrt = () =>
    downloadFile(
      generateSrtContent(transcripts),
      `${baseFilename}-transcript.srt`,
      "text/srt",
    );

  const handleExportJson = () =>
    downloadFile(
      JSON.stringify(transcripts, null, 2),
      `${baseFilename}-transcript.json`,
      "application/json",
    );

  const handleExportAudio = async () => {
    setExportingAudio(true);
    try {
      const url = await AudioCaptureManager.getSessionAudioWavUrl(
        activeSession.id,
      );
      if (!url) {
        alert("No audio recorded for this session yet.");
        return;
      }
      triggerBlobDownload(url, `${baseFilename}.wav`);
    } catch (e) {
      console.error("Failed to compile audio for export:", e);
      alert("Failed to export audio.");
    } finally {
      setExportingAudio(false);
    }
  };

  const handleExportVideo = async () => {
    setExportingVideo(true);
    try {
      const ok = await ScreenVideoManager.exportSessionVideos(
        activeSession.id,
        baseFilename,
      );
      if (!ok) {
        alert("No screen video recorded for this session yet.");
      }
    } catch (e) {
      console.error("Failed to compile video for export:", e);
      alert("Failed to export screen video.");
    } finally {
      setExportingVideo(false);
    }
  };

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
        <ExportDropdown
          onExportAudio={handleExportAudio}
          onExportVideo={handleExportVideo}
          onExportSrt={handleExportSrt}
          onExportJson={handleExportJson}
          exportingAudio={exportingAudio}
          exportingVideo={exportingVideo}
          hasTranscripts={transcripts.length > 0}
          hasVideo={hasVideo}
        />
      </div>

      {streamError && (
        <WarningBanner type="error">
          <strong>Stream Error:</strong> {streamError}
        </WarningBanner>
      )}

      {/* Live Screen Preview Bar */}
      {isCapturingVideo && (
        <div className="px-4 sm:px-6 py-3 border-b border-white/10 bg-neutral-950/70 flex flex-col gap-2 shrink-0">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2">
              <span className="inline-block w-2 h-2 rounded-full bg-red-500 animate-pulse" />
              <span className="text-[0.6875rem] font-bold uppercase tracking-wider text-red-300">
                Live Screen
              </span>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={captureScreenMoment}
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
              <button
                type="button"
                onClick={toggleScreenVideo}
                className="px-2.5 py-1 rounded-lg bg-red-950/60 hover:bg-red-900/70 border border-red-500/30 text-red-200 text-xs font-semibold cursor-pointer transition-colors"
              >
                Stop Screen
              </button>
            </div>
          </div>
          {previewExpanded && (
            <div className="w-full max-w-sm aspect-video rounded-xl overflow-hidden border border-white/10 bg-black">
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

      {/* Screen Moments Strip */}
      <ScreenFrameStrip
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
        enableScreenVideo={enableScreenVideo}
        isCapturingVideo={isCapturingVideo}
        hasDisplayMedia={hasDisplayMedia}
        onToggleScreenVideo={toggleScreenVideo}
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
