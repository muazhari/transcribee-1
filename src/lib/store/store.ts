import { combineReducers, configureStore } from "@reduxjs/toolkit";
import configReducer, {
  ConfigState,
  initialConfigState,
} from "./slices/configSlice";
import mediaControlReducer from "./slices/mediaControlSlice";
import transcriptionReducer from "./slices/transcriptionSlice";
import chatContextReducer from "./slices/chatContextSlice";
import persistenceReducer from "./slices/persistenceSlice";

const CONFIG_STORAGE_KEY = "transcribee:config";

export function normalizeLoadedConfig(rawConfig: unknown): ConfigState | undefined {
  if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
    return undefined;
  }
  const raw = rawConfig as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...initialConfigState, ...raw };
  if (
    raw.enableVideoCapture === undefined &&
    typeof raw.enableScreenVideo === "boolean"
  ) {
    merged.enableVideoCapture = raw.enableScreenVideo;
  }
  delete merged.enableScreenVideo;
  if (
    !Array.isArray(merged.languageHints) ||
    !merged.languageHints.every((h) => typeof h === "string")
  ) {
    merged.languageHints = initialConfigState.languageHints;
  }
  return merged as unknown as ConfigState;
}

function loadSavedConfig(): ConfigState | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const raw = window.localStorage.getItem(CONFIG_STORAGE_KEY);
    if (raw) {
      const normalized = normalizeLoadedConfig(JSON.parse(raw));
      if (normalized) return normalized;
    }
    // Migrate legacy redux-persist config so existing users keep their saved keys
    const legacy = window.localStorage.getItem("persist:root");
    if (legacy) {
      const root = JSON.parse(legacy) as { config?: string };
      if (root.config) {
        return normalizeLoadedConfig(JSON.parse(root.config));
      }
    }
  } catch (err) {
    console.warn("Failed to read saved config from localStorage:", err);
  }
  return undefined;
}

const rootReducer = combineReducers({
  config: configReducer,
  mediaControl: mediaControlReducer,
  transcription: transcriptionReducer,
  chatContext: chatContextReducer,
  persistence: persistenceReducer,
});

const savedConfig = loadSavedConfig();

export const store = configureStore({
  reducer: rootReducer,
  ...(savedConfig ? { preloadedState: { config: savedConfig } } : {}),
  middleware: (getDefaultMiddleware) =>
    getDefaultMiddleware({
      serializableCheck: false,
    }),
  devTools: process.env.NEXT_PUBLIC_NODE_ENV === "development",
});

if (typeof window !== "undefined") {
  let prevConfig = store.getState().config;
  store.subscribe(() => {
    const nextConfig = store.getState().config;
    if (nextConfig !== prevConfig) {
      prevConfig = nextConfig;
      try {
        window.localStorage.setItem(
          CONFIG_STORAGE_KEY,
          JSON.stringify(nextConfig),
        );
      } catch (err) {
        console.warn("Failed to persist config to localStorage:", err);
      }
    }
  });
}

export type RootState = ReturnType<typeof store.getState>;
export type AppDispatch = typeof store.dispatch;
