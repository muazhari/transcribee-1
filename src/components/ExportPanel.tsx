"use client";

import React, { useEffect, useState } from "react";
import { useAppSelector } from "../lib/store/storeHooks";
import { AudioCaptureManager } from "../lib/services/audioCapture";
import {
  getVideoTimeRanges,
  VideoCaptureManager,
} from "../lib/services/videoCapture";
import { db } from "../lib/services/db";
import {
  generateSrtContent,
  downloadFile,
  triggerBlobDownload,
} from "../lib/utils/exportUtils";
import { getDefaultSessionTitle } from "../lib/utils/transcriptUtils";
import Button from "./atoms/Button";

export default function ExportPanel() {
  const activeSession = useAppSelector(
    (state) => state.persistence.activeSession,
  );
  const hasVideo = useAppSelector((state) => state.persistence.hasVideo);
  const videoRanges = useAppSelector((state) => state.persistence.videoRanges);
  const transcripts = useAppSelector(
    (state) => state.transcription.transcripts,
  );
  const isRecording = useAppSelector((state) => state.mediaControl.isRecording);

  const [hasAudio, setHasAudio] = useState(false);
  const [dbVideoPartCount, setDbVideoPartCount] = useState(0);
  const [exportingAudio, setExportingAudio] = useState(false);
  const [exportingVideo, setExportingVideo] = useState(false);
  const [includeSubtitles, setIncludeSubtitles] = useState(true);
  const [stitchVideoParts, setStitchVideoParts] = useState(true);

  const activeSessionId = activeSession?.id;

  useEffect(() => {
    let active = true;
    if (!activeSessionId) {
      Promise.resolve().then(() => {
        setHasAudio(false);
        setDbVideoPartCount(0);
      });
      return;
    }
    Promise.all([
      db.hasAudioChunks(activeSessionId),
      db.getSessionVideoChunks(activeSessionId),
    ])
      .then(([exists, videoChunks]) => {
        if (!active) return;
        setHasAudio(exists);
        setDbVideoPartCount(getVideoTimeRanges(videoChunks).length);
      })
      .catch(() => {
        if (!active) return;
        setHasAudio(false);
        setDbVideoPartCount(0);
      });
    return () => {
      active = false;
    };
  }, [activeSessionId, isRecording]);

  if (!activeSession) {
    return (
      <div className="flex-1 h-full flex flex-col bg-neutral-900 text-white justify-center items-center p-8 text-neutral-500">
        <span className="text-4xl mb-3">📥</span>
        <h3 className="font-bold text-lg text-neutral-400">Ready to export</h3>
        <p className="text-neutral-500 text-sm max-w-sm mt-1 text-center">
          Select a session from the session list to export audio, video, and
          transcripts.
        </p>
      </div>
    );
  }

  const defaultTitle = getDefaultSessionTitle(activeSession.createdAt);
  const displayTitle = activeSession.title || defaultTitle;
  const baseFilename =
    displayTitle
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "session";

  const videoPartCount = Math.max(dbVideoPartCount, videoRanges.length);
  const effectiveHasVideo = hasVideo || videoPartCount > 0;
  const effectiveIncludeSubtitles = includeSubtitles && transcripts.length > 0;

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
      setHasAudio(true);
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
      const ok = await VideoCaptureManager.exportSessionVideos(
        activeSession.id,
        baseFilename,
        {
          withSubtitles: effectiveIncludeSubtitles,
          transcripts,
          stitchParts: stitchVideoParts,
        },
      );
      if (!ok) {
        alert("No video recorded for this session yet.");
      }
    } catch (e) {
      console.error("Failed to export video:", e);
      alert("Failed to export video.");
    } finally {
      setExportingVideo(false);
    }
  };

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

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-neutral-900 text-white min-w-0 overflow-y-auto">
      {/* Header */}
      <div className="px-6 pt-5 pb-4 border-b border-white/10 shrink-0">
        <h2 className="text-lg font-bold text-white truncate">
          Export Session
        </h2>
        <p className="text-xs text-neutral-400 mt-0.5 truncate">
          {displayTitle} · {transcripts.length}{" "}
          {transcripts.length === 1 ? "segment" : "segments"}
        </p>
      </div>

      {/* Export Cards */}
      <div className="p-4 sm:p-6 flex flex-col gap-4 max-w-2xl w-full mx-auto">
        {/* Video Card */}
        <section className="p-5 rounded-2xl bg-neutral-950/80 border border-white/10 flex flex-col gap-4 shadow-lg">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <span>🎬</span>
                <span>Video Recording (.webm)</span>
              </h3>
              <p className="text-xs text-neutral-400 mt-1">
                {effectiveHasVideo && videoPartCount > 1
                  ? `${videoPartCount} video parts recorded. Export stitched into one WebM or as separate part files, optionally with embedded subtitles (no burn-in).`
                  : effectiveHasVideo
                    ? "Export captured video as WebM, optionally with embedded subtitles (no burn-in)."
                    : "No video recorded for this session yet."}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Parts Mode Switch */}
            <div
              role="group"
              aria-label="Video parts export mode"
              className="w-full sm:w-fit bg-neutral-900 p-0.5 rounded-lg border border-white/10 flex select-none"
            >
              <button
                type="button"
                aria-pressed={stitchVideoParts}
                onClick={() => setStitchVideoParts(true)}
                disabled={exportingVideo}
                className={`flex-1 sm:flex-initial px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer disabled:opacity-50 ${
                  stitchVideoParts
                    ? "bg-violet-600 text-white"
                    : "text-neutral-400 hover:text-white"
                }`}
              >
                Stitch as One
              </button>
              <button
                type="button"
                aria-pressed={!stitchVideoParts}
                onClick={() => setStitchVideoParts(false)}
                disabled={exportingVideo}
                className={`flex-1 sm:flex-initial px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer disabled:opacity-50 ${
                  !stitchVideoParts
                    ? "bg-violet-600 text-white"
                    : "text-neutral-400 hover:text-white"
                }`}
              >
                Separate Parts
              </button>
            </div>

            {/* Subtitle Mode Switch */}
            <div
              role="group"
              aria-label="Video subtitle export mode"
              className="w-full sm:w-fit bg-neutral-900 p-0.5 rounded-lg border border-white/10 flex select-none"
            >
              <button
                type="button"
                aria-pressed={effectiveIncludeSubtitles}
                onClick={() => setIncludeSubtitles(true)}
                disabled={exportingVideo || transcripts.length === 0}
                title={
                  transcripts.length === 0
                    ? "No transcripts available to embed"
                    : "Embed transcript subtitles as a subtitle track in the exported WebM video"
                }
                className={`flex-1 sm:flex-initial px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                  effectiveIncludeSubtitles
                    ? "bg-violet-600 text-white"
                    : "text-neutral-400 hover:text-white"
                }`}
              >
                With Subtitles
              </button>
              <button
                type="button"
                aria-pressed={!effectiveIncludeSubtitles}
                onClick={() => setIncludeSubtitles(false)}
                disabled={exportingVideo}
                className={`flex-1 sm:flex-initial px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer disabled:opacity-50 ${
                  !effectiveIncludeSubtitles
                    ? "bg-violet-600 text-white"
                    : "text-neutral-400 hover:text-white"
                }`}
              >
                Without Subtitles
              </button>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="!rounded-xl"
              disabled={exportingVideo}
              onClick={handleExportVideo}
            >
              <span>📥</span>
              <span>
                {exportingVideo
                  ? "Exporting..."
                  : effectiveIncludeSubtitles
                    ? "Export Video + Subtitles (.webm)"
                    : "Export Video (.webm)"}
              </span>
            </Button>
          </div>
        </section>

        {/* Audio Card */}
        <section className="p-5 rounded-2xl bg-neutral-950/80 border border-white/10 flex flex-col gap-4 shadow-lg">
          <div className="min-w-0">
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <span>🔊</span>
              <span>Audio Recording (.wav)</span>
            </h3>
            <p className="text-xs text-neutral-400 mt-1">
              {hasAudio
                ? "16 kHz mono PCM WAV audio file."
                : "No audio recorded for this session yet."}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="!rounded-xl"
              disabled={exportingAudio}
              onClick={handleExportAudio}
            >
              <span>📥</span>
              <span>{exportingAudio ? "Compiling..." : "Audio (.wav)"}</span>
            </Button>
          </div>
        </section>

        {/* Transcript Card */}
        <section className="p-5 rounded-2xl bg-neutral-950/80 border border-white/10 flex flex-col gap-4 shadow-lg">
          <div>
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <span>📝</span>
              <span>Transcript</span>
            </h3>
            <p className="text-xs text-neutral-400 mt-1">
              {transcripts.length > 0
                ? "Download timed subtitles or structured session transcript data."
                : "No transcript segments available yet."}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="!rounded-xl"
              disabled={transcripts.length === 0}
              onClick={handleExportSrt}
            >
              <span>💬</span>
              <span>Subtitles (.srt)</span>
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="!rounded-xl"
              disabled={transcripts.length === 0}
              onClick={handleExportJson}
            >
              <span>💻</span>
              <span>Data Block (.json)</span>
            </Button>
          </div>
        </section>
      </div>
    </div>
  );
}
