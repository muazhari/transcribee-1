"use client";

import React, { useRef, useState } from "react";
import { useAppDispatch, useAppSelector } from "../lib/store/storeHooks";
import { Session, db } from "../lib/services/db";
import {
  setActiveSession,
  removeSessionFromList,
  setSessionVideoFrames,
  setSessionVideoRanges,
  setSessionHasVideo,
} from "../lib/store/slices/persistenceSlice";
import {
  setTranscripts,
  setSessionId,
} from "../lib/store/slices/transcriptionSlice";
import {
  clearChatHistory,
  setChatHistory,
} from "@/lib/store/slices/chatContextSlice";
import { setStreamError } from "@/lib/store/slices/mediaControlSlice";
import { getSessionTitle } from "@/lib/utils/transcriptUtils";
import { getVideoTimeRanges } from "../lib/services/videoCapture";

import Button from "./atoms/Button";
import SearchBar from "./molecules/SearchBar";
import SessionItem from "./molecules/SessionItem";

interface SessionPanelProps {
  onNewSession: () => void;
  openSettings: () => void;
  onSelectSession?: () => void;
  onCollapse?: () => void;
  disableCollapse?: boolean;
}

export default function SessionPanel({
  onNewSession,
  openSettings,
  onSelectSession,
  onCollapse,
  disableCollapse = false,
}: SessionPanelProps) {
  const dispatch = useAppDispatch();
  const sessions = useAppSelector((state) => state.persistence.sessions);
  const activeSession = useAppSelector(
    (state) => state.persistence.activeSession,
  );
  const isRecording = useAppSelector((state) => state.mediaControl.isRecording);

  const [search, setSearch] = useState("");
  const selectedSessionIdRef = useRef<string | null>(null);

  const handleSelectSession = async (session: Session) => {
    if (isRecording) {
      alert("Please stop recording before switching sessions.");
      return;
    }
    selectedSessionIdRef.current = session.id;
    dispatch(setActiveSession(session));
    dispatch(setSessionId(session.id));
    dispatch(clearChatHistory());
    dispatch(setStreamError(null));

    // Fetch transcripts and Chats from DB, ignoring stale responses if user switched again
    try {
      const [transcripts, chats, videoFrames, videoChunks] = await Promise.all([
        db.getTranscripts(session.id),
        db.getChatPairs(session.id),
        db.getVideoFrames(session.id),
        db.getSessionVideoChunks(session.id),
      ]);
      const videoRanges = getVideoTimeRanges(videoChunks);
      if (selectedSessionIdRef.current !== session.id) return;
      dispatch(setTranscripts(transcripts));

      const chatMessages = chats.flatMap((chat) => [
        {
          role: "user" as const,
          content: chat.question,
          ...(chat.images?.length ? { images: chat.images } : {}),
          ...(chat.videoFrameCount
            ? { videoFrameCount: chat.videoFrameCount }
            : {}),
        },
        { role: "assistant" as const, content: chat.answer },
      ]);
      dispatch(setChatHistory(chatMessages));
      dispatch(setSessionVideoFrames(videoFrames));
      dispatch(setSessionVideoRanges(videoRanges));
      dispatch(setSessionHasVideo(videoRanges.length > 0));

      if (onSelectSession) {
        onSelectSession();
      }
    } catch (e) {
      console.error("Failed to load session data:", e);
    }
  };

  const handleDeleteSession = async (
    e: React.MouseEvent,
    sessionId: string,
  ) => {
    e.stopPropagation();
    if (isRecording && activeSession?.id === sessionId) {
      alert("Cannot delete active session while recording.");
      return;
    }
    if (!confirm("Are you sure you want to delete this session?")) {
      return;
    }

    try {
      await db.deleteSession(sessionId);
      dispatch(removeSessionFromList(sessionId));
      if (activeSession?.id === sessionId) {
        selectedSessionIdRef.current = null;
        dispatch(clearChatHistory());
        dispatch(setSessionId(null));
      }
    } catch (error) {
      console.error("Failed to delete session:", error);
    }
  };

  const filteredSessions = sessions.filter((s) =>
    getSessionTitle(s).toLowerCase().includes(search.toLowerCase()),
  );

  return (
    <div className="w-full min-w-0 h-full bg-neutral-950 lg:border-r border-white/10 flex flex-col text-white">
      {/* Brand Logo & Action */}
      <div className="px-4 py-5 border-b border-white/10 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-8 h-8 shrink-0 rounded-lg bg-gradient-to-tr from-violet-600 to-indigo-600 flex items-center justify-center font-bold text-lg tracking-wider">
            T
          </div>
          <span className="truncate font-extrabold text-xl tracking-tight bg-gradient-to-r from-white to-neutral-400 bg-clip-text text-transparent">
            Transcribee
          </span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <Button
            onClick={openSettings}
            variant="secondary"
            size="none"
            className="shrink-0 !p-2 !rounded-lg"
            title="Open Settings"
          >
            ⚙️
          </Button>
          {onCollapse && (
            <Button
              type="button"
              onClick={onCollapse}
              disabled={disableCollapse}
              variant="icon"
              size="none"
              className="hidden lg:flex shrink-0 !p-2"
              aria-label="Collapse sessions panel"
              title={
                disableCollapse
                  ? "At least one panel must stay open"
                  : "Collapse sessions panel"
              }
            >
              <svg
                className="w-4 h-4"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M5 5v14" />
                <path d="m15 18-6-6 6-6" />
              </svg>
            </Button>
          )}
        </div>
      </div>

      {/* Action CTA */}
      <div className="p-4 border-b border-white/5">
        <Button
          onClick={onNewSession}
          disabled={isRecording}
          variant="primary"
          size="none"
          fullWidth
          className="!py-3 !rounded-xl text-sm"
        >
          + New Session
        </Button>
      </div>

      {/* Search Input */}
      <div className="px-4 py-3 border-b border-white/5">
        <SearchBar value={search} onChange={setSearch} />
      </div>

      {/* History List */}
      <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-2">
        <h3 className="text-xs font-semibold text-neutral-500 uppercase tracking-wider mb-2">
          Session Logs
        </h3>

        {filteredSessions.length === 0 ? (
          <p className="text-xs text-neutral-500 text-center py-8">
            No sessions found
          </p>
        ) : (
          filteredSessions.map((session) => (
            <SessionItem
              key={session.id}
              session={session}
              isActive={activeSession?.id === session.id}
              onSelect={() => handleSelectSession(session)}
              onDelete={(e) => handleDeleteSession(e, session.id)}
            />
          ))
        )}
      </div>
    </div>
  );
}
