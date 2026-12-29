"use client";

import React, { useState, useEffect, useCallback } from "react";
import { useAppDispatch, useAppSelector } from "../lib/store/storeHooks";
import { db, VideoFrame } from "../lib/services/db";
import {
  setSessions,
  setActiveSession,
  addSessionToList,
} from "../lib/store/slices/persistenceSlice";
import { setSessionId } from "../lib/store/slices/transcriptionSlice";
import { clearChatHistory } from "../lib/store/slices/chatContextSlice";
import { setStreamError } from "../lib/store/slices/mediaControlSlice";
import {
  useResizablePanels,
  MIN_LEFT_WIDTH,
  MIN_RIGHT_WIDTH,
} from "../lib/hooks/useResizablePanels";
import { useRecordingSession } from "../lib/hooks/useRecordingSession";

import SessionPanel from "../components/SessionPanel";
import SettingsDrawer from "../components/SettingsDrawer";
import TranscriptPanel from "../components/TranscriptPanel";
import ChatPanel from "../components/ChatPanel";
import PlaybackPanel from "../components/PlaybackPanel";
import ExportPanel from "../components/ExportPanel";
import Button from "../components/atoms/Button";

const MOBILE_TABS = [
  { id: "sessions", label: "🏠 Home" },
  { id: "transcription", label: "🎙️ Live" },
  { id: "playback", label: "🔊 Playback" },
  { id: "export", label: "📥 Export" },
  { id: "chat", label: "🤖 Chat" },
] as const;

const DESKTOP_TABS = MOBILE_TABS.filter(
  (tab) =>
    tab.id === "transcription" ||
    tab.id === "playback" ||
    tab.id === "export",
);

const getTabButtonClass = (isActive: boolean) =>
  `px-4 py-2 rounded-xl w-full whitespace-nowrap text-xs font-bold transition-all duration-200 cursor-pointer ${
    isActive
      ? "bg-gradient-to-r from-violet-600 to-indigo-600 text-white shadow-md shadow-violet-950/30"
      : "text-neutral-400 hover:text-white bg-neutral-900/60 border border-white/5"
  }`;

interface ResizeHandleProps {
  label: string;
  value: number;
  min: number;
  active: boolean;
  onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => void;
  onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => void;
  onPointerUp: (e: React.PointerEvent<HTMLDivElement>) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => void;
}

function ResizeHandle({
  label,
  value,
  min,
  active,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onKeyDown,
}: ResizeHandleProps) {
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={value}
      aria-valuemin={min}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onLostPointerCapture={onPointerUp}
      onKeyDown={onKeyDown}
      className="hidden lg:flex w-1.5 -mx-[3px] z-10 h-full shrink-0 cursor-col-resize select-none touch-none items-center justify-center group focus:outline-none"
    >
      <div
        className={`w-0.5 h-full transition-colors ${
          active
            ? "bg-violet-500"
            : "bg-transparent group-hover:bg-violet-500/80 group-focus-visible:bg-violet-500"
        }`}
      />
    </div>
  );
}

function CollapsedRail({
  label,
  icon,
  ariaLabel,
  borderClass,
  onExpand,
}: {
  label: string;
  icon: string;
  ariaLabel: string;
  borderClass: string;
  onExpand: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onExpand}
      aria-label={ariaLabel}
      title={ariaLabel}
      className={`hidden lg:flex flex-col items-center gap-3 w-10 h-full shrink-0 py-4 bg-neutral-950 ${borderClass} text-neutral-400 hover:text-white hover:bg-neutral-900 transition-colors cursor-pointer`}
    >
      <span className="text-base leading-none">{icon}</span>
      <span className="[writing-mode:vertical-rl] rotate-180 text-[0.6875rem] font-bold uppercase tracking-widest">
        {label}
      </span>
    </button>
  );
}

export default function Home() {
  const dispatch = useAppDispatch();
  const activeSession = useAppSelector(
    (state) => state.persistence.activeSession,
  );
  const isRecording = useAppSelector((state) => state.mediaControl.isRecording);

  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [pinnedChatFrame, setPinnedChatFrame] = useState<VideoFrame | null>(
    null,
  );
  const [pendingPlaybackSeekMs, setPendingPlaybackSeekMs] = useState<
    number | null
  >(null);
  const [activeTab, setActiveTab] = useState<
    "sessions" | "transcription" | "playback" | "export" | "chat"
  >("transcription");

  const openSettings = useCallback(() => setIsSettingsOpen(true), []);
  const {
    startRecording,
    stopRecording,
    applyLiveConfig,
    toggleVideoCapture,
    captureVideoMoment,
  } = useRecordingSession(openSettings);

  const {
    layoutRef,
    panelWidths,
    collapsed,
    dragging,
    toggleCollapse,
    expandPanel,
    startResize,
    handleResizeMove,
    stopResize,
    handleResizeKeyDown,
  } = useResizablePanels();

  const handleAskAiAboutFrame = useCallback(
    (frame: VideoFrame) => {
      setPinnedChatFrame(frame);
      expandPanel("right");
      if (typeof window !== "undefined" && window.innerWidth < 1024) {
        setActiveTab("chat");
      }
    },
    [expandPanel],
  );

  const handleJumpToPlayback = useCallback(
    (timestampMs: number) => {
      setPendingPlaybackSeekMs(timestampMs);
      expandPanel("main");
      setActiveTab("playback");
    },
    [expandPanel],
  );

  const openCount =
    Number(!collapsed.left) +
    Number(!collapsed.main) +
    Number(!collapsed.right);
  const leftIsFlex = !collapsed.left && collapsed.main && collapsed.right;
  const rightIsFlex = !collapsed.right && collapsed.main;
  const effectiveMainTab =
    activeTab === "playback" || activeTab === "export"
      ? activeTab
      : "transcription";
  const mainRailMeta =
    effectiveMainTab === "playback"
      ? { icon: "🔊", label: "Playback" }
      : effectiveMainTab === "export"
        ? { icon: "📥", label: "Export" }
        : { icon: "🎙️", label: "Live" };
  const showLeftHandle = !collapsed.left && (!collapsed.main || !collapsed.right);
  const showRightHandle = !collapsed.right && !collapsed.main;

  // Load existing sessions on mount
  useEffect(() => {
    const loadSessions = async () => {
      try {
        const list = await db.getSessions();
        dispatch(setSessions(list));
      } catch (e) {
        console.error("Failed to load initial data:", e);
      }
    };
    loadSessions();
  }, [dispatch]);

  const handleNewSession = async () => {
    if (isRecording) {
      alert("Please stop recording before starting a new session.");
      return;
    }
    const session = {
      id: crypto.randomUUID(),
      createdAt: new Date(),
      title: "",
    };
    try {
      await db.saveSession(session);
      dispatch(addSessionToList(session));
      dispatch(setActiveSession(session));
      dispatch(setSessionId(session.id));
      dispatch(clearChatHistory());
      dispatch(setStreamError(null));
      setPinnedChatFrame(null);
      setPendingPlaybackSeekMs(null);
      setActiveTab("transcription");
    } catch (e) {
      console.error("Failed to create new session:", e);
    }
  };

  const handleRenameSession = async (title: string) => {
    if (!activeSession) return;
    const updated = { ...activeSession, title };
    dispatch(setActiveSession(updated));
    try {
      await db.saveSession(updated);
    } catch (e) {
      console.error("Failed to rename session:", e);
    }
  };

  return (
    <main className="h-dvh w-full flex flex-col bg-neutral-900 font-sans overflow-hidden">
      {/* Header for mobile only */}
      <div className="lg:hidden flex w-full bg-neutral-950 border-b border-white/10 overflow-x-auto scrollbar-none shrink-0">
        <div className="flex px-4 py-3 gap-2 min-w-max w-full justify-around">
          {MOBILE_TABS.map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={getTabButtonClass(activeTab === tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Content Area */}
      <div
        ref={layoutRef}
        className={`flex-1 w-full flex flex-col lg:flex-row min-h-0 overflow-hidden ${
          dragging ? "select-none cursor-col-resize" : ""
        }`}
      >
        {/* SessionPanel history */}
        <div
          style={
            { "--panel-w": `${panelWidths.left}px` } as React.CSSProperties
          }
          className={`${activeTab === "sessions" ? "flex" : "max-lg:hidden"} lg:flex h-full w-full ${
            collapsed.left
              ? "shrink-0 lg:w-10"
              : leftIsFlex
                ? "lg:flex-1 lg:min-w-0"
                : "shrink-0 lg:w-[var(--panel-w)]"
          }`}
        >
          <div
            className={`${
              collapsed.left ? "lg:hidden" : ""
            } flex w-full h-full min-w-0`}
          >
            <SessionPanel
              onNewSession={handleNewSession}
              openSettings={openSettings}
              onSelectSession={() => {
                setPinnedChatFrame(null);
                setPendingPlaybackSeekMs(null);
                setActiveTab("transcription");
              }}
              onCollapse={() => toggleCollapse("left")}
              disableCollapse={openCount <= 1}
            />
          </div>
          {collapsed.left && (
            <CollapsedRail
              label="Sessions"
              icon="🏠"
              ariaLabel="Expand sessions panel"
              borderClass="border-r border-white/10"
              onExpand={() => expandPanel("left")}
            />
          )}
        </div>

        {showLeftHandle && (
          <ResizeHandle
            label="Resize sessions panel"
            value={panelWidths.left}
            min={MIN_LEFT_WIDTH}
            active={dragging === "left"}
            onPointerDown={(e) => startResize("left", e)}
            onPointerMove={handleResizeMove}
            onPointerUp={stopResize}
            onKeyDown={(e) => handleResizeKeyDown("left", e)}
          />
        )}

        {/* Main panel */}
        <div
          className={`${
            activeTab === "transcription" ||
            activeTab === "playback" ||
            activeTab === "export"
              ? "flex"
              : "max-lg:hidden"
          } lg:flex flex-1 flex-col h-full min-w-0 relative ${
            collapsed.main ? "lg:flex-none lg:shrink-0 lg:w-10" : ""
          }`}
        >
          <div
            className={`${
              collapsed.main ? "lg:hidden" : ""
            } flex flex-1 flex-col min-w-0 min-h-0 h-full`}
          >
            {/* Workspace Tabs (Desktop Only) */}
            <div className="hidden lg:flex w-full bg-neutral-950 border-b border-white/10 overflow-x-auto scrollbar-none shrink-0 items-center px-4 py-3 gap-2">
              <div className="flex gap-2 min-w-0 flex-1 justify-around">
                {DESKTOP_TABS.map((tab) => {
                  const isActive = effectiveMainTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      onClick={() => setActiveTab(tab.id)}
                      className={getTabButtonClass(isActive)}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>
              <Button
                type="button"
                onClick={() => toggleCollapse("main")}
                disabled={openCount <= 1}
                variant="icon"
                size="none"
                className="shrink-0 !p-2"
                aria-label="Collapse main panel"
                title={
                  openCount <= 1
                    ? "At least one panel must stay open"
                    : "Collapse main panel"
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
                  <path d="m4 17 5-5-5-5" />
                  <path d="m20 17-5-5 5-5" />
                </svg>
              </Button>
            </div>

            {activeTab === "playback" ? (
              <PlaybackPanel
                initialSeekMs={pendingPlaybackSeekMs}
                onInitialSeekHandled={() => setPendingPlaybackSeekMs(null)}
                onAskAiAboutFrame={handleAskAiAboutFrame}
              />
            ) : activeTab === "export" ? (
              <ExportPanel />
            ) : (
              <TranscriptPanel
                onRenameSession={handleRenameSession}
                startRecording={startRecording}
                stopRecording={stopRecording}
                toggleVideoCapture={toggleVideoCapture}
                captureVideoMoment={captureVideoMoment}
                onAskAiAboutFrame={handleAskAiAboutFrame}
                onJumpToPlayback={handleJumpToPlayback}
              />
            )}
          </div>
          {collapsed.main && (
            <CollapsedRail
              label={mainRailMeta.label}
              icon={mainRailMeta.icon}
              ariaLabel="Expand main panel"
              borderClass="border-x border-white/10"
              onExpand={() => expandPanel("main")}
            />
          )}
        </div>

        {showRightHandle && (
          <ResizeHandle
            label="Resize chat panel"
            value={panelWidths.right}
            min={MIN_RIGHT_WIDTH}
            active={dragging === "right"}
            onPointerDown={(e) => startResize("right", e)}
            onPointerMove={handleResizeMove}
            onPointerUp={stopResize}
            onKeyDown={(e) => handleResizeKeyDown("right", e)}
          />
        )}

        {/* Chat Assistant */}
        <div
          style={
            { "--panel-w": `${panelWidths.right}px` } as React.CSSProperties
          }
          className={`${activeTab === "chat" ? "flex" : "max-lg:hidden"} lg:flex h-full w-full ${
            collapsed.right
              ? "shrink-0 lg:w-10"
              : rightIsFlex
                ? "lg:flex-1 lg:min-w-0"
                : "shrink-0 lg:w-[var(--panel-w)]"
          }`}
        >
          <div
            className={`${
              collapsed.right ? "lg:hidden" : ""
            } flex w-full h-full min-w-0`}
          >
            <ChatPanel
              pinnedFrame={pinnedChatFrame}
              onClearPinnedFrame={() => setPinnedChatFrame(null)}
              onCollapse={() => toggleCollapse("right")}
              disableCollapse={openCount <= 1}
            />
          </div>
          {collapsed.right && (
            <CollapsedRail
              label="Chat"
              icon="🤖"
              ariaLabel="Expand chat panel"
              borderClass="border-l border-white/10"
              onExpand={() => expandPanel("right")}
            />
          )}
        </div>

        {/* Settings Dialog */}
        <SettingsDrawer
          isOpen={isSettingsOpen}
          onClose={() => setIsSettingsOpen(false)}
          onApplyLiveConfig={applyLiveConfig}
        />
      </div>
    </main>
  );
}
