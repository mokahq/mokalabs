import { randomUUID } from "node:crypto";
import type { ModelMessage } from "ai";
import type { AgentStepKind, ChatChunk, ToolAuthorization } from "../agent.js";
import type { LoadedCatalog } from "../catalog.js";
import type { AgentConfig, McpServerConfig, Workspace } from "../config.js";
import { resolveRecord, resolveSecret } from "../config.js";
import type { EventBus } from "../events.js";
import type { InteractionRequest, ResponseFor } from "../interactions.js";
import type { McpManager } from "../mcp.js";
import type { A2uiMessage } from "../ui.js";

/** Everything a connector needs to run one chat turn against a remote agent. */
export interface RunRemoteAgentOptions {
  runId: string;
  agent: AgentConfig;
  workspace: Workspace;
  messages: ModelMessage[];
  servers: McpServerConfig[];
  catalogs: LoadedCatalog[];
  mcp: McpManager;
  bus: EventBus;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  authorizeTool?: (request: ToolAuthorization) => Promise<boolean>;
  /** Ask the user (approval bar, forms): agent interrupts and approvals. Tests answer automatically. */
  ask?: <R extends InteractionRequest>(request: R, signal?: AbortSignal) => Promise<ResponseFor<R>>;
  /** For tests: what the connector uses to reach the agent. */
  fetcher?: typeof fetch;
  /** W3C trace context sent to the agent, so its own spans land under this turn. */
  traceparent?: string;
  /** LangGraph time-travel: continue from this checkpoint instead of sending the last message. */
  checkpointId?: string;
}

/* ------------------------------------------------------------------ SSE */

export interface SseEvent {
  event?: string;
  data: string;
  id?: string;
}

/** Parse a text/event-stream body. */
export async function* readSse(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let event: SseEvent = { data: "" };
  let hasData = false;
  try {
    while (true) {
      if (signal?.aborted) return;
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index: number;
      while ((index = buffer.search(/\r?\n/)) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + (buffer[index] === "\r" ? 2 : 1));
        if (line === "") {
          if (hasData) yield event;
          event = { data: "" };
          hasData = false;
          continue;
        }
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "data") {
          event.data = hasData ? `${event.data}\n${value}` : value;
          hasData = true;
        } else if (field === "event") event.event = value;
        else if (field === "id") event.id = value;
      }
    }
    if (hasData) yield event;
  } finally {
    reader.releaseLock();
  }
}

/* ------------------------------------------------------------------ conversation */

/** Where connectors keep what the agent needs next turn (thread, session, task…), on the last assistant message. */
export const AGENT_META = "moka";

export interface AgentMeta {
  contextId?: string;
  taskId?: string;
  taskState?: string;
  threadId?: string;
  state?: unknown;
  /** LangGraph */
  assistantId?: string;
  checkpointId?: string;
  /** Hermes */
  sessionId?: string;
  [key: string]: unknown;
}

export function previousMeta(messages: ModelMessage[]): AgentMeta {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as any;
    const meta = m?.role === "assistant" ? m.providerOptions?.[AGENT_META] : undefined;
    if (meta) return meta as AgentMeta;
  }
  return {};
}

export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p: any) => (p?.type === "text" ? p.text : p?.type === "file" || p?.type === "image" ? `[${p.filename ?? p.mediaType ?? "attachment"}]` : ""))
    .filter(Boolean)
    .join("\n");
}

export function lastUser(messages: ModelMessage[]): ModelMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]!.role === "user") return messages[i];
  return undefined;
}

/** `[ui action] {...}` user messages (A2UI button presses) → the action object. */
export function parseUiAction(text: string): Record<string, unknown> | undefined {
  const match = /^\[ui action\]\s*(\{[\s\S]*\})\s*$/.exec(text.trim());
  if (!match) return undefined;
  try {
    return JSON.parse(match[1]!);
  } catch {
    return undefined;
  }
}

/** An assistant message that carries the agent's meta for the next turn. */
export function withMeta(message: ModelMessage, meta: AgentMeta): ModelMessage {
  return { ...message, providerOptions: { ...(message as any).providerOptions, [AGENT_META]: meta as any } } as ModelMessage;
}

/* ------------------------------------------------------------------ HTTP */

export function headersFor(agent: AgentConfig, env: NodeJS.ProcessEnv, extra: Record<string, string> = {}, traceparent?: string): Record<string, string> {
  const key = resolveSecret(agent.apiKey, env);
  return {
    "content-type": "application/json",
    ...(key ? { authorization: `Bearer ${key}` } : {}),
    ...(traceparent ? { traceparent } : {}),
    ...extra,
    ...(resolveRecord(agent.headers, env) ?? {}),
  };
}

export function agentUrl(agent: AgentConfig, env: NodeJS.ProcessEnv, path = ""): string {
  const base = resolveSecret(agent.url, env)!.replace(/\/+$/, "");
  return path ? `${base}${path.startsWith("/") ? "" : "/"}${path}` : base;
}

/** A failed HTTP call to the agent, with the start of its body. */
export async function httpError(res: Response, what: string): Promise<Error> {
  const body = (await res.text().catch(() => "")).slice(0, 300);
  const hint = res.status === 401 || res.status === 403 ? " (check the agent's API key or headers)" : res.status === 404 ? " (is this the right URL for this kind of agent?)" : "";
  return new Error(`${what} answered HTTP ${res.status}${hint}${body ? `: ${body}` : ""}`);
}

export function safeJson(text: string): unknown {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

/* ------------------------------------------------------------------ UI */

export class UiCollector {
  private messages: A2uiMessage[] = [];
  readonly id = `ui_${randomUUID().slice(0, 8)}`;
  started = false;

  add(messages: A2uiMessage[]): A2uiMessage[] {
    this.messages.push(...messages);
    return this.messages;
  }
}

/* ------------------------------------------------------------------ steps */

interface OpenStep {
  id: string;
  name: string;
  kind: AgentStepKind;
  eventId: string;
  at: number;
  parentId?: string;
}

/**
 * The tree of an agent run's steps (graph nodes, crew agents and tasks,
 * subagents). Emits a chunk for the chat and an inspector event for each
 * start and end, nested under the parent step's event.
 */
export class StepTracker {
  private open = new Map<string, OpenStep>();
  private order: string[] = [];
  /** Every step seen, for tests and the graph view. */
  readonly visited: Array<{ id: string; name: string; kind: AgentStepKind; parentId?: string; path?: string[] }> = [];

  constructor(
    private readonly bus: EventBus,
    private readonly runId: string,
    private readonly label: string,
  ) {}

  /** The innermost open step. */
  current(): string | undefined {
    return this.order.at(-1);
  }

  /** The inspector event to nest an event under: the given step's, or the innermost open one's. */
  eventFor(stepId?: string): string | undefined {
    return this.open.get(stepId ?? this.current() ?? "")?.eventId;
  }

  isOpen(id: string): boolean {
    return this.open.has(id);
  }

  /** `eventId`: the inspector event the connector already emitted for this step (else one is emitted). */
  start(step: { id: string; name: string; kind: AgentStepKind; parentId?: string; path?: string[]; data?: unknown }, eventId?: string): ChatChunk {
    if (this.open.has(step.id)) this.end(step.id, { silent: true });
    const parentId = step.parentId && this.open.has(step.parentId) ? step.parentId : step.parentId ? undefined : this.current();
    const id =
      eventId ??
      this.bus.emit({
        kind: "agent.event",
        runId: this.runId,
        title: `${this.label} ▸ ${step.name}`,
        parentId: parentId ? this.open.get(parentId)?.eventId : undefined,
        data: { step: { id: step.id, name: step.name, kind: step.kind, parentId, path: step.path }, ...(step.data !== undefined ? { event: step.data } : {}) },
      }).id;
    this.open.set(step.id, { id: step.id, name: step.name, kind: step.kind, eventId: id, at: Date.now(), ...(parentId ? { parentId } : {}) });
    this.order.push(step.id);
    this.visited.push({ id: step.id, name: step.name, kind: step.kind, ...(parentId ? { parentId } : {}), ...(step.path ? { path: step.path } : {}) });
    return { type: "agent-step", phase: "start", id: step.id, name: step.name, kind: step.kind, ...(parentId ? { parentId } : {}), ...(step.path ? { path: step.path } : {}) };
  }

  /** `silent`: the connector emitted the inspector event itself. */
  end(id: string, extra: { data?: unknown; error?: string; silent?: boolean } = {}): ChatChunk | undefined {
    const step = this.open.get(id);
    if (!step) return undefined;
    // Children still open end with their parent.
    for (const child of [...this.open.values()].filter((s) => s.parentId === id)) this.end(child.id, { silent: extra.silent });
    this.open.delete(id);
    this.order = this.order.filter((s) => s !== id);
    const durationMs = Date.now() - step.at;
    if (!extra.silent) this.bus.emit({
      kind: "agent.event",
      runId: this.runId,
      level: extra.error ? "error" : undefined,
      title: `${this.label} ◂ ${step.name}${extra.error ? " · failed" : ""}`,
      parentId: step.eventId,
      durationMs,
      data: { step: { id, name: step.name, kind: step.kind }, ...(extra.data !== undefined ? { event: extra.data } : {}), ...(extra.error ? { error: extra.error } : {}) },
    });
    return { type: "agent-step", phase: "end", id, name: step.name, kind: step.kind, durationMs, ...(step.parentId ? { parentId: step.parentId } : {}), ...(extra.error ? { error: extra.error } : {}) };
  }

  /** Started step's inspector event and start time (for connectors that emit their own events). */
  info(id: string): { eventId: string; at: number; name: string } | undefined {
    const step = this.open.get(id);
    return step && { eventId: step.eventId, at: step.at, name: step.name };
  }

  /** The innermost open step with this name. */
  findOpen(name: string): string | undefined {
    for (let i = this.order.length - 1; i >= 0; i--) if (this.open.get(this.order[i]!)?.name === name) return this.order[i];
    return undefined;
  }

  /** End whatever is still open (the run finished or failed). */
  *endAll(silent = false): Generator<ChatChunk> {
    for (const id of [...this.order].reverse()) {
      const chunk = this.end(id, { silent });
      if (chunk) yield chunk;
    }
  }
}

/* ------------------------------------------------------------------ interrupts */

/** A JSON schema for a free-text answer, when an interrupt brings none. */
export const ANSWER_SCHEMA = { type: "object", properties: { answer: { type: "string", title: "Your answer" } }, required: ["answer"] };

/** Text to show for an interrupt's value. */
export function describeValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const v = value as Record<string, unknown>;
    for (const key of ["question", "message", "prompt", "description", "text", "title"]) if (typeof v[key] === "string") return v[key] as string;
  }
  return JSON.stringify(value, null, 2);
}

/**
 * Ask the user to answer an agent's interrupt with a form: the interrupt's
 * own JSON schema if it has one, else a free-text answer. Resolves with the
 * value to resume with, or undefined when the user declined.
 */
export async function askInterrupt(
  options: RunRemoteAgentOptions,
  interrupt: { id: string; value: unknown; schema?: Record<string, unknown>; title?: string },
): Promise<{ status: "answered"; answer: unknown } | { status: "cancelled" }> {
  if (!options.ask) return { status: "cancelled" };
  const given = interrupt.schema && typeof interrupt.schema === "object" ? (interrupt.schema as Record<string, unknown>) : undefined;
  // A schema for a bare value (a string, an enum of outcomes) is asked as one field, and answered with the value.
  const bare = given && given.type !== "object" && (given.type || given.enum) ? given : undefined;
  const schema = given?.type === "object" ? given : bare ? { type: "object", properties: { answer: { title: "Your answer", ...bare } }, required: ["answer"] } : ANSWER_SCHEMA;
  const response = await options.ask(
    {
      kind: "elicitation",
      serverId: `agent:${options.agent.id}`,
      serverName: options.agent.name,
      message: interrupt.title ? `${interrupt.title}\n\n${describeValue(interrupt.value)}` : describeValue(interrupt.value),
      mode: "form",
      requestedSchema: schema,
    },
    options.signal,
  );
  if (response.action !== "accept") return { status: "cancelled" };
  const content = response.content ?? {};
  // A free-text answer resumes with the text itself.
  const answer = schema === ANSWER_SCHEMA || bare ? (content as any).answer : content;
  return { status: "answered", answer };
}
