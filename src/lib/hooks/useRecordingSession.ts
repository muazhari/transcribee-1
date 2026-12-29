import { useCallback, useEffect, useRef } from "react";
import { useAppDispatch, useAppSelector } from "../store/storeHooks";
import { store } from "../store/store";
import { db, Transcript } from "../services/db";
import { ConfigState, updateConfig } from "../store/slices/configSlice";
import {
  updateTranscripts,
  commitLiveTranscripts,
} from "../store/slices/transcriptionSlice";
import {
  startRecordingState,
  stopRecordingState,
  setStreamHealth,
  setStreamError,
  setIsReconnecting,
  setKeepAliveActive,
  setIsCapturingVideo,
  setVideoMomentStatus,
} from "../store/slices/mediaControlSlice";
import {
  addSessionVideoFrame,
  setSessionHasVideo,
  startSessionVideoRange,
  endSessionVideoRange,
} from "../store/slices/persistenceSlice";
import { audioCaptureManager } from "../services/audioCapture";
import {
  videoCaptureManager,
  VideoCaptureSource,
} from "../services/videoCapture";
import { sonioxStreamClient } from "../services/soniox";
import { keepAliveManager } from "../services/keepAlive";

function hasSonioxConfigChanged(prev: ConfigState, next: ConfigState): boolean {
  return (
    prev.sonioxApiKey !== next.sonioxApiKey ||
    prev.transcriptionModel !== next.transcriptionModel ||
    prev.enableEndpointDetection !== next.enableEndpointDetection ||
    prev.enableLanguageIdentification !== next.enableLanguageIdentification ||
    prev.enableTranslation !== next.enableTranslation ||
    prev.translationMode !== next.translationMode ||
    prev.translationTargetLanguage !== next.translationTargetLanguage ||
    prev.translationLanguageA !== next.translationLanguageA ||
    prev.translationLanguageB !== next.translationLanguageB ||
    prev.languageHints.join(",") !== next.languageHints.join(",")
  );
}

export function useRecordingSession(openSettings: () => void) {
  const dispatch = useAppDispatch();
  const activeSession = useAppSelector(
    (state) => state.persistence.activeSession,
  );
  const config = useAppSelector((state) => state.config);

  const pendingSave = useRef<Transcript[] | null>(null);
  const currentStreamOffsetRef = useRef<number>(0);
  const isStartingRef = useRef(false);
  const isTogglingVideoRef = useRef(false);

  const flushSave = useCallback((): Promise<void> => {
    const pending = pendingSave.current;
    if (!pending) return Promise.resolve();
    pendingSave.current = null;
    return db.saveTranscripts(pending).catch((err) => {
      console.error("Failed to sync transcripts to DB:", err);
    });
  }, []);

  const finalizeAndFlush = useCallback(async (): Promise<void> => {
    dispatch(commitLiveTranscripts());
    const latest = store.getState().transcription.transcripts;
    if (latest.length > 0) {
      pendingSave.current = latest;
      await flushSave();
    }
  }, [dispatch, flushSave]);

  useEffect(() => {
    return () => {
      void flushSave();
      void videoCaptureManager.stop().finally(() => {
        void audioCaptureManager.stop();
      });
      sonioxStreamClient.disconnect();
      void keepAliveManager.stop();
    };
  }, [flushSave]);

  const stopVideoCapture = useCallback(async () => {
    const endMs = audioCaptureManager.getRecordedDurationMs();
    await videoCaptureManager.stop();
    dispatch(endSessionVideoRange(endMs));
    dispatch(setIsCapturingVideo(false));
  }, [dispatch]);

  const stopRecordingWithError = useCallback(
    async (errorMessage?: string) => {
      isStartingRef.current = false;
      // Stop video capture BEFORE audio so final MediaRecorder chunks flush before borrowed tracks close
      await stopVideoCapture();
      await audioCaptureManager.stop();
      sonioxStreamClient.disconnect();
      await keepAliveManager.stop();
      await finalizeAndFlush();
      dispatch(stopRecordingState(errorMessage));
    },
    [dispatch, finalizeAndFlush, stopVideoCapture],
  );

  const startVideoCapture = useCallback(
    async (
      sessionId: string,
      offsetMs: number,
      source: VideoCaptureSource,
      reuseDisplayStream: boolean,
    ) => {
      await videoCaptureManager.start({
        sessionId,
        source,
        offsetTimestamp: offsetMs,
        getTimestampMs: () => audioCaptureManager.getRecordedDurationMs(),
        existingStream:
          source === "screen" && reuseDisplayStream
            ? audioCaptureManager.getDisplayStream()
            : null,
        audioTrack: audioCaptureManager.getMixedAudioTrack(),
        googleApiKey: store.getState().config.googleApiKey,
        decisionModel: store.getState().config.decisionModel,
        momentMethod: store.getState().config.videoMomentsMethod,
        getRecentTranscript: () =>
          store
            .getState()
            .transcription.transcripts.slice(-2)
            .map((t) => t.text)
            .join(" ")
            .trim(),
        onFrameCaptured: (frame) => {
          dispatch(addSessionVideoFrame(frame));
          dispatch(setSessionHasVideo(true));
        },
        onMomentStatusChange: (status) => {
          dispatch(setVideoMomentStatus(status));
        },
        onVideoEnded: () => {
          dispatch(
            endSessionVideoRange(audioCaptureManager.getRecordedDurationMs()),
          );
          dispatch(setIsCapturingVideo(false));
        },
      });
      dispatch(startSessionVideoRange(offsetMs));
      dispatch(setIsCapturingVideo(true));
      dispatch(setSessionHasVideo(true));
    },
    [dispatch],
  );

  const stopRecording = useCallback(
    () => stopRecordingWithError(),
    [stopRecordingWithError],
  );

  const handleTrackEnded = useCallback(() => {
    void stopRecordingWithError(
      "Audio source disconnected (microphone unplugged or screen share stopped).",
    );
  }, [stopRecordingWithError]);

  const startRecordingConnection = useCallback(
    (offsetTimestamp: number) => {
      if (!activeSession) return;

      currentStreamOffsetRef.current = offsetTimestamp;

      sonioxStreamClient.connect(
        {
          ...config,
          apiKey: config.sonioxApiKey,
          model: config.transcriptionModel,
        },
        {
          // Start capture only once the socket is open so no audio is saved without also being sent
          onOpen: () => {
            isStartingRef.current = false;
            dispatch(startRecordingState());
            dispatch(setIsReconnecting(false));

            if (!audioCaptureManager.isRunning) {
              audioCaptureManager
                .start(
                  activeSession.id,
                  config.audioRouting,
                  (pcmData) => sonioxStreamClient.sendAudio(pcmData),
                  offsetTimestamp,
                  handleTrackEnded,
                )
                .then(async () => {
                  if (!config.enableVideoCapture) return;
                  try {
                    await startVideoCapture(
                      activeSession.id,
                      offsetTimestamp,
                      config.videoCaptureSource,
                      config.videoCaptureSource === "screen" &&
                        config.audioRouting !== "mic-only",
                    );
                  } catch (err: unknown) {
                    console.error("Video capture failed:", err);
                    const errMsg =
                      err instanceof Error ? err.message : String(err);
                    dispatch(setIsCapturingVideo(false));
                    dispatch(
                      setStreamError(
                        `Video capture could not start: ${errMsg}`,
                      ),
                    );
                  }
                })
                .catch((err: unknown) => {
                  console.error("Audio recording setup failed:", err);
                  const errMsg =
                    err instanceof Error ? err.message : String(err);
                  sonioxStreamClient.disconnect();
                  void keepAliveManager.stop();
                  dispatch(stopRecordingState(errMsg));
                  alert(`Could not start recording: ${errMsg}`);
                });
            }
          },
          onReconnecting: (attempt) => {
            console.warn(
              `[Transcribee] Background STT reconnecting attempt #${attempt}...`,
            );
            dispatch(setIsReconnecting(true));
          },
          onReconnected: (bufferedDurationMs = 0) => {
            console.info(
              "[Transcribee] STT WebSocket reconnected successfully! Resuming stream with updated offset.",
            );
            dispatch(setIsReconnecting(false));
            dispatch(setStreamHealth("good"));
            dispatch(commitLiveTranscripts());
            const latest = store.getState().transcription.transcripts;
            if (latest.length > 0) pendingSave.current = latest;
            // Align newly reconnected stream tokens with the start of audio sent to the new socket
            currentStreamOffsetRef.current = Math.max(
              0,
              audioCaptureManager.getRecordedDurationMs() - bufferedDurationMs,
            );
          },
          onClose: async () => {
            isStartingRef.current = false;
            await stopVideoCapture();
            await audioCaptureManager.stop();
            await keepAliveManager.stop();
            await finalizeAndFlush();
            const existingError =
              store.getState().mediaControl.streamError ?? undefined;
            dispatch(stopRecordingState(existingError));
          },
          onError: (error) => {
            if (typeof error === "string") {
              console.warn(`Soniox error: ${error}`);
              dispatch(setStreamError(error));
            } else {
              dispatch(setStreamHealth("poor"));
            }
          },
          onTokens: (tokens) => {
            const streamOffset = currentStreamOffsetRef.current;
            const mappedTokens = tokens.map((t) => {
              const start = t.start_ms ?? 0;
              const end =
                t.end_ms ??
                (t.duration_ms !== undefined ? start + t.duration_ms : start);

              return {
                id: crypto.randomUUID(),
                sessionId: activeSession.id,
                text: t.text,
                speakerId: t.speaker,
                startTimestamp: start + streamOffset,
                endTimestamp: end + streamOffset,
                duration: end - start,
                isFinal: t.is_final,
                translationStatus: t.translation_status,
                language: t.language,
                offsetTimestamp: streamOffset,
              };
            });

            dispatch(updateTranscripts(mappedTokens));
            const latest = store.getState().transcription.transcripts;
            if (latest.length > 0) pendingSave.current = latest;
          },
        },
      );
    },
    [
      activeSession,
      config,
      dispatch,
      finalizeAndFlush,
      handleTrackEnded,
      startVideoCapture,
      stopVideoCapture,
    ],
  );

  const startRecording = useCallback(async () => {
    if (isStartingRef.current) return;
    if (!activeSession) {
      alert("Please load or create a session first.");
      return;
    }
    if (!config.sonioxApiKey) {
      alert("Please configure your Soniox API Key in Settings first.");
      openSettings();
      return;
    }

    isStartingRef.current = true;
    try {
      // Calculate timestamp offset if there is existing recording data
      let offsetTimestamp = 0;
      const lastChunk = await db.getLastAudioChunk(activeSession.id);
      if (lastChunk) {
        const lastChunkDurationMs = lastChunk.data.length / 16;
        offsetTimestamp = lastChunk.startTimestamp + lastChunkDurationMs;
      }

      // Initialize background resilience & keep-awake features
      await keepAliveManager.start({
        enableWakeLock: config.enableKeepAwake,
        onHeartbeat: () => {
          flushSave();
        },
        onSleepWake: (suspendedDurationMs) => {
          console.info(
            `[Transcribee] Resumed from sleep/standby (suspended for ${suspendedDurationMs}ms). Recovering streams...`,
          );
          audioCaptureManager.resumeIfSuspended();
          sonioxStreamClient.reconnectNow();
          flushSave();
        },
        onStopRequested: () => {
          stopRecording();
        },
        onSaveRequested: () => {
          flushSave();
        },
        onAudioContextResumeRequested: () => {
          audioCaptureManager.resumeIfSuspended();
        },
        onNetworkRestored: () => {
          sonioxStreamClient.reconnectNow();
        },
      });
      dispatch(setKeepAliveActive(true));

      startRecordingConnection(offsetTimestamp);
    } catch (err: unknown) {
      console.error("Audio recording setup failed:", err);
      const errMsg = err instanceof Error ? err.message : String(err);
      alert(`Could not start recording: ${errMsg}`);
      await stopRecordingWithError(errMsg);
    }
  }, [
    activeSession,
    config,
    openSettings,
    startRecordingConnection,
    stopRecording,
    stopRecordingWithError,
    flushSave,
    dispatch,
  ]);

  const applyLiveConfig = useCallback(
    async (prev: ConfigState, next: ConfigState) => {
      if (audioCaptureManager.isRunning && activeSession) {
        if (next.audioRouting !== prev.audioRouting) {
          const wasCapturing = videoCaptureManager.isRunning;
          const resumeOffset = audioCaptureManager.getRecordedDurationMs();
          if (wasCapturing) {
            await stopVideoCapture();
          }
          try {
            await audioCaptureManager.start(
              activeSession.id,
              next.audioRouting,
              (pcmData) => sonioxStreamClient.sendAudio(pcmData),
              resumeOffset,
              handleTrackEnded,
            );
            if (wasCapturing) {
              try {
                await startVideoCapture(
                  activeSession.id,
                  resumeOffset,
                  next.videoCaptureSource,
                  next.videoCaptureSource === "screen" &&
                    next.audioRouting !== "mic-only",
                );
              } catch (err: unknown) {
                console.error("Video capture restart failed:", err);
                const errMsg =
                  err instanceof Error ? err.message : String(err);
                dispatch(setIsCapturingVideo(false));
                dispatch(
                  setStreamError(`Video capture could not start: ${errMsg}`),
                );
              }
            }
          } catch (err: unknown) {
            console.error("Audio source switch failed:", err);
            const errMsg = err instanceof Error ? err.message : String(err);
            alert(`Audio source switch failed: ${errMsg}`);
            await stopRecordingWithError(`Audio source switch failed: ${errMsg}`);
            return;
          }
        } else if (
          next.videoCaptureSource !== prev.videoCaptureSource &&
          videoCaptureManager.isRunning
        ) {
          const resumeOffset = audioCaptureManager.getRecordedDurationMs();
          await stopVideoCapture();
          try {
            await startVideoCapture(
              activeSession.id,
              resumeOffset,
              next.videoCaptureSource,
              next.videoCaptureSource === "screen" &&
                next.audioRouting !== "mic-only",
            );
          } catch (err: unknown) {
            console.error("Video capture source switch failed:", err);
            const errMsg = err instanceof Error ? err.message : String(err);
            dispatch(setIsCapturingVideo(false));
            alert(`Could not start video capture: ${errMsg}`);
          }
        }
      }

      if (
        prev.googleApiKey !== next.googleApiKey ||
        prev.decisionModel !== next.decisionModel ||
        prev.videoMomentsMethod !== next.videoMomentsMethod
      ) {
        videoCaptureManager.updateDecisionConfig({
          googleApiKey: next.googleApiKey,
          decisionModel: next.decisionModel,
          momentMethod: next.videoMomentsMethod,
        });
      }

      if (hasSonioxConfigChanged(prev, next)) {
        sonioxStreamClient.updateConfig({
          ...next,
          apiKey: next.sonioxApiKey,
          model: next.transcriptionModel,
        });
      }
    },
    [
      activeSession,
      dispatch,
      handleTrackEnded,
      startVideoCapture,
      stopVideoCapture,
      stopRecordingWithError,
    ],
  );

  const toggleVideoCapture = useCallback(async () => {
    if (!audioCaptureManager.isRunning || !activeSession) {
      dispatch(
        updateConfig({ enableVideoCapture: !config.enableVideoCapture }),
      );
      return;
    }

    if (isTogglingVideoRef.current) return;
    isTogglingVideoRef.current = true;
    try {
      if (videoCaptureManager.isRunning) {
        await stopVideoCapture();
      } else {
        await startVideoCapture(
          activeSession.id,
          audioCaptureManager.getRecordedDurationMs(),
          config.videoCaptureSource,
          config.videoCaptureSource === "screen" &&
            config.audioRouting !== "mic-only",
        );
      }
    } catch (err: unknown) {
      console.error("Video capture toggle failed:", err);
      const errMsg = err instanceof Error ? err.message : String(err);
      dispatch(setIsCapturingVideo(false));
      alert(`Could not start video capture: ${errMsg}`);
    } finally {
      isTogglingVideoRef.current = false;
    }
  }, [
    activeSession,
    config.audioRouting,
    config.enableVideoCapture,
    config.videoCaptureSource,
    dispatch,
    startVideoCapture,
    stopVideoCapture,
  ]);

  const captureVideoMoment = useCallback(async () => {
    await videoCaptureManager.captureSnapshotNow(true);
  }, []);

  return {
    startRecording,
    stopRecording,
    applyLiveConfig,
    toggleVideoCapture,
    captureVideoMoment,
  };
}
