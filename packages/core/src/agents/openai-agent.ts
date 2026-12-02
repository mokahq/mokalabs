import type { ModelMessage } from "ai";
import type { ChatChunk, Usage } from "../agent.js";
import type { AgentConfig } from "../config.js";
import { agentUrl, contentText, headersFor, httpError, readSse, type RunRemoteAgentOptions } from "./common.js";

/**
 * An agent behind an OpenAI-style `/chat/completions` endpoint (Hermes'
 * compatible mode, and agent servers that look like a model). Moka sends the
 * conversation and shows the streamed reply. Tool progress frames
 * (`event: hermes.tool.progress` and similar `*.tool.progress` events) become
 * tool cards.
 */

function toOpenAi(messages: ModelMessage[]): Array<{ role: string; content: string }> {
  return messages
    .filter((m) => m.role === "user" || m.role === "assistant" || m.role === "system")
    .map((m) => ({ role: m.role, content: typeof m.content === "string" ? m.content : contentText(m.content) }))
    .filter((m) => m.content);
}

export async function* runOpenAiAgent(options: RunRemoteAgentOptions): AsyncGenerator<ChatChunk> {
  const { agent, bus, runId, signal } = options;
  const env = options.env ?? process.env;
  const fetcher = options.fetcher ?? fetch;
  const url = agentUrl(agent, env, "/chat/completions");
  const body = { model: agent.model ?? "default", messages: toOpenAi(options.messages), stream: true, stream_options: { include_usage: true } };
  bus.emit({ kind: "agent.request", runId, title: `→ ${agent.name} · chat completions`, data: { url, body } });
  const res = await fetcher(url, { method: "POST", headers: headersFor(agent, env, { accept: "text/event-stream" }, options.traceparent), body: JSON.stringify(body), signal });
  if (!res.ok || !res.body) throw await httpError(res, agent.name);
  let answer = "";
  const usage: Usage = {};
  const running = new Set<string>();
  for await (const sse of readSse(res.body, signal)) {
    if (sse.data === "[DONE]") break;
    let e: any;
    try {
      e = JSON.parse(sse.data);
    } catch {
      continue;
    }
    if (sse.event && /tool\.progress$/.test(sse.event)) {
      bus.emit({ kind: "agent.event", runId, title: `${sse.event} · ${e.tool ?? ""} · ${e.status ?? ""}`, data: e });
      const id = String(e.toolCallId ?? e.tool_call_id ?? e.tool);
      if (e.status === "running" || !running.has(id)) {
        if (!running.has(id)) {
          running.add(id);
          yield { type: "tool-call", id, name: e.tool ?? "tool", tool: e.tool ?? "tool", source: agent.name, input: e.label ? { label: e.label } : {} };
        }
      }
      if (e.status === "completed" || e.status === "failed" || e.status === "error") yield { type: "tool-result", id, output: e.preview ?? e.status, isError: e.status !== "completed" };
      continue;
    }
    if (sse.event && sse.event !== "message") {
      bus.emit({ kind: "agent.event", runId, title: `${agent.name} ${sse.event}`, data: e });
      continue;
    }
    const delta = e.choices?.[0]?.delta ?? {};
    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (typeof reasoning === "string" && reasoning) yield { type: "reasoning", text: reasoning };
    if (typeof delta.content === "string" && delta.content) {
      answer += delta.content;
      yield { type: "text", text: delta.content };
    }
    if (e.usage) {
      usage.inputTokens = e.usage.prompt_tokens;
      usage.outputTokens = e.usage.completion_tokens;
      usage.totalTokens = e.usage.total_tokens;
    }
  }
  yield { type: "finish", usage, durationMs: 0, messages: [{ role: "assistant", content: [{ type: "text", text: answer }] }] };
}

export async function testOpenAiAgent(agent: AgentConfig, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; latencyMs: number; text?: string; error?: string }> {
  const started = Date.now();
  try {
    const res = await fetch(agentUrl(agent, env, "/models"), { headers: headersFor(agent, env, { accept: "application/json" }), signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw await httpError(res, agent.name);
    const data = (await res.json()) as { data?: Array<{ id: string }> };
    return { ok: true, latencyMs: Date.now() - started, text: `Models: ${(data.data ?? []).map((m) => m.id).join(", ") || "none listed"}` };
  } catch (error) {
    return { ok: false, latencyMs: Date.now() - started, error: error instanceof Error ? error.message : String(error) };
  }
}
