import { createSlice, PayloadAction } from "@reduxjs/toolkit";
import {
  DEFAULT_DECISION_MODEL,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_THINKING_LEVEL,
} from "../../services/gemini";
import type {
  VideoCaptureSource,
  VideoMomentsMethod,
} from "../../services/videoCapture";

export interface ConfigState {
  sonioxApiKey: string;
  googleApiKey: string;
  aiModel: string;
  aiThinkingLevel: string;
  decisionModel: string;
  transcriptionModel: string;
  languageHints: string[];
  enableEndpointDetection: boolean;
  enableLanguageIdentification: boolean;
  enableTranslation: boolean;
  translationMode: "one-way" | "two-way";
  audioRouting: "mix" | "mic-only" | "speaker-only";
  translationTargetLanguage: string;
  translationLanguageA: string;
  translationLanguageB: string;
  enableKeepAwake: boolean;
  enableVideoCapture: boolean;
  videoCaptureSource: VideoCaptureSource;
  videoMomentsMethod: VideoMomentsMethod;
}

export const initialConfigState: ConfigState = {
  sonioxApiKey: "",
  googleApiKey: "",
  aiModel: DEFAULT_GEMINI_MODEL,
  aiThinkingLevel: DEFAULT_GEMINI_THINKING_LEVEL,
  decisionModel: DEFAULT_DECISION_MODEL,
  transcriptionModel: "stt-rt-v6",
  languageHints: ["en", "id"],
  enableEndpointDetection: true,
  enableLanguageIdentification: true,
  enableTranslation: false,
  translationMode: "two-way",
  audioRouting: "mic-only",
  translationTargetLanguage: "id",
  translationLanguageA: "en",
  translationLanguageB: "id",
  enableKeepAwake: true,
  enableVideoCapture: false,
  videoCaptureSource: "screen",
  videoMomentsMethod: "auto",
};

export const configSlice = createSlice({
  name: "config",
  initialState: initialConfigState,
  reducers: {
    updateConfig: (state, action: PayloadAction<Partial<ConfigState>>) => {
      return { ...state, ...action.payload };
    },
  },
});

export const { updateConfig } = configSlice.actions;
export default configSlice.reducer;
