import { resolveSecret, type LlmProfile } from "./config.js";
import { isLmStudio } from "./context-overflow.js";

/**
 * How many tokens a model can read and write in one request, and where Moka
 * got the number: the profile's own setting, the local server that runs the
 * model (LM Studio, Ollama), the gateway's model list (OpenRouter), or what
 * the provider publishes for well-known hosted models.
 */
export interface ContextWindow {
  tokens: number;
  source: "setting" | "lm-studio" | "ollama" | "openrouter" | "known";
}

export const CONTEXT_WINDOW_SOURCE: Record<ContextWindow["source"], string> = {
  setting: "set on the model",
  "lm-studio": "loaded in LM Studio",
  ollama: "loaded in Ollama",
  openrouter: "from OpenRouter",
  known: "published by the provider",
};

/**
 * Published context windows of hosted models, most specific first. Only for
 * the providers' own APIs: a model behind a gateway or a local server can run
 * with less.
 */
const KNOWN: Array<[RegExp, number]> = [
  [/gpt-4\.1/, 1_047_576],
  [/gpt-5/, 400_000],
  [/gpt-4o|gpt-4-turbo|o1-mini/, 128_000],
  [/^o[134](-|$)/, 200_000],
  [/claude/, 200_000],
  [/gemini-1\.5-pro/, 2_097_152],
  [/gemini-(1\.5|2|3)|gemini-(flash|pro)(-lite)?-latest/, 1_048_576],
];

export function knownContextWindow(llm: Pick<LlmProfile, "provider" | "model">): number | undefined {
  if (!["openai", "azure", "anthropic", "google"].includes(llm.provider)) return undefined;
  const id = llm.model.toLowerCase();
  return KNOWN.find(([re]) => re.test(id))?.[1];
}

type Fetcher = typeof fetch;
const TTL_MS = 60_000;
const cache = new Map<string, { at: number; value: ContextWindow | undefined }>();

/** Forget detected windows (a model was reloaded, or between tests). */
export function clearContextWindowCache(): void {
  cache.clear();
}

/**
 * The model's context window: the profile's `contextWindow` when set, else
 * what its server or gateway reports (cached for a minute), else the published
 * size of a well-known hosted model. Undefined when none of these is known.
 */
export async function resolveContextWindow(llm: LlmProfile, env: NodeJS.ProcessEnv = process.env, fetcher: Fetcher = fetch): Promise<ContextWindow | undefined> {
  if (llm.contextWindow) return { tokens: llm.contextWindow, source: "setting" };
  const baseURL = resolveSecret(llm.baseURL, env) || undefined;
  const key = `${llm.provider}|${baseURL ?? ""}|${llm.model}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const value = await detect(llm, baseURL, env, fetcher);
  cache.set(key, { at: Date.now(), value });
  return value;
}

async function detect(llm: LlmProfile, baseURL: string | undefined, env: NodeJS.ProcessEnv, fetcher: Fetcher): Promise<ContextWindow | undefined> {
  const known = knownContextWindow(llm);
  if (known) return { tokens: known, source: "known" };
  const getJson = async (url: string, init: RequestInit = {}) => {
    try {
      const res = await fetcher(url, { ...init, signal: AbortSignal.timeout(1500) });
      return res.ok ? ((await res.json()) as any) : undefined;
    } catch {
      return undefined;
    }
  };
  if (isLmStudio({ ...llm, baseURL })) {
    const body = await getJson(`${new URL(baseURL!).origin}/api/v0/models/${encodeURIComponent(llm.model)}`);
    const tokens = body?.loaded_context_length;
    return typeof tokens === "number" && tokens > 0 ? { tokens, source: "lm-studio" } : undefined;
  }
  if (llm.provider === "ollama") {
    // The context the model is loaded with now (`/api/ps`). Ollama's OpenAI-compatible endpoint can't change it.
    const root = (baseURL ?? "http://localhost:11434/v1").replace(/\/v1\/?$/, "").replace(/\/$/, "");
    const body = await getJson(`${root}/api/ps`);
    const want = withTag(llm.model);
    const loaded = (body?.models ?? []).find((m: any) => withTag(m.name ?? "") === want || withTag(m.model ?? "") === want);
    return typeof loaded?.context_length === "number" && loaded.context_length > 0 ? { tokens: loaded.context_length, source: "ollama" } : undefined;
  }
  if (baseURL && /(^|\.)openrouter\.ai$/.test(safeHost(baseURL))) {
    const apiKey = resolveSecret(llm.apiKey, env);
    const body = await getJson(`${baseURL.replace(/\/$/, "")}/models`, apiKey ? { headers: { Authorization: `Bearer ${apiKey}` } } : {});
    const model = (body?.data ?? []).find((m: any) => m.id === llm.model);
    const tokens = model?.top_provider?.context_length ?? model?.context_length;
    return typeof tokens === "number" && tokens > 0 ? { tokens, source: "openrouter" } : undefined;
  }
  return undefined;
}

const withTag = (name: string) => (name.includes(":") ? name : `${name}:latest`);

function safeHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

/**
 * Will the prompt fit? `input` is Moka's estimate of what it sends; the reply
 * needs room too (`maxOutputTokens`, when set). "over": the prompt alone is
 * clearly bigger than the window, so sending it would fail or be cut. "tight":
 * the prompt fits but leaves less room than the reply may need.
 */
export function contextFit(input: number, window: number, maxOutputTokens?: number): "ok" | "tight" | "over" {
  // Estimates run a few percent either way; only call it over when it's clearly over.
  if (input > window * 1.1) return "over";
  if (input + (maxOutputTokens ?? Math.min(1024, window / 8)) > window) return "tight";
  return "ok";
}
