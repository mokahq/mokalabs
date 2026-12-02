import { afterEach, describe, expect, it } from "vitest";
import { clearContextWindowCache, contextFit, knownContextWindow, resolveContextWindow, type LlmProfile } from "../src/index.js";

const profile = (p: Partial<LlmProfile>): LlmProfile => ({ id: "m", name: "M", provider: "openai-compatible", model: "x", ...p }) as LlmProfile;

/** A fetch that answers by URL, and records what was asked. */
function fakeFetch(routes: Record<string, unknown>) {
  const asked: string[] = [];
  const fetcher = (async (input: any) => {
    const url = String(input);
    asked.push(url);
    const hit = Object.entries(routes).find(([path]) => url.endsWith(path));
    return hit ? new Response(JSON.stringify(hit[1]), { headers: { "content-type": "application/json" } }) : new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetcher, asked };
}

afterEach(() => clearContextWindowCache());

describe("context window", () => {
  it("uses the model's own setting first, without asking anyone", async () => {
    const { fetcher, asked } = fakeFetch({});
    expect(await resolveContextWindow(profile({ provider: "ollama", model: "llama3.2", contextWindow: 16384 }), {}, fetcher)).toEqual({ tokens: 16384, source: "setting" });
    expect(asked).toEqual([]);
  });

  it("knows the published windows of hosted models, only on their own APIs", () => {
    expect(knownContextWindow({ provider: "anthropic", model: "claude-sonnet-4-5" })).toBe(200_000);
    expect(knownContextWindow({ provider: "openai", model: "gpt-5-mini" })).toBe(400_000);
    expect(knownContextWindow({ provider: "openai", model: "gpt-4.1-nano" })).toBe(1_047_576);
    expect(knownContextWindow({ provider: "google", model: "gemini-2.5-flash" })).toBe(1_048_576);
    expect(knownContextWindow({ provider: "openai-compatible", model: "claude-sonnet-4-5" })).toBeUndefined();
    expect(knownContextWindow({ provider: "openai", model: "my-finetune" })).toBeUndefined();
  });

  it("asks LM Studio what context it loaded the model with", async () => {
    const { fetcher, asked } = fakeFetch({ "/api/v0/models/qwen3-8b": { loaded_context_length: 4096, max_context_length: 40960 } });
    const lm = profile({ name: "LM Studio", model: "qwen3-8b", baseURL: "http://127.0.0.1:1234/v1" });
    expect(await resolveContextWindow(lm, {}, fetcher)).toEqual({ tokens: 4096, source: "lm-studio" });
    // Cached for a minute.
    await resolveContextWindow(lm, {}, fetcher);
    expect(asked).toHaveLength(1);
  });

  it("asks Ollama for the loaded model's context, matching names with or without a tag", async () => {
    const { fetcher, asked } = fakeFetch({ "/api/ps": { models: [{ name: "llama3.2:latest", model: "llama3.2:latest", context_length: 8192 }] } });
    expect(await resolveContextWindow(profile({ provider: "ollama", model: "llama3.2", baseURL: "http://gpu-box:11434/v1" }), {}, fetcher)).toEqual({ tokens: 8192, source: "ollama" });
    expect(asked).toEqual(["http://gpu-box:11434/api/ps"]);
    // Not loaded: unknown (Ollama picks the context when it loads the model).
    expect(await resolveContextWindow(profile({ provider: "ollama", model: "qwen3:8b" }), {}, fetcher)).toBeUndefined();
  });

  it("reads OpenRouter's model list", async () => {
    const { fetcher } = fakeFetch({ "/models": { data: [{ id: "meta-llama/llama-3.3-70b-instruct", context_length: 131072, top_provider: { context_length: 131072 } }] } });
    const or = profile({ model: "meta-llama/llama-3.3-70b-instruct", baseURL: "https://openrouter.ai/api/v1", apiKey: "env:OR_KEY" });
    expect(await resolveContextWindow(or, { OR_KEY: "k" }, fetcher)).toEqual({ tokens: 131072, source: "openrouter" });
  });

  it("is unknown for other gateways, and when the server can't be reached", async () => {
    const { fetcher, asked } = fakeFetch({});
    expect(await resolveContextWindow(profile({ baseURL: "https://api.groq.com/openai/v1", model: "llama-3.3-70b" }), {}, fetcher)).toBeUndefined();
    expect(asked).toEqual([]);
    const failing = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    expect(await resolveContextWindow(profile({ provider: "ollama", model: "llama3.2" }), {}, failing)).toBeUndefined();
  });

  it("says when a prompt is clearly over, or leaves too little room for the reply", () => {
    expect(contextFit(3000, 8192)).toBe("ok");
    expect(contextFit(7800, 8192)).toBe("tight");
    expect(contextFit(6000, 8192, 4000)).toBe("tight");
    // Estimates run a few percent either way: just over is tight, not over.
    expect(contextFit(8500, 8192)).toBe("tight");
    expect(contextFit(9500, 8192)).toBe("over");
  });
});
