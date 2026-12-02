import { randomUUID } from "node:crypto";
import type { ModelMessage } from "ai";
import type { ChatChunk, Usage } from "../agent.js";
import type { AgentConfig } from "../config.js";
import {
  agentUrl,
  askInterrupt,
  contentText,
  describeValue,
  headersFor,
  httpError,
  lastUser,
  previousMeta,
  readSse,
  StepTracker,
  withMeta,
  type AgentMeta,
  type RunRemoteAgentOptions,
} from "./common.js";

/**
 * LangGraph Agent Server (`langgraph dev`, LangGraph Platform), with no
 * adapter: one Moka chat is one thread; each turn streams a run on it.
 *
 * - Steps come from the `tasks` stream mode (each node's start and end,
 *   subgraphs nested by namespace), text from `messages-tuple`, tool calls and
 *   results from `updates`.
 * - When the run stops at an `interrupt()`, Moka asks you (a form, from the
 *   interrupt's `response_schema` if it has one) and resumes with
 *   `command.resume`.
 * - After each run, the thread's state and checkpoint are read for the
 *   inspector and for forking.
 */

export interface LangGraphAssistant {
  assistant_id: string;
  graph_id: string;
  name?: string;
  description?: string | null;
}

export interface LangGraphGraph {
  nodes: Array<{ id: string | number; type?: string; data?: unknown; metadata?: unknown }>;
  edges: Array<{ source: string | number; target: string | number; conditional?: boolean; data?: unknown }>;
}

interface Interrupt {
  id: string;
  value: unknown;
  schema?: Record<string, unknown>;
}

export interface ThreadState {
  values: unknown;
  next: string[];
  checkpoint?: { checkpoint_id?: string; checkpoint_ns?: string };
  parent_checkpoint?: { checkpoint_id?: string } | null;
  metadata?: { step?: number } & Record<string, unknown>;
  tasks?: Array<{ id: string; name: string; interrupts?: Array<{ value: unknown; id?: string; response_schema?: Record<string, unknown> }> }>;
}

type Fetch = typeof fetch;

async function call<T>(agent: AgentConfig, env: NodeJS.ProcessEnv, path: string, init: RequestInit & { fetcher?: Fetch; traceparent?: string } = {}): Promise<T> {
  const { fetcher = fetch, traceparent, ...rest } = init;
  const res = await fetcher(agentUrl(agent, env, path), { ...rest, headers: headersFor(agent, env, { accept: "application/json" }, traceparent) });
  if (!res.ok) throw await httpError(res, `LangGraph ${init.method ?? "GET"} ${path}`);
  return (await res.json()) as T;
}

export function listLangGraphAssistants(agent: AgentConfig, env: NodeJS.ProcessEnv = process.env, fetcher?: Fetch): Promise<LangGraphAssistant[]> {
  return call<LangGraphAssistant[]>(agent, env, "/assistants/search", { method: "POST", body: JSON.stringify({ limit: 100, offset: 0 }), ...(fetcher ? { fetcher } : {}) });
}

/** The graph's nodes and edges (`xray`: subgraphs too). */
export function getLangGraphGraph(agent: AgentConfig, assistantId: string, env: NodeJS.ProcessEnv = process.env, fetcher?: Fetch): Promise<LangGraphGraph> {
  return call<LangGraphGraph>(agent, env, `/assistants/${encodeURIComponent(assistantId)}/graph?xray=true`, fetcher ? { fetcher } : {});
}

export function getLangGraphState(agent: AgentConfig, threadId: string, env: NodeJS.ProcessEnv = process.env, fetcher?: Fetch): Promise<ThreadState> {
  return call<ThreadState>(agent, env, `/threads/${encodeURIComponent(threadId)}/state`, fetcher ? { fetcher } : {});
}

/** The thread's checkpoints, newest first. */
export function getLangGraphHistory(agent: AgentConfig, threadId: string, env: NodeJS.ProcessEnv = process.env, fetcher?: Fetch): Promise<ThreadState[]> {
  return call<ThreadState[]>(agent, env, `/threads/${encodeURIComponent(threadId)}/history`, { method: "POST", body: JSON.stringify({ limit: 50 }), ...(fetcher ? { fetcher } : {}) });
}

/** Change the thread's state at a checkpoint, as if `asNode` had written it. Returns the new checkpoint. */
export function updateLangGraphState(agent: AgentConfig, threadId: string, body: { values: unknown; as_node?: string; checkpoint_id?: string }, env: NodeJS.ProcessEnv = process.env, fetcher?: Fetch): Promise<{ checkpoint: { checkpoint_id: string } }> {
  return call(agent, env, `/threads/${encodeURIComponent(threadId)}/state`, { method: "POST", body: JSON.stringify(body), ...(fetcher ? { fetcher } : {}) });
}

export async function resolveAssistant(agent: AgentConfig, env: NodeJS.ProcessEnv, fetcher?: Fetch): Promise<string> {
  if (agent.assistantId) return agent.assistantId;
  const assistants = await listLangGraphAssistants(agent, env, fetcher);
  if (!assistants.length) throw new Error("The LangGraph server has no graphs. Check langgraph.json.");
  return assistants[0]!.assistant_id;
}

/** `node:task_id` namespace segments → the task id of the innermost parent. */
function parentTask(namespace: string[]): string | undefined {
  const last = namespace.at(-1);
  return last?.includes(":") ? last.slice(last.indexOf(":") + 1) : undefined;
}

/** Message content (string or blocks) → its text and reasoning. */
function splitContent(content: unknown): { text: string; reasoning: string } {
  if (typeof content === "string") return { text: content, reasoning: "" };
  let text = "";
  let reasoning = "";
  for (const block of Array.isArray(content) ? content : []) {
    if (typeof block === "string") text += block;
    else if (block?.type === "text") text += block.text ?? "";
    else if (block?.type === "thinking") reasoning += block.thinking ?? "";
    else if (block?.type === "reasoning") reasoning += block.reasoning ?? block.text ?? (Array.isArray(block.summary) ? block.summary.map((s: any) => s.text ?? "").join("") : "");
  }
  return { text, reasoning };
}

function messagesOf(update: unknown, key: string): any[] {
  const value = update && typeof update === "object" ? (update as any)[key] : undefined;
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") return [value];
  return [];
}

/** LangChain's HumanInTheLoopMiddleware interrupt: tool calls to approve, edit or reject. */
function isActionReview(value: unknown): value is { action_requests: Array<{ name: string; args?: unknown; description?: string }>; review_configs?: Array<{ action_name: string; allowed_decisions?: string[] }> } {
  return Boolean(value && typeof value === "object" && Array.isArray((value as any).action_requests));
}

/** Ask the user about one interrupt; the value to resume with, or undefined if they declined. */
async function answerInterrupt(options: RunRemoteAgentOptions, it: Interrupt): Promise<{ status: "answered"; answer: unknown } | { status: "cancelled" }> {
  if (isActionReview(it.value) && options.ask) {
    // Each tool call the graph wants to make goes through Moka's approval bar.
    const decisions: unknown[] = [];
    for (const [index, action] of it.value.action_requests.entries()) {
      const reply = await options.ask(
        { kind: "tool-approval", runId: options.runId, toolCallId: `${it.id}:${index}`, serverId: `agent:${options.agent.id}`, serverName: options.agent.name, tool: action.name, input: action.args ?? {} },
        options.signal,
      );
      decisions.push(reply.approved ? { type: "approve" } : { type: "reject", message: "The user rejected this action." });
    }
    return { status: "answered", answer: { decisions } };
  }
  return askInterrupt(options, { id: it.id, value: it.value, ...(it.schema ? { schema: it.schema } : {}), title: `${options.agent.name} is waiting for you` });
}

const STREAM_MODES = ["messages-tuple", "updates", "tasks", "custom"];
const FALLBACK_MODES = ["messages-tuple", "updates", "custom"];

export async function* runLangGraph(options: RunRemoteAgentOptions): AsyncGenerator<ChatChunk> {
  const { agent, bus, runId, signal } = options;
  const env = options.env ?? process.env;
  const fetcher = options.fetcher ?? fetch;
  const meta = previousMeta(options.messages);
  const key = agent.inputKey ?? "messages";
  const assistantId = meta.assistantId && !agent.assistantId ? meta.assistantId : await resolveAssistant(agent, env, fetcher);
  let threadId = meta.threadId;
  if (!threadId) {
    const thread = await call<{ thread_id: string }>(agent, env, "/threads", { method: "POST", body: JSON.stringify({ metadata: { source: "moka" } }), fetcher });
    threadId = thread.thread_id;
    bus.emit({ kind: "agent.event", runId, title: `LangGraph thread ${threadId.slice(0, 8)} created`, data: thread });
  }

  const user = lastUser(options.messages);
  const steps = new StepTracker(bus, runId, agent.name);
  const usage: Usage = {};
  const seenTools = new Set<string>();
  const seenResults = new Set<string>();
  let answer = "";
  let command: Record<string, unknown> | undefined;
  // After a breakpoint, the run continues with no input and no command.
  let continueRun = false;
  let modes = STREAM_MODES;
  let state: ThreadState | undefined;
  const maxRounds = options.workspace.maxSteps ?? 12;

  for (let round = 0; round < maxRounds; round++) {
    const body: Record<string, unknown> = {
      assistant_id: assistantId,
      // A fork continues from its checkpoint with no new input.
      input: command || continueRun || (round === 0 && options.checkpointId) ? null : { [key]: [{ role: "user", content: contentText(user?.content) }] },
      ...(command ? { command } : {}),
      stream_mode: modes,
      stream_subgraphs: true,
      on_disconnect: "cancel",
      ...(agent.config ? { config: agent.config } : {}),
      ...(agent.interruptBefore?.length ? { interrupt_before: agent.interruptBefore } : {}),
      ...(agent.interruptAfter?.length ? { interrupt_after: agent.interruptAfter } : {}),
      ...(round === 0 && options.checkpointId ? { checkpoint_id: options.checkpointId } : {}),
    };
    command = undefined;
    continueRun = false;
    const url = agentUrl(agent, env, `/threads/${encodeURIComponent(threadId)}/runs/stream`);
    bus.emit({ kind: "agent.request", runId, title: `→ ${agent.name} · LangGraph run${round ? ` (resumed)` : ""}`, data: { url, body } });
    const res = await fetcher(url, { method: "POST", headers: headersFor(agent, env, { accept: "text/event-stream" }, options.traceparent), body: JSON.stringify(body), signal });
    if (res.status === 422 && modes === STREAM_MODES) {
      // Older servers don't know the `tasks` stream mode.
      modes = FALLBACK_MODES;
      round--;
      continue;
    }
    if (!res.ok || !res.body) throw await httpError(res, "LangGraph");

    for await (const event of readSse(res.body, signal)) {
      const [mode = "", ...namespace] = (event.event ?? "").split("|");
      let data: any;
      try {
        data = JSON.parse(event.data);
      } catch {
        continue;
      }
      if (mode === "error") throw new Error(data?.message ?? data?.error ?? "The graph failed");
      if (mode === "metadata") {
        bus.emit({ kind: "agent.event", runId, title: `LangGraph run ${String(data?.run_id ?? "").slice(0, 8)}`, data });
        continue;
      }
      if (mode === "tasks") {
        if (data?.name?.startsWith("__")) continue;
        if ("result" in data || "error" in data || "interrupts" in data) {
          const chunk = steps.end(data.id, { data: { result: data.result, interrupts: data.interrupts }, ...(data.error ? { error: String(data.error) } : {}) });
          if (chunk) yield chunk;
        } else {
          yield steps.start({ id: data.id, name: data.name, kind: namespace.length ? "node" : "node", ...(parentTask(namespace) ? { parentId: parentTask(namespace) } : {}), path: [...namespace.map((n) => n.split(":")[0]!), data.name], data: { input: data.input, triggers: data.triggers } });
        }
        continue;
      }
      if (mode === "messages") {
        const [chunk, info] = Array.isArray(data) ? data : [data, {}];
        const type = String(chunk?.type ?? "");
        if (!/ai/i.test(type)) continue;
        const stepId = String(info?.langgraph_checkpoint_ns ?? "").split("|").at(-1)?.split(":")[1] ?? steps.current();
        const { text, reasoning } = splitContent(chunk.content);
        const extraReasoning = chunk.additional_kwargs?.reasoning_content;
        if (reasoning || typeof extraReasoning === "string") yield { type: "reasoning", text: reasoning || extraReasoning, ...(stepId ? { stepId } : {}) };
        if (text) {
          answer += text;
          yield { type: "text", text, ...(stepId ? { stepId } : {}) };
        }
        continue;
      }
      if (mode === "updates") {
        for (const [node, update] of Object.entries(data ?? {})) {
          if (node === "__interrupt__") continue;
          // Without the `tasks` mode, each update stands for its node's step.
          let stepId = steps.findOpen(node);
          if (!stepId && modes === FALLBACK_MODES) {
            stepId = `${node}_${randomUUID().slice(0, 6)}`;
            yield steps.start({ id: stepId, name: node, kind: "node", path: [...namespace.map((n) => n.split(":")[0]!), node] });
          }
          bus.emit({ kind: "agent.event", runId, title: `LangGraph update · ${node}`, parentId: steps.eventFor(stepId), data: update });
          for (const m of messagesOf(update, key)) {
            if ((m?.type === "ai" || m?.role === "assistant") && Array.isArray(m.tool_calls)) {
              for (const tc of m.tool_calls) {
                const id = String(tc.id ?? randomUUID());
                if (seenTools.has(id)) continue;
                seenTools.add(id);
                yield { type: "tool-call", id, name: tc.name, tool: tc.name, source: agent.name, input: tc.args ?? {}, ...(stepId ? { stepId } : {}) };
              }
            }
            if (m?.usage_metadata) {
              usage.inputTokens = (usage.inputTokens ?? 0) + (m.usage_metadata.input_tokens ?? 0);
              usage.outputTokens = (usage.outputTokens ?? 0) + (m.usage_metadata.output_tokens ?? 0);
              usage.totalTokens = (usage.totalTokens ?? 0) + (m.usage_metadata.total_tokens ?? 0);
            }
            if ((m?.type === "tool" || m?.role === "tool") && m.tool_call_id && !seenResults.has(m.tool_call_id)) {
              seenResults.add(m.tool_call_id);
              if (!seenTools.has(m.tool_call_id)) {
                seenTools.add(m.tool_call_id);
                yield { type: "tool-call", id: m.tool_call_id, name: m.name ?? "tool", tool: m.name ?? "tool", source: agent.name, input: {}, ...(stepId ? { stepId } : {}) };
              }
              yield { type: "tool-result", id: m.tool_call_id, output: typeof m.content === "string" ? m.content : contentText(m.content) || m.content, isError: m.status === "error" };
            }
          }
          if (update && typeof update === "object") yield { type: "agent-state", values: update, ...(stepId ? { stepId } : {}) };
          if (modes === FALLBACK_MODES && stepId) {
            const chunk = steps.end(stepId);
            if (chunk) yield chunk;
          }
        }
        continue;
      }
      if (mode === "custom") bus.emit({ kind: "agent.event", runId, title: "LangGraph custom", parentId: steps.eventFor(), data });
    }
    yield* steps.endAll();

    // Where the thread stands now: its values, checkpoint, and any interrupt waiting for an answer.
    state = await getLangGraphState(agent, threadId, env, fetcher).catch(() => undefined);
    if (state) {
      yield { type: "agent-state", values: state.values };
      if (state.checkpoint?.checkpoint_id) {
        yield { type: "checkpoint", id: state.checkpoint.checkpoint_id, ...(state.parent_checkpoint?.checkpoint_id ? { parentId: state.parent_checkpoint.checkpoint_id } : {}), ...(typeof state.metadata?.step === "number" ? { step: state.metadata.step } : {}), next: state.next ?? [] };
      }
    }
    const pending: Interrupt[] = (state?.tasks ?? []).flatMap((t) => (t.interrupts ?? []).map((i) => ({ id: String(i.id ?? t.id), value: i.value, ...(i.response_schema ? { schema: i.response_schema } : {}) })));
    // A breakpoint (interrupt_before/after) stops with `next` set and no interrupt value.
    if (!pending.length && state?.next?.length && (agent.interruptBefore?.length || agent.interruptAfter?.length)) {
      pending.push({ id: `breakpoint:${state.checkpoint?.checkpoint_id ?? round}`, value: { message: `Paused before ${state.next.join(", ")} (breakpoint). Continue?` }, schema: { type: "object", properties: {}, required: [] } });
    }
    if (!pending.length) break;
    if (!options.ask) {
      for (const it of pending) yield { type: "interrupt", id: it.id, title: describeValue(it.value), value: it.value, status: "pending" };
      break;
    }
    const answers: Record<string, unknown> = {};
    let stop = false;
    for (const it of pending) {
      const reply = await answerInterrupt(options, it);
      yield { type: "interrupt", id: it.id, title: describeValue(it.value), value: it.value, status: reply.status, ...(reply.status === "answered" ? { answer: reply.answer } : {}) };
      if (reply.status !== "answered") stop = true;
      else answers[it.id] = reply.answer;
    }
    if (stop) break;
    // A breakpoint continues with no value; an interrupt with its answer (by id when there are several).
    const ids = Object.keys(answers);
    if (ids.length === 1 && ids[0]!.startsWith("breakpoint:")) continueRun = true;
    else command = { resume: ids.length === 1 ? answers[ids[0]!] : answers };
    yield { type: "step", usage: {}, finishReason: "interrupt" };
  }

  const next: AgentMeta = { threadId, assistantId, ...(state?.checkpoint?.checkpoint_id ? { checkpointId: state.checkpoint.checkpoint_id } : {}) };
  const assistant: ModelMessage = withMeta({ role: "assistant", content: [{ type: "text", text: answer }] }, next);
  yield { type: "finish", usage, durationMs: 0, messages: [assistant] };
}

export async function testLangGraph(agent: AgentConfig, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; latencyMs: number; text?: string; assistants?: LangGraphAssistant[]; info?: unknown; error?: string }> {
  const started = Date.now();
  try {
    const info = await call<unknown>(agent, env, "/info").catch(() => undefined);
    const assistants = await listLangGraphAssistants(agent, env);
    return { ok: true, latencyMs: Date.now() - started, assistants, info, text: `${assistants.length} graph${assistants.length === 1 ? "" : "s"}: ${assistants.map((a) => a.graph_id).join(", ")}` };
  } catch (error) {
    return { ok: false, latencyMs: Date.now() - started, error: error instanceof Error ? error.message : String(error) };
  }
}
