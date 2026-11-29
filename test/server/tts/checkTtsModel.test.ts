import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger } from "../../../src/server/logging/logger.js";
import { checkTtsModel, ttsModelProblems } from "../../../src/server/tts/checkTtsModel.js";

const catalog = {
  data: [
    {
      id: "hexgrad/kokoro-82m",
      output_modalities: [
        {
          type: "speech",
          supported_parameters: {
            voice: { type: "enum", values: ["am_onyx", "am_adam"] },
            response_format: { type: "enum", values: ["mp3", "pcm"] },
          },
        },
      ],
    },
    {
      id: "google/gemini-2.5-flash-tts",
      output_modalities: [{ type: "speech", supported_parameters: { response_format: { values: ["pcm", "wav"] } } }],
    },
    { id: "fish-audio/s2-pro", output_modalities: [{ type: "speech", supported_parameters: { voice: { type: "unknown" } } }] },
  ],
};

function capture() {
  const lines: { level: number; msg: string }[] = [];
  const stream = new Writable({
    write: (chunk: Buffer, _enc, cb) => {
      for (const line of chunk.toString().split("\n").filter(Boolean)) lines.push(JSON.parse(line) as { level: number; msg: string });
      cb();
    },
  });
  return { logger: createLogger(["sk-secret"], stream), lines };
}

const tts = (model: string, voice: string) => ({ model, voice, instructions: undefined });

describe("ttsModelProblems", () => {
  it("accepts a listed model with a listed voice and mp3", () => {
    expect(ttsModelProblems(catalog, "hexgrad/kokoro-82m", "am_onyx")).toEqual([]);
  });

  it("reports a retired model", () => {
    expect(ttsModelProblems(catalog, "openai/gpt-4o-mini-tts-2025-12-15", "onyx")).toEqual([
      expect.stringContaining('"openai/gpt-4o-mini-tts-2025-12-15" is not in OpenRouter\'s speech model list'),
    ]);
  });

  it("reports an unlisted voice with examples, and a model without mp3", () => {
    expect(ttsModelProblems(catalog, "hexgrad/kokoro-82m", "onyx")).toEqual([
      expect.stringContaining("one of: am_onyx, am_adam"),
    ]);
    expect(ttsModelProblems(catalog, "google/gemini-2.5-flash-tts", "Kore")).toEqual([
      expect.stringContaining("cannot return mp3"),
    ]);
  });

  it("does not guess when voices are unpublished or the body is not a catalog", () => {
    expect(ttsModelProblems(catalog, "fish-audio/s2-pro", "anything")).toEqual([]);
    expect(ttsModelProblems({ nope: true }, "x", "y")).toEqual([]);
  });
});

describe("checkTtsModel", () => {
  it("logs each problem as a warning", async () => {
    const { logger, lines } = capture();
    const problems = await checkTtsModel({
      baseUrl: "https://openrouter.test/api/v1/",
      tts: tts("openai/gpt-4o-mini-tts-2025-12-15", "onyx"),
      logger,
      fetch: async (url) => {
        expect(url).toBe("https://openrouter.test/api/v1/audio/speech/models");
        return Response.json(catalog);
      },
    });
    expect(problems).toHaveLength(1);
    expect(lines.some((l) => l.level === 40 && l.msg.includes("not in OpenRouter's speech model list"))).toBe(true);
  });

  it("never throws when the catalog cannot be read", async () => {
    const { logger, lines } = capture();
    const failing = await checkTtsModel({
      baseUrl: "https://openrouter.test/api/v1",
      tts: tts("hexgrad/kokoro-82m", "am_onyx"),
      logger,
      fetch: async () => Promise.reject(new Error("offline")),
    });
    const notOk = await checkTtsModel({
      baseUrl: "https://openrouter.test/api/v1",
      tts: tts("hexgrad/kokoro-82m", "am_onyx"),
      logger,
      fetch: async () => new Response("nope", { status: 503 }),
    });
    expect([failing, notOk]).toEqual([[], []]);
    expect(lines.every((l) => l.level < 40)).toBe(true);
  });
});
