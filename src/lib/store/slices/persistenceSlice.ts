import { createSlice, PayloadAction } from "@reduxjs/toolkit";
import { Session, VideoFrame } from "../../services/db";
import type { VideoTimeRange } from "../../services/videoCapture";

export interface PersistenceState {
  sessions: Session[];
  activeSession: Session | null;
  videoFrames: VideoFrame[];
  videoRanges: VideoTimeRange[];
  hasVideo: boolean;
}

const initialState: PersistenceState = {
  sessions: [],
  activeSession: null,
  videoFrames: [],
  videoRanges: [],
  hasVideo: false,
};

export const persistenceSlice = createSlice({
  name: "persistence",
  initialState,
  reducers: {
    setSessions: (state, action: PayloadAction<Session[]>) => {
      state.sessions = action.payload;
    },
    setActiveSession: (state, action: PayloadAction<Session | null>) => {
      const prevId = state.activeSession?.id;
      const nextId = action.payload?.id;
      state.activeSession = action.payload;
      if (prevId !== nextId) {
        state.videoFrames = [];
        state.videoRanges = [];
        state.hasVideo = false;
      }
      if (action.payload) {
        const idx = state.sessions.findIndex((s) => s.id === action.payload!.id);
        if (idx !== -1) state.sessions[idx] = action.payload;
      }
    },
    addSessionToList: (state, action: PayloadAction<Session>) => {
      state.sessions.unshift(action.payload);
    },
    removeSessionFromList: (state, action: PayloadAction<string>) => {
      state.sessions = state.sessions.filter((s) => s.id !== action.payload);
      if (state.activeSession?.id === action.payload) {
        state.activeSession = null;
        state.videoFrames = [];
        state.videoRanges = [];
        state.hasVideo = false;
      }
    },
    setSessionVideoFrames: (state, action: PayloadAction<VideoFrame[]>) => {
      state.videoFrames = [...action.payload].sort(
        (a, b) => a.timestamp - b.timestamp,
      );
    },
    addSessionVideoFrame: (state, action: PayloadAction<VideoFrame>) => {
      if (!state.videoFrames.some((f) => f.id === action.payload.id)) {
        state.videoFrames.push(action.payload);
        state.videoFrames.sort((a, b) => a.timestamp - b.timestamp);
      }
    },
    setSessionVideoRanges: (state, action: PayloadAction<VideoTimeRange[]>) => {
      state.videoRanges = [...action.payload].sort(
        (a, b) => a.startTimestamp - b.startTimestamp,
      );
    },
    startSessionVideoRange: (state, action: PayloadAction<number>) => {
      state.videoRanges.push({
        startTimestamp: action.payload,
        endTimestamp: Infinity,
      });
    },
    endSessionVideoRange: (state, action: PayloadAction<number>) => {
      for (let i = state.videoRanges.length - 1; i >= 0; i--) {
        if (state.videoRanges[i].endTimestamp === Infinity) {
          state.videoRanges[i].endTimestamp = Math.max(
            state.videoRanges[i].startTimestamp,
            action.payload,
          );
          break;
        }
      }
    },
    setSessionHasVideo: (state, action: PayloadAction<boolean>) => {
      state.hasVideo = action.payload;
    },
  },
});

export const {
  setSessions,
  setActiveSession,
  addSessionToList,
  removeSessionFromList,
  setSessionVideoFrames,
  addSessionVideoFrame,
  setSessionVideoRanges,
  startSessionVideoRange,
  endSessionVideoRange,
  setSessionHasVideo,
} = persistenceSlice.actions;
export default persistenceSlice.reducer;
