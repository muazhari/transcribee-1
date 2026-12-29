import { db } from "./db";

export interface ResamplerState {
  position: number;
  lastSample: number;
}

// Stateful linear interpolation resampler to prevent aliasing buzz and chunk-boundary clicks
export function downsampleLinear(
  buffer: Float32Array,
  inputSampleRate: number,
  outputSampleRate: number,
  state: ResamplerState,
): Float32Array {
  if (inputSampleRate === outputSampleRate || buffer.length === 0) return buffer;

  const ratio = inputSampleRate / outputSampleRate;
  let pos = state.position;
  const output = new Float32Array(Math.ceil((buffer.length - pos) / ratio));
  let outIdx = 0;

  while (Math.floor(pos) + 1 < buffer.length) {
    const i1 = Math.floor(pos);
    const fraction = pos - i1;
    const s1 = i1 < 0 ? state.lastSample : buffer[i1];
    output[outIdx++] = s1 * (1 - fraction) + buffer[i1 + 1] * fraction;
    pos += ratio;
  }

  state.position = pos - buffer.length;
  state.lastSample = buffer[buffer.length - 1];

  return output.subarray(0, outIdx);
}

const getAudioContextClass = () =>
  window.AudioContext ||
  (window as unknown as { webkitAudioContext: typeof AudioContext })
    .webkitAudioContext;

// Capture native screen/window resolution (up to 4K) so small text is not downscaled at source
export const SCREEN_VIDEO_CONSTRAINTS: MediaTrackConstraints = {
  frameRate: { ideal: 15, max: 30 },
  width: { max: 3840 },
  height: { max: 2160 },
};

export class AudioCaptureManager {
  private audioContext: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private speakerStream: MediaStream | null = null;
  private processorNode: AudioWorkletNode | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private speakerSource: MediaStreamAudioSourceNode | null = null;
  private mixedAudioDest: MediaStreamAudioDestinationNode | null = null;
  private sessionId: string | null = null;
  private recordedSamples: number = 0;
  private offsetTimestamp: number = 0;
  private onAudioDataCallback: ((data: Int16Array) => void) | null = null;
  private pendingSaves = new Set<Promise<void>>();
  private resamplerState: ResamplerState = { position: 0, lastSample: 0 };
  private pcmBuffer: Int16Array[] = [];
  private pcmBufferLength: number = 0;
  private isCapturing: boolean = false;
  private static activePlaybackContext: AudioContext | null = null;

  get isRunning(): boolean {
    return this.isCapturing;
  }

  getDisplayStream(): MediaStream | null {
    const track = this.speakerStream?.getVideoTracks()[0];
    return track && track.readyState === "live" ? this.speakerStream : null;
  }

  getMixedAudioTrack(): MediaStreamTrack | null {
    return this.mixedAudioDest?.stream.getAudioTracks()[0] ?? null;
  }

  getRecordedDurationMs(): number {
    return ((this.recordedSamples + this.pcmBufferLength) / 16000) * 1000 + this.offsetTimestamp;
  }

  async resumeIfSuspended(): Promise<void> {
    if (this.audioContext && this.audioContext.state === "suspended") {
      try {
        await this.audioContext.resume();
        console.log("[AudioCaptureManager] AudioContext resumed successfully.");
      } catch (err) {
        console.warn("[AudioCaptureManager] Failed to resume AudioContext:", err);
      }
    }
  }

  async start(
    sessionId: string,
    routing: "mix" | "mic-only" | "speaker-only",
    onAudioData: (data: Int16Array) => void,
    offsetTimestamp: number = 0,
    onTrackEnded?: () => void,
  ): Promise<void> {
    if (typeof window === "undefined") return;

    // Prevent multiple concurrent sessions/resource leaks
    await this.stop();

    this.sessionId = sessionId;
    this.onAudioDataCallback = onAudioData;
    this.recordedSamples = 0;
    this.offsetTimestamp = offsetTimestamp;
    this.resamplerState = { position: 0, lastSample: 0 };

    // Create the AudioContext using native hardware sample rate.
    // Avoid forcing requested sampleRate: 16000 because Chromium's MediaStreamAudioSourceNode
    // internal resampler ring buffer experiences clock drift over time, causing static noise after a few minutes.
    const AudioContextClass = getAudioContextClass();
    this.audioContext = new AudioContextClass();
    const contextSampleRate = this.audioContext.sampleRate;
    this.isCapturing = true;

    // Monitor AudioContext state transitions (e.g. background suspension, OS audio interrupts)
    if (this.audioContext && "onstatechange" in this.audioContext) {
      this.audioContext.onstatechange = () => {
        if (this.isCapturing && this.audioContext?.state === "suspended") {
          console.warn(
            "[AudioCaptureManager] AudioContext suspended in background; auto-resuming...",
          );
          this.audioContext.resume().catch((err) => {
            console.warn(
              "[AudioCaptureManager] Auto-resume of AudioContext failed:",
              err,
            );
          });
        }
      };
    }

    try {
      const getMic = routing === "mix" || routing === "mic-only";
      const getSpeaker = routing === "mix" || routing === "speaker-only";
      let trackEndNotified = false;
      const attachTrackEnded = (stream: MediaStream) => {
        if (!onTrackEnded) return;
        for (const track of stream.getAudioTracks()) {
          track.onended = () => {
            if (!this.isCapturing || trackEndNotified) return;
            trackEndNotified = true;
            onTrackEnded();
          };
        }
      };

      // 1. Initialize Microphone capture
      if (getMic) {
        this.micStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true },
          video: false,
        });
        if (!this.audioContext) {
          throw new Error(
            "AudioContext was closed during microphone initialization.",
          );
        }
        attachTrackEnded(this.micStream);
        this.micSource = this.audioContext.createMediaStreamSource(
          this.micStream,
        );
      }

      // 2. Initialize System/Speaker loopback capture
      if (getSpeaker) {
        this.speakerStream = await navigator.mediaDevices.getDisplayMedia({
          audio: true,
          video: SCREEN_VIDEO_CONSTRAINTS,
        });
        if (this.speakerStream.getAudioTracks().length === 0) {
          throw new Error(
            "No audio track found in display media. Please check 'Share system audio' when sharing.",
          );
        }
        if (!this.audioContext) {
          throw new Error(
            "AudioContext was closed during speaker initialization.",
          );
        }
        attachTrackEnded(this.speakerStream);
        this.speakerSource = this.audioContext.createMediaStreamSource(
          this.speakerStream,
        );
      }

      if (!this.audioContext) {
        throw new Error(
          "AudioContext was closed before audio worklet creation.",
        );
      }

      // 3. Build & load the AudioWorkletProcessor
      const processorCode = `
        class AudioProcessor extends AudioWorkletProcessor {
          constructor() {
            super();
            this.bufferSize = 4096;
            this.buffer = new Float32Array(this.bufferSize);
            this.bufferIndex = 0;
          }

          process(inputs) {
            const input = inputs[0];
            if (!input || input.length === 0 || !input[0]) return true;

            const channelCount = input.length;
            const sampleCount = input[0].length;

            for (let i = 0; i < sampleCount; i++) {
              let sum = 0;
              for (let c = 0; c < channelCount; c++) {
                if (input[c]) {
                  sum += input[c][i];
                }
              }
              this.buffer[this.bufferIndex++] = sum / (channelCount || 1);

              if (this.bufferIndex >= this.bufferSize) {
                this.port.postMessage(this.buffer);
                this.buffer = new Float32Array(this.bufferSize);
                this.bufferIndex = 0;
              }
            }
            return true;
          }
        }
        registerProcessor('audio-processor', AudioProcessor);
      `;

      const blob = new Blob([processorCode], {
        type: "application/javascript",
      });
      const blobUrl = URL.createObjectURL(blob);
      await this.audioContext.audioWorklet.addModule(blobUrl);
      URL.revokeObjectURL(blobUrl);

      this.processorNode = new AudioWorkletNode(
        this.audioContext,
        "audio-processor",
      );

      // Connect sources to the processor (and optional mixed destination for screen video)
      if (typeof this.audioContext.createMediaStreamDestination === "function") {
        this.mixedAudioDest = this.audioContext.createMediaStreamDestination();
        this.micSource?.connect(this.mixedAudioDest);
        this.speakerSource?.connect(this.mixedAudioDest);
      }
      this.micSource?.connect(this.processorNode);
      this.speakerSource?.connect(this.processorNode);
      this.processorNode.connect(this.audioContext.destination);

      // Handle raw buffer messages from the processor
      this.processorNode.port.onmessage = (event) => {
        const inputData = event.data as Float32Array;
        const downsampled = downsampleLinear(
          inputData,
          contextSampleRate,
          16000,
          this.resamplerState,
        );
        const pcm16 = this.floatTo16BitPCM(downsampled);

        this.onAudioDataCallback?.(pcm16);

        this.pcmBuffer.push(pcm16);
        this.pcmBufferLength += pcm16.length;
        if (this.pcmBufferLength >= 16000) this.flushPcm();
      };
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.isCapturing = false;

    // 1. Clean up worklet node
    if (this.processorNode) {
      this.processorNode.port.onmessage = null;
      this.processorNode.disconnect();
      this.processorNode = null;
    }

    // 2. Disconnect sources
    this.micSource?.disconnect();
    this.micSource = null;
    this.speakerSource?.disconnect();
    this.speakerSource = null;
    this.mixedAudioDest = null;
    this.flushPcm();

    // 3. Stop hardware streams without firing unexpected-end callbacks
    this.micStream?.getTracks().forEach((track) => {
      track.onended = null;
      track.stop();
    });
    this.micStream = null;
    this.speakerStream?.getTracks().forEach((track) => {
      track.onended = null;
      track.stop();
    });
    this.speakerStream = null;

    // 4. Wait for all pending database saves to complete
    if (this.pendingSaves.size > 0) {
      await Promise.all(this.pendingSaves).catch((err: unknown) => {
        console.error("Failed to await pending audio saves:", err);
      });
      this.pendingSaves.clear();
    }

    // 5. Close audio context
    if (this.audioContext) {
      this.audioContext.onstatechange = null;
    }
    if (this.audioContext && this.audioContext.state !== "closed") {
      try {
        await this.audioContext.close();
      } catch (err) {
        console.error("Failed to close AudioContext:", err);
      }
    }
    this.audioContext = null;

    // 6. Reset states
    this.sessionId = null;
    this.onAudioDataCallback = null;
    this.recordedSamples = 0;
    this.offsetTimestamp = 0;
    this.resamplerState = { position: 0, lastSample: 0 };
  }

  // Save buffered PCM as one DB record
  private flushPcm() {
    const total = this.pcmBufferLength;
    const parts = this.pcmBuffer;
    this.pcmBuffer = [];
    this.pcmBufferLength = 0;
    if (!this.sessionId || total === 0) return;

    const data = new Int16Array(total);
    let offset = 0;
    for (const part of parts) {
      data.set(part, offset);
      offset += part.length;
    }

    const chunkStartMs =
      (this.recordedSamples / 16000) * 1000 + this.offsetTimestamp;
    this.recordedSamples += total;

    const savePromise = db
      .saveAudioChunk({
        sessionId: this.sessionId,
        startTimestamp: chunkStartMs,
        data,
      })
      .catch((err: unknown) => {
        console.error("Failed to save audio chunk to DB:", err);
      });

    this.pendingSaves.add(savePromise);
    savePromise.finally(() => {
      this.pendingSaves.delete(savePromise);
    });
  }

  // Convert Float32Array [-1.0, 1.0] to Int16Array PCM
  private floatTo16BitPCM(input: Float32Array): Int16Array {
    const output = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      output[i] = s < 0 ? s * 32768 : s * 32767;
    }
    return output;
  }

  // Play exact token slice from DB
  static async playTokenAudio(
    sessionId: string,
    startTimestampMs: number,
    endTimestampMs: number,
  ): Promise<void> {
    if (typeof window === "undefined") return;

    // Add padding so playback doesn't cut off abruptly at the token boundaries
    const paddedStartMs = startTimestampMs - 800;
    const paddedEndMs = endTimestampMs + 800;

    // Get overlapping audio chunks
    const chunks = await db.getAudioChunksForRange(
      sessionId,
      paddedStartMs,
      paddedEndMs,
    );
    if (chunks.length === 0) {
      console.warn(
        "No audio chunks found for playback in range",
        paddedStartMs,
        endTimestampMs,
      );
      return;
    }

    // Concatenate all matching chunks
    const totalLength = chunks.reduce((acc, c) => acc + c.data.length, 0);
    const combinedInt16 = new Int16Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
      combinedInt16.set(chunk.data, offset);
      offset += chunk.data.length;
    }

    // Determine sample rate and offsets
    const SAMPLE_RATE = 16000;
    const firstChunkStartMs = chunks[0].startTimestamp;

    // Calculate crop positions in samples
    const startOffsetMs = paddedStartMs - firstChunkStartMs;
    const endOffsetMs = paddedEndMs - firstChunkStartMs;

    const cropStartSample = Math.max(
      0,
      Math.round(startOffsetMs * (SAMPLE_RATE / 1000)),
    );
    const cropEndSample = Math.min(
      totalLength,
      Math.round(endOffsetMs * (SAMPLE_RATE / 1000)),
    );

    if (cropStartSample >= cropEndSample) {
      console.warn(
        "Crop range is empty or invalid",
        cropStartSample,
        cropEndSample,
      );
      return;
    }

    const croppedInt16 = combinedInt16.subarray(cropStartSample, cropEndSample);
    const snippet = new Float32Array(croppedInt16.length);
    for (let i = 0; i < croppedInt16.length; i++) {
      snippet[i] = croppedInt16[i] / 32768.0;
    }

    // Play snippet using a short-lived AudioContext, closing any prior playback first
    if (
      this.activePlaybackContext &&
      this.activePlaybackContext.state !== "closed"
    ) {
      this.activePlaybackContext.close().catch(() => {});
    }
    const AudioContextClass = getAudioContextClass();
    const playCtx = new AudioContextClass();
    this.activePlaybackContext = playCtx;
    try {
      const buffer = playCtx.createBuffer(1, snippet.length, SAMPLE_RATE);
      buffer.copyToChannel(snippet, 0);

      const source = playCtx.createBufferSource();
      source.buffer = buffer;
      source.connect(playCtx.destination);

      source.onended = () => {
        if (this.activePlaybackContext === playCtx) {
          this.activePlaybackContext = null;
        }
        playCtx.close().catch((err) => {
          console.error(
            "Failed to close AudioContext after playback ended:",
            err,
          );
        });
      };

      source.start(0);
    } catch (e) {
      if (this.activePlaybackContext === playCtx) {
        this.activePlaybackContext = null;
      }
      playCtx.close().catch(() => {});
      throw e;
    }
  }

  static async getSessionAudioWavUrl(
    sessionId: string,
  ): Promise<string | null> {
    const chunks = await db.getSessionAudioChunks(sessionId);
    if (chunks.length === 0) return null;

    // Encode directly from chunks without copying the whole recording into one buffer
    return URL.createObjectURL(
      this.encodeWav(
        chunks.map((c) => c.data),
        16000,
      ),
    );
  }

  static encodeWav(
    samples: Int16Array | Int16Array[],
    sampleRate: number,
  ): Blob {
    const chunks = Array.isArray(samples) ? samples : [samples];
    const byteLength = chunks.reduce((acc, c) => acc + c.byteLength, 0);
    const header = new ArrayBuffer(44);
    const view = new DataView(header);
    const writeStr = (offset: number, str: string) => {
      for (let i = 0; i < str.length; i++) {
        view.setUint8(offset + i, str.charCodeAt(i));
      }
    };
    writeStr(0, "RIFF");
    view.setUint32(4, 36 + byteLength, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // Raw PCM
    view.setUint16(22, 1, true); // Mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true); // Block align (1 channel * 2 bytes)
    view.setUint16(34, 16, true); // 16-bit
    writeStr(36, "data");
    view.setUint32(40, byteLength, true);

    const parts: BlobPart[] = [header];
    for (const chunk of chunks) {
      parts.push(
        new Uint8Array(
          chunk.buffer as ArrayBuffer,
          chunk.byteOffset,
          chunk.byteLength,
        ),
      );
    }
    return new Blob(parts, { type: "audio/wav" });
  }
}

export const audioCaptureManager = new AudioCaptureManager();
