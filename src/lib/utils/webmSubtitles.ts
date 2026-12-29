import type { Transcript } from "../services/db";

export interface SubtitleCue {
  startMs: number;
  endMs: number;
  text: string;
}

const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_SEEK_HEAD = 0x114d9b74;
const ID_INFO = 0x1549a966;
const ID_DURATION = 0x4489;
const ID_TIMESTAMP_SCALE = 0x2ad7b1;
const ID_TRACKS = 0x1654ae6b;
const ID_TRACK_ENTRY = 0xae;
const ID_TRACK_NUMBER = 0xd7;
const ID_TRACK_UID = 0x73c5;
const ID_TRACK_TYPE = 0x83;
const ID_VIDEO = 0xe0;
const ID_PIXEL_WIDTH = 0xb0;
const ID_PIXEL_HEIGHT = 0xba;
const ID_FLAG_ENABLED = 0xb9;
const ID_FLAG_DEFAULT = 0x88;
const ID_FLAG_LACING = 0x9c;
const ID_CODEC_ID = 0x86;
const ID_LANGUAGE = 0x22b59c;
const ID_NAME = 0x536e;
const ID_CLUSTER = 0x1f43b675;
const ID_CLUSTER_TIMESTAMP = 0xe7;
const ID_SIMPLE_BLOCK = 0xa3;
const ID_BLOCK_GROUP = 0xa0;
const ID_BLOCK = 0xa1;
const ID_BLOCK_DURATION = 0x9b;
const ID_CUES = 0x1c53bb6b;
const ID_TAGS = 0x1254c367;
const ID_CHAPTERS = 0x1043a770;
const ID_ATTACHMENTS = 0x1941a469;

const TOP_LEVEL_SEGMENT_IDS = new Set([
  ID_CLUSTER,
  ID_CUES,
  ID_INFO,
  ID_TRACKS,
  ID_TAGS,
  ID_SEEK_HEAD,
  ID_CHAPTERS,
  ID_ATTACHMENTS,
  ID_EBML,
]);

const DEFAULT_TIMESTAMP_SCALE_NS = 1_000_000;
const MAX_INT16 = 32767;
const encoder = new TextEncoder();

interface EbmlHeader {
  id: number;
  idEnd: number;
  size: number | null;
  dataStart: number;
}

interface ParsedCluster {
  timestampTicks: number;
  rawData: Uint8Array;
}

function readVintLength(firstByte: number): number {
  if (firstByte === 0) return 0;
  let mask = 0x80;
  let len = 1;
  while (len <= 8 && (firstByte & mask) === 0) {
    mask >>= 1;
    len++;
  }
  return len;
}

function readElementHeader(
  data: Uint8Array,
  offset: number,
  end: number,
): EbmlHeader | null {
  if (offset >= end) return null;
  const idLen = readVintLength(data[offset]);
  if (idLen === 0 || idLen > 4 || offset + idLen > end) return null;

  let id = 0;
  for (let i = 0; i < idLen; i++) {
    id = id * 256 + data[offset + i];
  }
  const idEnd = offset + idLen;
  if (idEnd >= end) return null;

  const sizeLen = readVintLength(data[idEnd]);
  if (sizeLen === 0 || sizeLen > 8 || idEnd + sizeLen > end) return null;

  const firstMask = 0xff >> sizeLen;
  let size = data[idEnd] & firstMask;
  let allOnes = size === firstMask;
  for (let i = 1; i < sizeLen; i++) {
    const byte = data[idEnd + i];
    size = size * 256 + byte;
    if (byte !== 0xff) allOnes = false;
  }

  return {
    id,
    idEnd,
    size: allOnes ? null : size,
    dataStart: idEnd + sizeLen,
  };
}

function readVintValue(
  data: Uint8Array,
  offset: number,
): { value: number; length: number } | null {
  if (offset >= data.byteLength) return null;
  const length = readVintLength(data[offset]);
  if (length === 0 || length > 8 || offset + length > data.byteLength) {
    return null;
  }
  const firstMask = 0xff >> length;
  let value = data[offset] & firstMask;
  for (let i = 1; i < length; i++) {
    value = value * 256 + data[offset + i];
  }
  return { value, length };
}

function decodeAscii(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function readUint(data: Uint8Array, start: number, end: number): number {
  let value = 0;
  for (let i = start; i < end; i++) {
    value = value * 256 + data[i];
  }
  return value;
}

function encodeId(id: number): Uint8Array {
  const bytes: number[] = [];
  let rem = id;
  while (rem > 0) {
    bytes.unshift(rem % 256);
    rem = Math.floor(rem / 256);
  }
  return Uint8Array.from(bytes.length > 0 ? bytes : [0]);
}

function encodeVint(value: number): Uint8Array {
  let len = 1;
  while (len < 8 && value >= Math.pow(2, 7 * len) - 1) {
    len++;
  }
  const out = new Uint8Array(len);
  let rem = value;
  for (let i = len - 1; i >= 0; i--) {
    out[i] = rem % 256;
    rem = Math.floor(rem / 256);
  }
  out[0] |= 1 << (8 - len);
  return out;
}

function encodeUintBytes(value: number): Uint8Array {
  if (value <= 0) return Uint8Array.of(0);
  const bytes: number[] = [];
  let rem = Math.floor(value);
  while (rem > 0) {
    bytes.unshift(rem % 256);
    rem = Math.floor(rem / 256);
  }
  return Uint8Array.from(bytes);
}

function concatBytes(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function makeElement(id: number, payload: Uint8Array): Uint8Array {
  const idBytes = encodeId(id);
  const sizeBytes = encodeVint(payload.byteLength);
  return concatBytes([idBytes, sizeBytes, payload]);
}

function makeUintElement(id: number, value: number): Uint8Array {
  return makeElement(id, encodeUintBytes(value));
}

function makeStringElement(id: number, value: string): Uint8Array {
  return makeElement(id, encoder.encode(value));
}

function makeFloat64Element(id: number, value: number): Uint8Array {
  const payload = new Uint8Array(8);
  new DataView(payload.buffer).setFloat64(0, value, false);
  return makeElement(id, payload);
}

function findUnknownElementEnd(
  data: Uint8Array,
  start: number,
  end: number,
  isBoundary: (header: EbmlHeader) => boolean,
): number {
  let pos = start;
  while (pos < end) {
    const header = readElementHeader(data, pos, end);
    if (!header) return end;
    if (isBoundary(header)) return pos;
    if (header.size === null) {
      if (header.id === ID_BLOCK_GROUP) {
        pos = findUnknownElementEnd(
          data,
          header.dataStart,
          end,
          (inner) =>
            TOP_LEVEL_SEGMENT_IDS.has(inner.id) ||
            inner.id === ID_CLUSTER_TIMESTAMP ||
            inner.id === ID_SIMPLE_BLOCK ||
            inner.id === ID_BLOCK_GROUP,
        );
      } else {
        return end;
      }
    } else {
      const nextPos = header.dataStart + header.size;
      if (nextPos > end) return end;
      pos = nextPos;
    }
  }
  return end;
}

function parseTimestampScale(infoData: Uint8Array): number {
  let pos = 0;
  while (pos < infoData.byteLength) {
    const header = readElementHeader(infoData, pos, infoData.byteLength);
    if (!header || header.size === null) break;
    const elemEnd = Math.min(
      infoData.byteLength,
      header.dataStart + header.size,
    );
    if (header.id === ID_TIMESTAMP_SCALE) {
      const scale = readUint(infoData, header.dataStart, elemEnd);
      if (scale > 0) return scale;
    }
    pos = elemEnd;
  }
  return DEFAULT_TIMESTAMP_SCALE_NS;
}

function scanExistingTracks(tracksData: Uint8Array): {
  maxTrackNumber: number;
  usedUids: Set<number>;
} {
  let maxTrackNumber = 0;
  const usedUids = new Set<number>();
  let pos = 0;
  while (pos < tracksData.byteLength) {
    const header = readElementHeader(tracksData, pos, tracksData.byteLength);
    if (!header || header.size === null) break;
    const entryEnd = Math.min(
      tracksData.byteLength,
      header.dataStart + header.size,
    );
    if (header.id === ID_TRACK_ENTRY) {
      let innerPos = header.dataStart;
      while (innerPos < entryEnd) {
        const inner = readElementHeader(tracksData, innerPos, entryEnd);
        if (!inner || inner.size === null) break;
        const innerEnd = Math.min(entryEnd, inner.dataStart + inner.size);
        if (inner.id === ID_TRACK_NUMBER) {
          const num = readUint(tracksData, inner.dataStart, innerEnd);
          if (num > maxTrackNumber) maxTrackNumber = num;
        } else if (inner.id === ID_TRACK_UID) {
          usedUids.add(readUint(tracksData, inner.dataStart, innerEnd));
        }
        innerPos = innerEnd;
      }
    }
    pos = entryEnd;
  }
  return { maxTrackNumber, usedUids };
}

function readBlockRelativeTimestamp(blockData: Uint8Array): number {
  if (blockData.byteLength < 3) return 0;
  const trackLen = readVintLength(blockData[0]);
  if (trackLen === 0 || trackLen + 2 > blockData.byteLength) return 0;
  const raw = (blockData[trackLen] << 8) | blockData[trackLen + 1];
  return raw >= 0x8000 ? raw - 0x10000 : raw;
}

function readClusterTimestamp(clusterData: Uint8Array): number {
  let pos = 0;
  while (pos < clusterData.byteLength) {
    const header = readElementHeader(clusterData, pos, clusterData.byteLength);
    if (!header || header.size === null) break;
    const elemEnd = Math.min(
      clusterData.byteLength,
      header.dataStart + header.size,
    );
    if (header.id === ID_CLUSTER_TIMESTAMP) {
      return readUint(clusterData, header.dataStart, elemEnd);
    }
    pos = elemEnd;
  }
  return 0;
}

function buildSubtitleTrackEntry(
  trackNumber: number,
  trackUid: number,
): Uint8Array {
  return makeElement(
    ID_TRACK_ENTRY,
    concatBytes([
      makeUintElement(ID_TRACK_NUMBER, trackNumber),
      makeUintElement(ID_TRACK_UID, trackUid),
      makeUintElement(ID_TRACK_TYPE, 0x11), // Subtitle / Caption track
      makeUintElement(ID_FLAG_ENABLED, 1),
      makeUintElement(ID_FLAG_DEFAULT, 1),
      makeUintElement(ID_FLAG_LACING, 0),
      makeStringElement(ID_CODEC_ID, "D_WEBVTT/SUBTITLES"),
      makeStringElement(ID_LANGUAGE, "und"),
      makeStringElement(ID_NAME, "Transcript"),
    ]),
  );
}

function sanitizeCueText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/\n{2,}/g, "\n").trim();
}

function buildSubtitleBlockGroup(
  trackNumber: number,
  relTicks: number,
  durationTicks: number,
  cueText: string,
): Uint8Array {
  const trackBytes = encodeVint(trackNumber);
  const clampedRel = Math.max(-32768, Math.min(MAX_INT16, Math.round(relTicks)));
  const relUnsigned = clampedRel < 0 ? clampedRel + 0x10000 : clampedRel;
  // WebM D_WEBVTT/SUBTITLES block payload: "<cueId>\n<cueSettings>\n<cueText>"
  const payload = encoder.encode(`\n\n${cueText}`);

  const blockData = new Uint8Array(trackBytes.byteLength + 3 + payload.byteLength);
  blockData.set(trackBytes, 0);
  blockData[trackBytes.byteLength] = (relUnsigned >> 8) & 0xff;
  blockData[trackBytes.byteLength + 1] = relUnsigned & 0xff;
  blockData[trackBytes.byteLength + 2] = 0x00;
  blockData.set(payload, trackBytes.byteLength + 3);

  return makeElement(
    ID_BLOCK_GROUP,
    concatBytes([
      makeElement(ID_BLOCK, blockData),
      makeUintElement(ID_BLOCK_DURATION, Math.max(1, Math.round(durationTicks))),
    ]),
  );
}

interface CueInTicks {
  startTicks: number;
  durationTicks: number;
  text: string;
}

interface ClusterChildItem {
  relTicks: number;
  order: number;
  bytes: Uint8Array;
}

function rebuildClusterWithSubtitles(
  cluster: ParsedCluster,
  trackNumber: number,
  cues: CueInTicks[],
): Uint8Array {
  const headers: Uint8Array[] = [];
  const blocks: ClusterChildItem[] = [];
  const data = cluster.rawData;
  const end = data.byteLength;
  let pos = 0;
  let order = 0;

  while (pos < end) {
    const header = readElementHeader(data, pos, end);
    if (!header) break;
    let elemEnd: number;
    if (header.size === null) {
      if (header.id === ID_BLOCK_GROUP) {
        elemEnd = findUnknownElementEnd(
          data,
          header.dataStart,
          end,
          (inner) =>
            TOP_LEVEL_SEGMENT_IDS.has(inner.id) ||
            inner.id === ID_CLUSTER_TIMESTAMP ||
            inner.id === ID_SIMPLE_BLOCK ||
            inner.id === ID_BLOCK_GROUP,
        );
      } else {
        break;
      }
    } else {
      elemEnd = Math.min(end, header.dataStart + header.size);
    }

    const childBytes =
      header.size === null
        ? makeElement(header.id, data.subarray(header.dataStart, elemEnd))
        : data.subarray(pos, elemEnd);

    if (header.id === ID_SIMPLE_BLOCK) {
      blocks.push({
        relTicks: readBlockRelativeTimestamp(
          data.subarray(header.dataStart, elemEnd),
        ),
        order: order++,
        bytes: childBytes,
      });
    } else if (header.id === ID_BLOCK_GROUP) {
      let relTicks = 0;
      let innerPos = header.dataStart;
      while (innerPos < elemEnd) {
        const inner = readElementHeader(data, innerPos, elemEnd);
        if (!inner || inner.size === null) break;
        const innerEnd = Math.min(elemEnd, inner.dataStart + inner.size);
        if (inner.id === ID_BLOCK) {
          relTicks = readBlockRelativeTimestamp(
            data.subarray(inner.dataStart, innerEnd),
          );
          break;
        }
        innerPos = innerEnd;
      }
      blocks.push({
        relTicks,
        order: order++,
        bytes: childBytes,
      });
    } else {
      headers.push(childBytes);
    }
    pos = elemEnd;
  }

  for (const cue of cues) {
    const relTicks = cue.startTicks - cluster.timestampTicks;
    blocks.push({
      relTicks,
      order: order++,
      bytes: buildSubtitleBlockGroup(
        trackNumber,
        relTicks,
        cue.durationTicks,
        cue.text,
      ),
    });
  }

  blocks.sort((a, b) => a.relTicks - b.relTicks || a.order - b.order);

  return makeElement(
    ID_CLUSTER,
    concatBytes([...headers, ...blocks.map((b) => b.bytes)]),
  );
}

export function buildSegmentSubtitleCues(
  transcripts: Transcript[],
  segmentStartMs: number,
  segmentEndMs: number,
): SubtitleCue[] {
  const hasBoundedEnd = segmentEndMs > segmentStartMs;
  const cues: SubtitleCue[] = [];
  for (const t of transcripts) {
    const body = t.text.trim();
    if (!body) continue;
    if (t.endTimestamp <= segmentStartMs) continue;
    if (hasBoundedEnd && t.startTimestamp >= segmentEndMs + 2000) continue;

    const startMs = Math.max(0, Math.round(t.startTimestamp - segmentStartMs));
    const endMs = Math.max(
      startMs + 1,
      Math.round(t.endTimestamp - segmentStartMs),
    );
    const translation = t.translation?.trim();
    const text = `Speaker ${t.speakerId}: ${body}${translation ? `\n(${translation})` : ""}`;
    cues.push({ startMs, endMs, text });
  }
  return cues.sort((a, b) => a.startMs - b.startMs);
}

export interface WebmSegmentInput {
  bytes: Uint8Array<ArrayBuffer>;
  startTimestamp: number;
  endTimestamp: number;
}

export interface StitchedTimelineEntry {
  sourceStartMs: number;
  sourceEndMs: number;
  stitchedStartMs: number;
  stitchedEndMs: number;
}

export interface StitchedWebmResult {
  bytes: Uint8Array<ArrayBuffer>;
  timelineMap: StitchedTimelineEntry[];
}

export interface StitchWebmOptions {
  /** Target minimum total duration in ms (e.g. transcript end timestamp). */
  targetDurationMs?: number;
  /** Optional valid single encoded video keyframe payload matching the video track codec. */
  gapVideoKeyframe?: Uint8Array;
  /** Interval in ms between repeated gap video keyframes (default 1000). */
  gapKeyframeIntervalMs?: number;
  /** Minimum gap length in ms before inserting gap keyframes (default 100). */
  minGapFillMs?: number;
}

export interface WebmVideoTrackInfo {
  codecId: string;
  width: number;
  height: number;
}

interface ParsedTrackEntry {
  trackNumber: number;
  trackUid: number;
  trackType: number;
  codecId: string;
  pixelWidth?: number;
  pixelHeight?: number;
  rawPayload: Uint8Array;
}

interface ParsedWebmFile {
  ebmlHeaderBytes: Uint8Array;
  infoPayload: Uint8Array | null;
  timestampScaleNs: number;
  tracksData: Uint8Array | null;
  otherMetadata: Uint8Array[];
  clusters: ParsedCluster[];
  startTimestamp: number;
  endTimestamp: number;
}

function parseTrackEntries(tracksData: Uint8Array): ParsedTrackEntry[] {
  const entries: ParsedTrackEntry[] = [];
  let pos = 0;
  while (pos < tracksData.byteLength) {
    const header = readElementHeader(tracksData, pos, tracksData.byteLength);
    if (!header || header.size === null) break;
    const entryEnd = Math.min(
      tracksData.byteLength,
      header.dataStart + header.size,
    );
    if (header.id === ID_TRACK_ENTRY) {
      let trackNumber = 0;
      let trackUid = 0;
      let trackType = 0;
      let codecId = "";
      let pixelWidth: number | undefined;
      let pixelHeight: number | undefined;
      let innerPos = header.dataStart;
      while (innerPos < entryEnd) {
        const inner = readElementHeader(tracksData, innerPos, entryEnd);
        if (!inner || inner.size === null) break;
        const innerEnd = Math.min(entryEnd, inner.dataStart + inner.size);
        if (inner.id === ID_TRACK_NUMBER) {
          trackNumber = readUint(tracksData, inner.dataStart, innerEnd);
        } else if (inner.id === ID_TRACK_UID) {
          trackUid = readUint(tracksData, inner.dataStart, innerEnd);
        } else if (inner.id === ID_TRACK_TYPE) {
          trackType = readUint(tracksData, inner.dataStart, innerEnd);
        } else if (inner.id === ID_CODEC_ID) {
          codecId = decodeAscii(tracksData.subarray(inner.dataStart, innerEnd));
        } else if (inner.id === ID_VIDEO) {
          let vidPos = inner.dataStart;
          while (vidPos < innerEnd) {
            const vidElem = readElementHeader(tracksData, vidPos, innerEnd);
            if (!vidElem || vidElem.size === null) break;
            const vidEnd = Math.min(innerEnd, vidElem.dataStart + vidElem.size);
            if (vidElem.id === ID_PIXEL_WIDTH) {
              pixelWidth = readUint(tracksData, vidElem.dataStart, vidEnd);
            } else if (vidElem.id === ID_PIXEL_HEIGHT) {
              pixelHeight = readUint(tracksData, vidElem.dataStart, vidEnd);
            }
            vidPos = vidEnd;
          }
        }
        innerPos = innerEnd;
      }
      entries.push({
        trackNumber,
        trackUid,
        trackType,
        codecId,
        pixelWidth,
        pixelHeight,
        rawPayload: tracksData.subarray(header.dataStart, entryEnd),
      });
    }
    pos = entryEnd;
  }
  return entries;
}

function rewriteTrackEntry(
  rawPayload: Uint8Array,
  newTrackNumber: number,
  newTrackUid: number,
): Uint8Array {
  const children: Uint8Array[] = [];
  let hasNumber = false;
  let hasUid = false;
  let pos = 0;
  while (pos < rawPayload.byteLength) {
    const header = readElementHeader(rawPayload, pos, rawPayload.byteLength);
    if (!header || header.size === null) break;
    const elemEnd = Math.min(
      rawPayload.byteLength,
      header.dataStart + header.size,
    );
    if (header.id === ID_TRACK_NUMBER) {
      children.push(makeUintElement(ID_TRACK_NUMBER, newTrackNumber));
      hasNumber = true;
    } else if (header.id === ID_TRACK_UID) {
      children.push(makeUintElement(ID_TRACK_UID, newTrackUid));
      hasUid = true;
    } else {
      children.push(rawPayload.subarray(pos, elemEnd));
    }
    pos = elemEnd;
  }
  if (!hasNumber) {
    children.unshift(makeUintElement(ID_TRACK_NUMBER, newTrackNumber));
  }
  if (!hasUid) {
    children.splice(
      hasNumber ? 1 : 0,
      0,
      makeUintElement(ID_TRACK_UID, newTrackUid),
    );
  }
  return makeElement(ID_TRACK_ENTRY, concatBytes(children));
}

function rewriteBlockData(
  blockData: Uint8Array,
  newTrackNumber: number,
  scaleRatio: number,
): { bytes: Uint8Array; relTicks: number } {
  const parsedTrack = readVintValue(blockData, 0);
  if (!parsedTrack || parsedTrack.length + 3 > blockData.byteLength) {
    return { bytes: blockData, relTicks: 0 };
  }
  const rawRel =
    (blockData[parsedTrack.length] << 8) | blockData[parsedTrack.length + 1];
  const origRel = rawRel >= 0x8000 ? rawRel - 0x10000 : rawRel;
  if (parsedTrack.value === newTrackNumber && scaleRatio === 1) {
    return { bytes: blockData, relTicks: origRel };
  }

  const scaledRel = Math.max(
    -32768,
    Math.min(MAX_INT16, Math.round(origRel * scaleRatio)),
  );
  const relUnsigned = scaledRel < 0 ? scaledRel + 0x10000 : scaledRel;
  const newTrackBytes = encodeVint(newTrackNumber);
  const tail = blockData.subarray(parsedTrack.length + 2);
  const out = new Uint8Array(newTrackBytes.byteLength + 2 + tail.byteLength);
  out.set(newTrackBytes, 0);
  out[newTrackBytes.byteLength] = (relUnsigned >> 8) & 0xff;
  out[newTrackBytes.byteLength + 1] = relUnsigned & 0xff;
  out.set(tail, newTrackBytes.byteLength + 2);
  return { bytes: out, relTicks: scaledRel };
}

function rebuildInfoWithDuration(
  infoPayload: Uint8Array | null,
  durationTicks: number,
): Uint8Array {
  const children: Uint8Array[] = [];
  if (infoPayload) {
    let pos = 0;
    while (pos < infoPayload.byteLength) {
      const header = readElementHeader(
        infoPayload,
        pos,
        infoPayload.byteLength,
      );
      if (!header || header.size === null) break;
      const elemEnd = Math.min(
        infoPayload.byteLength,
        header.dataStart + header.size,
      );
      if (header.id !== ID_DURATION) {
        children.push(infoPayload.subarray(pos, elemEnd));
      }
      pos = elemEnd;
    }
  } else {
    children.push(
      makeUintElement(ID_TIMESTAMP_SCALE, DEFAULT_TIMESTAMP_SCALE_NS),
    );
  }
  if (durationTicks > 0) {
    children.push(makeFloat64Element(ID_DURATION, durationTicks));
  }
  return makeElement(ID_INFO, concatBytes(children));
}

function parseWebmFile(input: WebmSegmentInput): ParsedWebmFile | null {
  const data = input.bytes;
  if (data.byteLength < 8) return null;

  const ebmlHeader = readElementHeader(data, 0, data.byteLength);
  if (!ebmlHeader || ebmlHeader.id !== ID_EBML || ebmlHeader.size === null) {
    return null;
  }
  const ebmlEnd = ebmlHeader.dataStart + ebmlHeader.size;
  if (ebmlEnd >= data.byteLength) return null;

  const segHeader = readElementHeader(data, ebmlEnd, data.byteLength);
  if (!segHeader || segHeader.id !== ID_SEGMENT) return null;

  const segEnd =
    segHeader.size === null
      ? data.byteLength
      : Math.min(data.byteLength, segHeader.dataStart + segHeader.size);

  let timestampScaleNs = DEFAULT_TIMESTAMP_SCALE_NS;
  let infoPayload: Uint8Array | null = null;
  let tracksData: Uint8Array | null = null;
  const otherMetadata: Uint8Array[] = [];
  const clusters: ParsedCluster[] = [];

  let pos = segHeader.dataStart;
  while (pos < segEnd) {
    const header = readElementHeader(data, pos, segEnd);
    if (!header) break;

    if (header.id === ID_CLUSTER) {
      const clusterEnd =
        header.size === null
          ? findUnknownElementEnd(data, header.dataStart, segEnd, (next) =>
              TOP_LEVEL_SEGMENT_IDS.has(next.id),
            )
          : Math.min(segEnd, header.dataStart + header.size);
      const rawData = data.subarray(header.dataStart, clusterEnd);
      clusters.push({
        timestampTicks: readClusterTimestamp(rawData),
        rawData,
      });
      pos = clusterEnd;
      continue;
    }

    if (header.size === null) break;
    const elemEnd = Math.min(segEnd, header.dataStart + header.size);

    if (header.id === ID_SEEK_HEAD || header.id === ID_CUES) {
      pos = elemEnd;
      continue;
    }

    if (header.id === ID_INFO) {
      infoPayload = data.subarray(header.dataStart, elemEnd);
      timestampScaleNs = parseTimestampScale(infoPayload);
    } else if (header.id === ID_TRACKS) {
      tracksData = data.subarray(header.dataStart, elemEnd);
    } else {
      otherMetadata.push(data.subarray(pos, elemEnd));
    }
    pos = elemEnd;
  }

  if (!tracksData) return null;

  return {
    ebmlHeaderBytes: data.subarray(0, ebmlEnd),
    infoPayload,
    timestampScaleNs,
    tracksData,
    otherMetadata,
    clusters,
    startTimestamp: input.startTimestamp,
    endTimestamp: input.endTimestamp,
  };
}

export function inspectWebmVideoTrack(
  webmBytes: Uint8Array<ArrayBuffer>,
): WebmVideoTrackInfo | null {
  const parsed = parseWebmFile({
    bytes: webmBytes,
    startTimestamp: 0,
    endTimestamp: 0,
  });
  if (!parsed?.tracksData) return null;
  const entries = parseTrackEntries(parsed.tracksData);
  const video = entries.find((e) => e.trackType === 1);
  if (!video || !video.codecId) return null;
  return {
    codecId: video.codecId,
    width: video.pixelWidth && video.pixelWidth > 0 ? video.pixelWidth : 1280,
    height:
      video.pixelHeight && video.pixelHeight > 0 ? video.pixelHeight : 720,
  };
}

export function extractFirstVideoKeyframe(
  webmBytes: Uint8Array<ArrayBuffer>,
): Uint8Array | null {
  const parsed = parseWebmFile({
    bytes: webmBytes,
    startTimestamp: 0,
    endTimestamp: 0,
  });
  if (!parsed?.tracksData) return null;
  const video = parseTrackEntries(parsed.tracksData).find(
    (e) => e.trackType === 1,
  );
  if (!video) return null;

  for (const cluster of parsed.clusters) {
    const data = cluster.rawData;
    const end = data.byteLength;
    let pos = 0;
    while (pos < end) {
      const header = readElementHeader(data, pos, end);
      if (!header) break;
      if (header.size === null) {
        if (header.id === ID_BLOCK_GROUP) {
          pos = findUnknownElementEnd(
            data,
            header.dataStart,
            end,
            (inner) =>
              TOP_LEVEL_SEGMENT_IDS.has(inner.id) ||
              inner.id === ID_CLUSTER_TIMESTAMP ||
              inner.id === ID_SIMPLE_BLOCK ||
              inner.id === ID_BLOCK_GROUP,
          );
          continue;
        }
        break;
      }
      const elemEnd = Math.min(end, header.dataStart + header.size);
      if (header.id === ID_SIMPLE_BLOCK) {
        const block = data.subarray(header.dataStart, elemEnd);
        const track = readVintValue(block, 0);
        if (
          track &&
          track.value === video.trackNumber &&
          track.length + 3 < block.byteLength &&
          (block[track.length + 2] & 0x80) !== 0
        ) {
          return block.slice(track.length + 3);
        }
      }
      pos = elemEnd;
    }
  }
  return null;
}

function buildKeyframeSimpleBlock(
  trackNumber: number,
  relTicks: number,
  framePayload: Uint8Array,
): Uint8Array {
  const trackBytes = encodeVint(trackNumber);
  const clampedRel = Math.max(-32768, Math.min(MAX_INT16, Math.round(relTicks)));
  const relUnsigned = clampedRel < 0 ? clampedRel + 0x10000 : clampedRel;
  const blockData = new Uint8Array(
    trackBytes.byteLength + 3 + framePayload.byteLength,
  );
  blockData.set(trackBytes, 0);
  blockData[trackBytes.byteLength] = (relUnsigned >> 8) & 0xff;
  blockData[trackBytes.byteLength + 1] = relUnsigned & 0xff;
  blockData[trackBytes.byteLength + 2] = 0x80; // Keyframe flag
  blockData.set(framePayload, trackBytes.byteLength + 3);
  return makeElement(ID_SIMPLE_BLOCK, blockData);
}

function buildGapClusters(
  gapStartTicks: number,
  gapEndTicks: number,
  videoTrackNumber: number,
  keyframePayload: Uint8Array,
  intervalTicks: number,
  framePadTicks: number,
  includeEndFrame: boolean,
): Uint8Array[] {
  const clusters: Uint8Array[] = [];
  if (gapEndTicks <= gapStartTicks) return clusters;

  const step = Math.max(1, Math.round(intervalTicks));
  const timestamps: number[] = [];
  for (let ts = gapStartTicks; ts < gapEndTicks; ts += step) {
    timestamps.push(ts);
  }
  if (includeEndFrame) {
    const endFrameTs = Math.max(gapStartTicks, gapEndTicks - framePadTicks);
    if (
      timestamps.length === 0 ||
      endFrameTs - timestamps[timestamps.length - 1] > framePadTicks
    ) {
      timestamps.push(endFrameTs);
    }
  }

  for (const ts of timestamps) {
    clusters.push(
      makeElement(
        ID_CLUSTER,
        concatBytes([
          makeUintElement(ID_CLUSTER_TIMESTAMP, Math.round(ts)),
          buildKeyframeSimpleBlock(videoTrackNumber, 0, keyframePayload),
        ]),
      ),
    );
  }
  return clusters;
}

export function hasTimelineGaps(
  segments: Array<{ startTimestamp: number; endTimestamp: number }>,
  targetDurationMs: number = 0,
  minGapMs: number = 100,
): boolean {
  if (segments.length === 0) return targetDurationMs > 0;
  const sorted = [...segments].sort(
    (a, b) => a.startTimestamp - b.startTimestamp,
  );
  let cursor = 0;
  for (const seg of sorted) {
    if (seg.startTimestamp - cursor >= minGapMs) return true;
    if (seg.endTimestamp > cursor) cursor = seg.endTimestamp;
  }
  return targetDurationMs - cursor >= minGapMs;
}

export function stitchWebmSegments(
  segments: WebmSegmentInput[],
  options?: StitchWebmOptions,
): StitchedWebmResult {
  if (segments.length === 0) {
    return { bytes: new Uint8Array(0), timelineMap: [] };
  }

  const ordered = [...segments].sort(
    (a, b) => a.startTimestamp - b.startTimestamp,
  );
  const targetDurationMs = Math.max(0, options?.targetDurationMs ?? 0);

  if (
    ordered.length === 1 &&
    ordered[0].startTimestamp <= 0 &&
    targetDurationMs <= ordered[0].endTimestamp
  ) {
    const seg = ordered[0];
    return {
      bytes: seg.bytes,
      timelineMap: [
        {
          sourceStartMs: seg.startTimestamp,
          sourceEndMs: seg.endTimestamp,
          stitchedStartMs: 0,
          stitchedEndMs: Math.max(0, seg.endTimestamp - seg.startTimestamp),
        },
      ],
    };
  }

  const parsed: ParsedWebmFile[] = [];
  for (const seg of ordered) {
    const file = parseWebmFile(seg);
    if (file) parsed.push(file);
  }

  if (parsed.length === 0) {
    let cursorMs = 0;
    const timelineMap: StitchedTimelineEntry[] = [];
    for (const seg of ordered) {
      const startMs = Math.max(cursorMs, Math.max(0, seg.startTimestamp));
      const dur = Math.max(0, seg.endTimestamp - seg.startTimestamp);
      timelineMap.push({
        sourceStartMs: seg.startTimestamp,
        sourceEndMs: seg.endTimestamp,
        stitchedStartMs: startMs,
        stitchedEndMs: startMs + dur,
      });
      cursorMs = startMs + dur;
    }
    return {
      bytes: concatBytes(ordered.map((s) => s.bytes)),
      timelineMap,
    };
  }

  const baseFile = parsed[0];
  const baseTimestampScaleNs = baseFile.timestampScaleNs;
  const ticksPerMs = 1_000_000 / baseTimestampScaleNs;
  const msPerTick = baseTimestampScaleNs / 1_000_000;
  const framePadTicks = Math.max(1, Math.round(33 * ticksPerMs));
  const gapIntervalTicks = Math.max(
    framePadTicks,
    Math.round((options?.gapKeyframeIntervalMs ?? 1000) * ticksPerMs),
  );
  const minGapFillTicks = Math.max(
    1,
    Math.round((options?.minGapFillMs ?? 100) * ticksPerMs),
  );
  const gapVideoKeyframe = options?.gapVideoKeyframe;

  const mergedTrackByKey = new Map<string, number>();
  const usedUids = new Set<number>();
  const mergedTrackElements: Uint8Array[] = [];
  const segmentTrackRemaps: Array<Map<number, number>> = [];
  let nextTrackNumber = 1;
  let mergedVideoTrackNumber: number | null = null;

  for (const file of parsed) {
    const entries = parseTrackEntries(file.tracksData ?? new Uint8Array(0));
    const remap = new Map<number, number>();
    for (const entry of entries) {
      const key = `${entry.trackType}:${entry.codecId}`;
      const existingNumber = mergedTrackByKey.get(key);
      if (existingNumber !== undefined) {
        remap.set(entry.trackNumber, existingNumber);
      } else {
        const assignedNumber = nextTrackNumber++;
        let assignedUid = entry.trackUid || 0x53544943 + assignedNumber;
        while (usedUids.has(assignedUid)) {
          assignedUid++;
        }
        usedUids.add(assignedUid);
        mergedTrackByKey.set(key, assignedNumber);
        remap.set(entry.trackNumber, assignedNumber);
        if (entry.trackType === 1 && mergedVideoTrackNumber === null) {
          mergedVideoTrackNumber = assignedNumber;
        }
        mergedTrackElements.push(
          rewriteTrackEntry(entry.rawPayload, assignedNumber, assignedUid),
        );
      }
    }
    segmentTrackRemaps.push(remap);
  }

  const stitchedClusters: Uint8Array[] = [];
  const timelineMap: StitchedTimelineEntry[] = [];
  let cursorTicks = 0;

  for (let segIdx = 0; segIdx < parsed.length; segIdx++) {
    const file = parsed[segIdx];
    const remap = segmentTrackRemaps[segIdx];
    const scaleRatio = file.timestampScaleNs / baseTimestampScaleNs;

    // Preserve gaps before this segment (leading gap before first segment, or middle gaps)
    const desiredStartTicks = Math.max(
      0,
      Math.round(file.startTimestamp * ticksPerMs),
    );
    const segStartTicks = Math.max(cursorTicks, desiredStartTicks);
    if (segStartTicks > cursorTicks) {
      if (
        gapVideoKeyframe &&
        mergedVideoTrackNumber !== null &&
        segStartTicks - cursorTicks >= minGapFillTicks
      ) {
        stitchedClusters.push(
          ...buildGapClusters(
            cursorTicks,
            segStartTicks,
            mergedVideoTrackNumber,
            gapVideoKeyframe,
            gapIntervalTicks,
            framePadTicks,
            false,
          ),
        );
      }
      cursorTicks = segStartTicks;
    }

    let baseOffsetTicks = 0;
    if (file.clusters.length > 0) {
      baseOffsetTicks = file.clusters[0].timestampTicks;
      for (let i = 1; i < file.clusters.length; i++) {
        if (file.clusters[i].timestampTicks < baseOffsetTicks) {
          baseOffsetTicks = file.clusters[i].timestampTicks;
        }
      }
    }

    let segMaxEndTicks = 0;

    for (const cluster of file.clusters) {
      const localClusterTicks = Math.max(
        0,
        Math.round((cluster.timestampTicks - baseOffsetTicks) * scaleRatio),
      );
      const newClusterTicks = cursorTicks + localClusterTicks;
      if (localClusterTicks > segMaxEndTicks) {
        segMaxEndTicks = localClusterTicks;
      }

      const outChildren: Uint8Array[] = [];
      let hasClusterTs = false;
      const data = cluster.rawData;
      const end = data.byteLength;
      let pos = 0;

      while (pos < end) {
        const header = readElementHeader(data, pos, end);
        if (!header) break;
        let elemEnd: number;
        if (header.size === null) {
          if (header.id === ID_BLOCK_GROUP) {
            elemEnd = findUnknownElementEnd(
              data,
              header.dataStart,
              end,
              (inner) =>
                TOP_LEVEL_SEGMENT_IDS.has(inner.id) ||
                inner.id === ID_CLUSTER_TIMESTAMP ||
                inner.id === ID_SIMPLE_BLOCK ||
                inner.id === ID_BLOCK_GROUP,
            );
          } else {
            break;
          }
        } else {
          elemEnd = Math.min(end, header.dataStart + header.size);
        }

        if (header.id === ID_CLUSTER_TIMESTAMP) {
          outChildren.push(
            makeUintElement(ID_CLUSTER_TIMESTAMP, newClusterTicks),
          );
          hasClusterTs = true;
        } else if (header.id === ID_SIMPLE_BLOCK) {
          const blockPayload = data.subarray(header.dataStart, elemEnd);
          const parsedTrack = readVintValue(blockPayload, 0);
          const targetTrack =
            parsedTrack && remap.has(parsedTrack.value)
              ? remap.get(parsedTrack.value)!
              : (parsedTrack?.value ?? 1);
          const rewritten = rewriteBlockData(
            blockPayload,
            targetTrack,
            scaleRatio,
          );
          outChildren.push(makeElement(ID_SIMPLE_BLOCK, rewritten.bytes));
          const blockEnd = localClusterTicks + rewritten.relTicks;
          if (blockEnd > segMaxEndTicks) segMaxEndTicks = blockEnd;
        } else if (header.id === ID_BLOCK_GROUP) {
          const groupChildren: Uint8Array[] = [];
          let relTicks = 0;
          let blockDurationTicks = 0;
          let innerPos = header.dataStart;
          while (innerPos < elemEnd) {
            const inner = readElementHeader(data, innerPos, elemEnd);
            if (!inner || inner.size === null) break;
            const innerEnd = Math.min(elemEnd, inner.dataStart + inner.size);
            if (inner.id === ID_BLOCK) {
              const blockPayload = data.subarray(inner.dataStart, innerEnd);
              const parsedTrack = readVintValue(blockPayload, 0);
              const targetTrack =
                parsedTrack && remap.has(parsedTrack.value)
                  ? remap.get(parsedTrack.value)!
                  : (parsedTrack?.value ?? 1);
              const rewritten = rewriteBlockData(
                blockPayload,
                targetTrack,
                scaleRatio,
              );
              relTicks = rewritten.relTicks;
              groupChildren.push(makeElement(ID_BLOCK, rewritten.bytes));
            } else if (inner.id === ID_BLOCK_DURATION) {
              const origDur = readUint(data, inner.dataStart, innerEnd);
              blockDurationTicks = Math.max(
                0,
                Math.round(origDur * scaleRatio),
              );
              groupChildren.push(
                makeUintElement(ID_BLOCK_DURATION, blockDurationTicks),
              );
            } else {
              groupChildren.push(data.subarray(innerPos, innerEnd));
            }
            innerPos = innerEnd;
          }
          outChildren.push(makeElement(ID_BLOCK_GROUP, concatBytes(groupChildren)));
          const blockEnd = localClusterTicks + relTicks + blockDurationTicks;
          if (blockEnd > segMaxEndTicks) segMaxEndTicks = blockEnd;
        } else if (header.size === null) {
          outChildren.push(
            makeElement(header.id, data.subarray(header.dataStart, elemEnd)),
          );
        } else {
          outChildren.push(data.subarray(pos, elemEnd));
        }

        pos = elemEnd;
      }

      if (!hasClusterTs) {
        outChildren.unshift(
          makeUintElement(ID_CLUSTER_TIMESTAMP, newClusterTicks),
        );
      }

      stitchedClusters.push(makeElement(ID_CLUSTER, concatBytes(outChildren)));
    }

    const segDurTicks =
      file.clusters.length > 0
        ? segMaxEndTicks + framePadTicks
        : Math.max(
            0,
            Math.round((file.endTimestamp - file.startTimestamp) * ticksPerMs),
          );

    const stitchedStartMs = Math.round(cursorTicks * msPerTick);
    const stitchedEndMs = Math.round((cursorTicks + segDurTicks) * msPerTick);
    timelineMap.push({
      sourceStartMs: file.startTimestamp,
      sourceEndMs: file.endTimestamp,
      stitchedStartMs,
      stitchedEndMs,
    });
    cursorTicks += segDurTicks;
  }

  // Fill trailing gap up to transcript/target duration
  const targetDurationTicks = Math.round(targetDurationMs * ticksPerMs);
  if (targetDurationTicks > cursorTicks) {
    if (
      gapVideoKeyframe &&
      mergedVideoTrackNumber !== null &&
      targetDurationTicks - cursorTicks >= minGapFillTicks
    ) {
      stitchedClusters.push(
        ...buildGapClusters(
          cursorTicks,
          targetDurationTicks,
          mergedVideoTrackNumber,
          gapVideoKeyframe,
          gapIntervalTicks,
          framePadTicks,
          true,
        ),
      );
    }
    cursorTicks = targetDurationTicks;
  }

  const updatedInfo = rebuildInfoWithDuration(
    baseFile.infoPayload,
    cursorTicks,
  );
  const mergedTracksElement = makeElement(
    ID_TRACKS,
    concatBytes(mergedTrackElements),
  );

  const segmentPayload = concatBytes([
    updatedInfo,
    mergedTracksElement,
    ...baseFile.otherMetadata,
    ...stitchedClusters,
  ]);

  return {
    bytes: concatBytes([
      baseFile.ebmlHeaderBytes,
      makeElement(ID_SEGMENT, segmentPayload),
    ]),
    timelineMap,
  };
}

export function buildStitchedSubtitleCues(
  transcripts: Transcript[],
  timelineMap?: StitchedTimelineEntry[],
): SubtitleCue[] {
  const combined: SubtitleCue[] = [];
  const entries = timelineMap ?? [];
  for (const t of transcripts) {
    const body = t.text.trim();
    if (!body) continue;

    // Shift only if the overlapping segment was nudged forward due to clock overlap
    const matched = entries.find(
      (entry) =>
        t.startTimestamp >= entry.sourceStartMs &&
        t.startTimestamp < entry.sourceEndMs,
    );
    const offsetMs = matched ? matched.stitchedStartMs - matched.sourceStartMs : 0;

    const startMs = Math.max(0, Math.round(t.startTimestamp + offsetMs));
    const endMs = Math.max(
      startMs + 1,
      Math.round(t.endTimestamp + offsetMs),
    );
    const translation = t.translation?.trim();
    const text = `Speaker ${t.speakerId}: ${body}${translation ? `\n(${translation})` : ""}`;
    combined.push({ startMs, endMs, text });
  }
  return combined.sort((a, b) => a.startMs - b.startMs);
}

export function embedSubtitlesInWebm(
  webmBytes: Uint8Array<ArrayBuffer>,
  cues: SubtitleCue[],
): Uint8Array<ArrayBuffer> {
  if (cues.length === 0 || webmBytes.byteLength < 8) return webmBytes;

  const ebmlHeader = readElementHeader(webmBytes, 0, webmBytes.byteLength);
  if (!ebmlHeader || ebmlHeader.id !== ID_EBML || ebmlHeader.size === null) {
    return webmBytes;
  }
  const ebmlEnd = ebmlHeader.dataStart + ebmlHeader.size;
  if (ebmlEnd > webmBytes.byteLength) return webmBytes;

  const segHeader = readElementHeader(
    webmBytes,
    ebmlEnd,
    webmBytes.byteLength,
  );
  if (!segHeader || segHeader.id !== ID_SEGMENT) return webmBytes;

  const segEnd =
    segHeader.size === null
      ? webmBytes.byteLength
      : Math.min(webmBytes.byteLength, segHeader.dataStart + segHeader.size);

  let timestampScaleNs = DEFAULT_TIMESTAMP_SCALE_NS;
  let tracksRawData: Uint8Array | null = null;
  const metadataElements: Uint8Array[] = [];
  const clusters: ParsedCluster[] = [];

  let pos = segHeader.dataStart;
  while (pos < segEnd) {
    const header = readElementHeader(webmBytes, pos, segEnd);
    if (!header) break;

    if (header.id === ID_CLUSTER) {
      const clusterEnd =
        header.size === null
          ? findUnknownElementEnd(
              webmBytes,
              header.dataStart,
              segEnd,
              (next) => TOP_LEVEL_SEGMENT_IDS.has(next.id),
            )
          : Math.min(segEnd, header.dataStart + header.size);
      const rawData = webmBytes.subarray(header.dataStart, clusterEnd);
      clusters.push({
        timestampTicks: readClusterTimestamp(rawData),
        rawData,
      });
      pos = clusterEnd;
      continue;
    }

    if (header.size === null) break;
    const elemEnd = Math.min(segEnd, header.dataStart + header.size);

    if (header.id === ID_SEEK_HEAD || header.id === ID_CUES) {
      // Offsets shift after adding subtitle track/blocks; drop stale seek indices
      pos = elemEnd;
      continue;
    }

    if (header.id === ID_INFO) {
      timestampScaleNs = parseTimestampScale(
        webmBytes.subarray(header.dataStart, elemEnd),
      );
      metadataElements.push(webmBytes.subarray(pos, elemEnd));
    } else if (header.id === ID_TRACKS) {
      tracksRawData = webmBytes.subarray(header.dataStart, elemEnd);
      metadataElements.push(new Uint8Array(0)); // placeholder replaced below
    } else {
      metadataElements.push(webmBytes.subarray(pos, elemEnd));
    }
    pos = elemEnd;
  }

  if (!tracksRawData) return webmBytes;

  const { maxTrackNumber, usedUids } = scanExistingTracks(tracksRawData);
  const subtitleTrackNumber = maxTrackNumber + 1;
  let subtitleTrackUid = 0x5452414e + subtitleTrackNumber;
  while (usedUids.has(subtitleTrackUid)) {
    subtitleTrackUid++;
  }

  const updatedTracks = makeElement(
    ID_TRACKS,
    concatBytes([
      tracksRawData,
      buildSubtitleTrackEntry(subtitleTrackNumber, subtitleTrackUid),
    ]),
  );

  // Replace the placeholder slot with updated Tracks element
  for (let i = 0; i < metadataElements.length; i++) {
    if (metadataElements[i].byteLength === 0) {
      metadataElements[i] = updatedTracks;
      break;
    }
  }

  const scaleFactor = 1_000_000 / timestampScaleNs;
  const tickCues: CueInTicks[] = [];
  for (const cue of cues) {
    const cleanText = sanitizeCueText(cue.text);
    if (!cleanText) continue;
    const startTicks = Math.max(0, Math.round(cue.startMs * scaleFactor));
    const endTicks = Math.max(startTicks + 1, Math.round(cue.endMs * scaleFactor));
    tickCues.push({
      startTicks,
      durationTicks: Math.max(1, endTicks - startTicks),
      text: cleanText,
    });
  }
  if (tickCues.length === 0) return webmBytes;

  const cuesByCluster = new Map<number, CueInTicks[]>();
  const standaloneClusters: Array<{ timestampTicks: number; bytes: Uint8Array }> =
    [];

  for (const cue of tickCues) {
    let targetIdx = -1;
    let bestTs = -1;
    for (let i = 0; i < clusters.length; i++) {
      const ts = clusters[i].timestampTicks;
      if (ts <= cue.startTicks && cue.startTicks - ts <= MAX_INT16 && ts >= bestTs) {
        bestTs = ts;
        targetIdx = i;
      }
    }
    if (targetIdx !== -1) {
      const list = cuesByCluster.get(targetIdx);
      if (list) list.push(cue);
      else cuesByCluster.set(targetIdx, [cue]);
    } else {
      standaloneClusters.push({
        timestampTicks: cue.startTicks,
        bytes: makeElement(
          ID_CLUSTER,
          concatBytes([
            makeUintElement(ID_CLUSTER_TIMESTAMP, cue.startTicks),
            buildSubtitleBlockGroup(
              subtitleTrackNumber,
              0,
              cue.durationTicks,
              cue.text,
            ),
          ]),
        ),
      });
    }
  }

  const outputClusters: Array<{ timestampTicks: number; bytes: Uint8Array }> = [];
  for (let i = 0; i < clusters.length; i++) {
    const attachedCues = cuesByCluster.get(i);
    outputClusters.push({
      timestampTicks: clusters[i].timestampTicks,
      bytes: attachedCues
        ? rebuildClusterWithSubtitles(
            clusters[i],
            subtitleTrackNumber,
            attachedCues,
          )
        : makeElement(ID_CLUSTER, clusters[i].rawData),
    });
  }
  for (const extra of standaloneClusters) {
    outputClusters.push(extra);
  }

  outputClusters.sort((a, b) => a.timestampTicks - b.timestampTicks);

  const segmentPayload = concatBytes([
    ...metadataElements,
    ...outputClusters.map((c) => c.bytes),
  ]);

  return concatBytes([
    webmBytes.subarray(0, ebmlEnd),
    makeElement(ID_SEGMENT, segmentPayload),
  ]);
}
