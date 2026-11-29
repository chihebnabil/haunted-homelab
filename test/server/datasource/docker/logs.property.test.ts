import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { demuxDockerStream, parseDockerLogs, parseTimestampedLines } from "../../../../src/server/datasource/docker/logs.js";
import { pbt } from "../../../pbt.js";

type Line = { stream: "stdout" | "stderr"; timestamp: string; text: string };

/** Frames each line the way the Docker daemon does for a container without a TTY. */
function frame(lines: readonly Line[]): Buffer {
  return Buffer.concat(
    lines.map((l) => {
      const payload = Buffer.from(`${l.timestamp} ${l.text}\n`, "utf8");
      const header = Buffer.alloc(8);
      header[0] = l.stream === "stdout" ? 1 : 2;
      header.writeUInt32BE(payload.length, 4);
      return Buffer.concat([header, payload]);
    }),
  );
}

const lineArb: fc.Arbitrary<Line> = fc.record({
  stream: fc.constantFrom("stdout" as const, "stderr" as const),
  timestamp: fc
    .date({ min: new Date("2000-01-01T00:00:00Z"), max: new Date("2099-12-31T23:59:59Z"), noInvalidDate: true })
    .map((d) => d.toISOString()),
  text: fc.string({ unit: "grapheme", maxLength: 80 }).filter((s) => !/[\n\r]/.test(s)),
});

describe("Docker log parsing", () => {
  // Feature: haunted-homelab, Property 4: Docker log stream round trip
  it("round-trips framed lines and keeps exactly the last min(n, total) lines", () => {
    fc.assert(
      fc.property(fc.array(lineArb, { maxLength: 40 }), fc.integer({ min: 0, max: 60 }), (lines, n) => {
        const buf = frame(lines);
        const parsed = demuxDockerStream(buf).flatMap((f) => parseTimestampedLines(f.payload, f.stream));
        expect(parsed).toEqual(lines);
        const tail = parseDockerLogs(buf, false, n);
        expect(tail).toEqual(n === 0 ? [] : lines.slice(-n));
        expect(tail).toHaveLength(Math.min(n, lines.length));
      }),
      pbt(),
    );
  });

  it("reads raw TTY output as stdout", () => {
    const raw = Buffer.from("2025-10-31T23:00:00.123456789Z hello\r\n2025-10-31T23:00:01Z world\n", "utf8");
    expect(parseDockerLogs(raw, true, 10)).toEqual([
      { timestamp: "2025-10-31T23:00:00.123Z", text: "hello", stream: "stdout" },
      { timestamp: "2025-10-31T23:00:01.000Z", text: "world", stream: "stdout" },
    ]);
  });

  it("keeps lines without a timestamp under the previous timestamp", () => {
    expect(parseTimestampedLines("2025-10-31T23:00:00Z first\ncontinued", "stderr")).toEqual([
      { timestamp: "2025-10-31T23:00:00.000Z", text: "first", stream: "stderr" },
      { timestamp: "2025-10-31T23:00:00.000Z", text: "continued", stream: "stderr" },
    ]);
  });
});
