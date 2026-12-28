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
const ID_TIMESTAMP_SCALE = 0x2ad7b1;
const ID_TRACKS = 0x1654ae6b;
const ID_TRACK_ENTRY = 0xae;
const ID_TRACK_NUMBER = 0xd7;
const ID_TRACK_UID = 0x73c5;
const ID_TRACK_TYPE = 0x83;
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
