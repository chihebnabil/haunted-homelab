/**
 * Parsing of `GET /containers/{id}/logs?timestamps=1` output (Requirement 2.2).
 *
 * Containers without a TTY send multiplexed frames: an 8-byte header
 * `[stream, 0, 0, 0, size (uint32 big-endian)]` followed by `size` payload bytes.
 * Stream 1 is stdout and 2 is stderr. Containers with a TTY send raw stdout.
 */

import type { LogLine } from "../../../shared/types.js";

export type LogStream = "stdout" | "stderr";

const HEADER_BYTES = 8;

/** Splits a multiplexed buffer into frames. A truncated trailing frame keeps its available bytes. */
export function demuxDockerStream(buf: Buffer): { stream: LogStream; payload: string }[] {
  const frames: { stream: LogStream; payload: string }[] = [];
  let offset = 0;
  while (offset + HEADER_BYTES <= buf.length) {
    const kind = buf[offset];
    const size = buf.readUInt32BE(offset + 4);
    const start = offset + HEADER_BYTES;
    const end = Math.min(start + size, buf.length);
    // Stream 0 (stdin) never appears in logs; anything that is not stderr is treated as stdout.
    frames.push({ stream: kind === 2 ? "stderr" : "stdout", payload: buf.toString("utf8", start, end) });
    offset = end;
  }
  return frames;
}

/**
 * Turns timestamped log text into LogLines. Each line is split at its first space into an
 * RFC 3339 timestamp and the text. Lines without a valid timestamp keep the previous line's
 * timestamp (or the epoch) so no text is lost.
 */
export function parseTimestampedLines(payload: string, stream: LogStream): LogLine[] {
  const lines: LogLine[] = [];
  let lastTimestamp = new Date(0).toISOString();
  for (const raw of payload.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.length === 0) continue;
    const space = line.indexOf(" ");
    const head = space === -1 ? line : line.slice(0, space);
    const time = Date.parse(head);
    if (/^\d{4}-\d{2}-\d{2}T/.test(head) && !Number.isNaN(time)) {
      lastTimestamp = new Date(time).toISOString();
      lines.push({ timestamp: lastTimestamp, text: space === -1 ? "" : line.slice(space + 1), stream });
    } else {
      lines.push({ timestamp: lastTimestamp, text: line, stream });
    }
  }
  return lines;
}

/** Parses a full logs response and keeps the last `maxLines` lines, oldest first. */
export function parseDockerLogs(buf: Buffer, tty: boolean, maxLines: number): LogLine[] {
  if (maxLines <= 0) return [];
  const lines = tty
    ? parseTimestampedLines(buf.toString("utf8"), "stdout")
    : demuxDockerStream(buf).flatMap((f) => parseTimestampedLines(f.payload, f.stream));
  // Docker already sends both streams interleaved in time order, so the order is kept as is.
  return lines.slice(-maxLines);
}
