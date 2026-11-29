/**
 * Startup check of the configured TTS model against OpenRouter's speech model catalog
 * (`GET {baseUrl}/audio/speech/models`). Providers retire models; without this check a retired
 * model only shows up as every clip failing with a 502.
 *
 * The check only logs. It never blocks startup, and a failed catalog read is not an error.
 */

import type { Config } from "../config/schema.js";
import type { Logger } from "../logging/logger.js";
import type { FetchLike } from "./openrouterTts.js";

export const TTS_CHECK_TIMEOUT_MS = 10_000;

/** The parts of a catalog entry this check reads. Unknown shapes are treated as "nothing listed". */
interface CatalogModel {
  id?: unknown;
  output_modalities?: unknown;
}

interface SpeechParameters {
  voice?: { type?: unknown; values?: unknown };
  response_format?: { values?: unknown };
}

/** Problems with `model`/`voice` against a parsed catalog body. Empty means the setting looks usable. */
export function ttsModelProblems(catalog: unknown, model: string, voice: string): string[] {
  const data = (catalog as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];

  const entry = (data as CatalogModel[]).find((m) => m.id === model);
  if (entry === undefined) {
    return [`TTS model "${model}" is not in OpenRouter's speech model list. Set HAUNTED_TTS_MODEL to a listed model.`];
  }

  const params = speechParameters(entry);
  if (params === undefined) return [];
  const problems: string[] = [];

  const voices = stringList(params.voice?.values);
  if (params.voice?.type === "enum" && voices.length > 0 && !voices.includes(voice)) {
    const sample = voices.slice(0, 10).join(", ");
    problems.push(
      `TTS voice "${voice}" is not listed for ${model}. Set HAUNTED_TTS_VOICE to one of: ${sample}${voices.length > 10 ? ", ..." : ""}`,
    );
  }

  const formats = stringList(params.response_format?.values);
  if (formats.length > 0 && !formats.includes("mp3")) {
    problems.push(`TTS model "${model}" cannot return mp3 (it lists ${formats.join(", ")}). Choose a model that lists mp3.`);
  }
  return problems;
}

function speechParameters(entry: CatalogModel): SpeechParameters | undefined {
  if (!Array.isArray(entry.output_modalities)) return undefined;
  const speech = (entry.output_modalities as { type?: unknown; supported_parameters?: unknown }[]).find(
    (m) => m.type === "speech",
  );
  const params = speech?.supported_parameters;
  return typeof params === "object" && params !== null ? (params as SpeechParameters) : undefined;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

export interface CheckTtsModelDeps {
  baseUrl: string;
  tts: Config["tts"];
  logger: Logger;
  fetch?: FetchLike;
  timeoutMs?: number;
}

/** Reads the catalog and logs each problem as a warning. Never throws. */
export async function checkTtsModel(deps: CheckTtsModelDeps): Promise<string[]> {
  const { tts, logger } = deps;
  const fetchFn = deps.fetch ?? ((input, init) => fetch(input, init));
  const url = `${deps.baseUrl.replace(/\/+$/, "")}/audio/speech/models`;
  try {
    const res = await fetchFn(url, { method: "GET", signal: AbortSignal.timeout(deps.timeoutMs ?? TTS_CHECK_TIMEOUT_MS) });
    if (!res.ok) {
      logger.info({ status: res.status }, "could not read the TTS model list; skipping the TTS model check");
      return [];
    }
    const problems = ttsModelProblems(await res.json(), tts.model, tts.voice);
    for (const problem of problems) logger.warn({ ttsModel: tts.model, ttsVoice: tts.voice }, problem);
    if (problems.length === 0) logger.info({ ttsModel: tts.model, ttsVoice: tts.voice }, "TTS model check passed");
    return problems;
  } catch (err) {
    logger.info({ err }, "could not read the TTS model list; skipping the TTS model check");
    return [];
  }
}
