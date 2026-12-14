// Parses the JSON a model answered with. Local models regularly break it inside long texts
// (an unescaped " in a description, a raw line break, a trailing comma), so a failed parse
// is repaired before it counts as an error.
import { jsonrepair } from "jsonrepair";

/** The answer holds no JSON that can be read, even after repair. */
export class ModelJsonError extends Error {
  constructor(cause: string) {
    super(`Die KI-Antwort war kein lesbares JSON (${cause.slice(0, 120)})`);
    this.name = "ModelJsonError";
  }
}

export function parseModelJson(raw: string): unknown {
  let s = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const m = s.match(/\{[\s\S]*\}/);
  if (!m) throw new ModelJsonError("No JSON found in response");
  try {
    return JSON.parse(m[0]);
  } catch (first) {
    // A cut-off answer has no closing brace: m[0] would end at the last inner "}" and drop
    // everything after it. Repair from the first "{" to the end first, then the match.
    for (const candidate of [s.slice(s.indexOf("{")), m[0]]) {
      try { return JSON.parse(jsonrepair(candidate)); } catch { /* next */ }
    }
    throw new ModelJsonError((first as Error).message);
  }
}
