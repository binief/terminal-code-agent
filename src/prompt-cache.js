import { createHmac, randomBytes } from "node:crypto";

// Per-process salt prevents an exposed cache key from being a stable fingerprint
// of potentially sensitive prompts or credentials. No responses are cached.
const secret = randomBytes(32);

/** Add only controls documented for the official OpenAI endpoint and gpt-5.6.
 * Unknown providers/models are left unchanged; they may cache on their own.
 */
export function preparePromptCache({ llm, url, headers, body }) {
  if (llm.promptCache?.enabled !== true || (llm.provider && llm.provider !== "openai")) return null;
  let target;
  try { target = new URL(url); } catch { return null; }
  if (target.protocol !== "https:" || target.hostname !== "api.openai.com" || target.port || target.username || target.password || target.pathname !== "/v1/chat/completions") return null;
  if (typeof body.model !== "string" || !/^gpt-5\.6(?:-\d{4}-\d{2}-\d{2})?$/.test(body.model)) return null;
  if (["prompt_cache_key", "prompt_cache_options", "prompt_cache_retention"].some((key) => key in body)) return null;
  if (!["provider", "30m"].includes(llm.promptCache.ttl ?? "provider")) return null;

  const normalizedHeaders = Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]).sort(([a], [b]) => a.localeCompare(b));
  const key = createHmac("sha256", secret).update(JSON.stringify({ url, headers: normalizedHeaders, body })).digest("hex");
  const nextBody = { ...body, prompt_cache_key: `tca-${key}` };
  if (llm.promptCache.ttl === "30m") nextBody.prompt_cache_options = { ttl: "30m" };
  const nextHeaders = { ...headers };
  // This protects HTTP response caches; it does not control provider token TTL.
  if (!Object.keys(nextHeaders).some((name) => name.toLowerCase() === "cache-control")) nextHeaders["cache-control"] = "no-store";
  return { body: nextBody, headers: nextHeaders };
}

/** Only a structured, specific unsupported-cache-parameter error is safe to
 * retry without the optional fields. Never retry auth, rate-limit or other errors.
 */
export function isUnsupportedPromptCacheResponse(status, text) {
  if (status !== 400) return false;
  try {
    const error = JSON.parse(text)?.error;
    return ["unsupported_parameter", "unknown_parameter"].includes(error?.code) &&
      /^(prompt_cache_key|prompt_cache_options)(?:\.|$)/.test(error?.param ?? "");
  } catch { return false; }
}
