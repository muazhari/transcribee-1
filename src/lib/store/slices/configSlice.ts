import { createSlice, PayloadAction } from "@reduxjs/toolkit";
import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_THINKING_LEVEL,
} from "../../services/gemini";

export interface ConfigState {
  sonioxApiKey: string;
  googleApiKey: string;
  aiModel: string;
  aiThinkingLevel: string;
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
  videoCaptureSource: "screen" | "camera";
}

export const initialConfigState: ConfigState = {
  sonioxApiKey: "",
  googleApiKey: "",
  aiModel: DEFAULT_GEMINI_MODEL,
  aiThinkingLevel: DEFAULT_GEMINI_THINKING_LEVEL,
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
