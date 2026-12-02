import { randomUUID } from "node:crypto";
import type { ModelMessage } from "ai";
import type { AgentConfig } from "./config.js";
import { resolveSecret } from "./config.js";
import type { ChatChunk, Usage } from "./agent.js";
import { describeError, expandServerUi, mcpContentToText, toolKey } from "./agent.js";
import { buildRenderUiDescription, buildRenderUiSchema, renderUi, resolveGenerativeUi, workspaceRegistry } from "./catalog.js";
import { errorMessage } from "./mcp.js";
import { parseA2ui, toolVisibleToModel, type A2uiMessage, type UiDescriptor } from "./ui.js";
import {
  AGENT_META,
  askInterrupt,
  contentText,
  describeValue,
  headersFor,
  lastUser,
  parseUiAction,
  previousMeta,
  readSse,
  safeJson,
  StepTracker,
  UiCollector,
  type AgentMeta,
  type RunRemoteAgentOptions,
} from "./agents/common.js";
import { runLangGraph, testLangGraph } from "./agents/langgraph.js";
import { runHermes, testHermes } from "./agents/hermes.js";
import { runOpenAiAgent, testOpenAiAgent } from "./agents/openai-agent.js";
import { newTraceparent } from "./agents/trace-context.js";

export { parseUiAction, readSse, type RunRemoteAgentOptions, type SseEvent } from "./agents/common.js";

/**
 * Remote agents: instead of calling a model directly, Moka can front an
 * existing agent and still give you the chat UI, generative UI and the
 * inspector.
 *
 * - **A2A** (Agent2Agent): JSON-RPC `message/stream` (SSE) or `message/send`.
 *   The agent keeps the conversation; Moka sends the latest turn with the
 *   `contextId`/`taskId` it got back. A2UI arrives as DataParts.
 * - **AG-UI**: POST `RunAgentInput`, read the SSE event stream. Stateless: the
 *   full history is sent each turn. With `shareTools`, the workspace's MCP
 *   tools and render tool are offered as frontend tools; Moka runs the calls
 *   and continues the run with the results.
 * - **LangGraph**, **Hermes**, **OpenAI-compatible agents**: see `agents/`.
 */

export const A2UI_EXTENSION_PREFIX = "https://a2ui.org/a2a-extension/";

/* ------------------------------------------------------------------ A2A */

export interface AgentCard {
  name?: string;
  description?: string;
  url?: string;
  version?: string;
  protocolVersion?: string;
  capabilities?: { streaming?: boolean; extensions?: Array<{ uri: string; description?: string; required?: boolean }> };
  skills?: Array<{ id?: string; name?: string; description?: string; tags?: string[]; examples?: string[] }>;
  [key: string]: unknown;
}

const cardCache = new Map<string, { at: number; card?: AgentCard; endpoint: string }>();

/** Resolve an A2A config URL (agent card or endpoint) to its card and JSON-RPC endpoint. */
export async function resolveA2a(agent: AgentConfig, env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): Promise<{ card?: AgentCard; endpoint: string }> {
  const url = resolveSecret(agent.url, env)!;
  const cached = cardCache.get(url);
  if (cached && Date.now() - cached.at < 60_000) return cached;
  const isCard = /\.json($|\?)/.test(url);
  const cardUrl = isCard ? url : new URL("/.well-known/agent-card.json", url).toString();
  let card: AgentCard | undefined;
  try {
    const res = await fetch(cardUrl, { headers: headersFor(agent, env, { accept: "application/json" }), signal: signal ?? AbortSignal.timeout(10_000) });
    if (res.ok) card = (await res.json()) as AgentCard;
  } catch {
    // The card is optional when the URL is the endpoint itself.
  }
  if (isCard && !card) throw new Error(`Could not load the agent card at ${url}`);
  const endpoint = isCard ? new URL(card!.url ?? "/", url).toString() : url;
  const entry = { at: Date.now(), card, endpoint };
  cardCache.set(url, entry);
  return entry;
}

interface A2aCall {
  id: string;
  name: string;
  args?: unknown;
  response?: unknown;
}

function a2aParts(parts: any[]): { text: string; ui: A2uiMessage[]; data: unknown[]; files: string[]; calls: A2aCall[]; responses: A2aCall[] } {
  const out = { text: "", ui: [] as A2uiMessage[], data: [] as unknown[], files: [] as string[], calls: [] as A2aCall[], responses: [] as A2aCall[] };
  for (const part of parts ?? []) {
    const kind = part?.kind ?? part?.type;
    // Google ADK sends its function calls and results as data parts tagged with `adk_type`.
    const adkType = part?.metadata?.adk_type ?? part?.metadata?.type;
    if (kind === "data" && (adkType === "function_call" || adkType === "function_response") && part.data?.name) {
      const d = part.data;
      const entry = { id: String(d.id ?? `${d.name}_${out.calls.length + out.responses.length}`), name: String(d.name), ...(adkType === "function_call" ? { args: d.args ?? {} } : { response: d.response }) };
      (adkType === "function_call" ? out.calls : out.responses).push(entry);
      continue;
    }
    if (kind === "text") out.text += part.text ?? "";
    else if (kind === "data") {
      const mime = String(part.metadata?.mimeType ?? part.mimeType ?? "");
      const ui = parseA2ui(part.data);
      if (ui || mime.includes("a2ui")) out.ui.push(...(ui ?? []));
      else out.data.push(part.data);
    } else if (kind === "file") {
      const file = part.file ?? {};
      out.files.push(file.uri ? `[${file.name ?? "file"}](${file.uri})` : `[${file.name ?? file.mimeType ?? "file"}]`);
    }
  }
  return out;
}

async function* runA2a(options: RunRemoteAgentOptions): AsyncGenerator<ChatChunk> {
  const { agent, bus, runId, signal } = options;
  const env = options.env ?? process.env;
  const { card, endpoint } = await resolveA2a(agent, env, signal);
  const meta = previousMeta(options.messages);
  const user = lastUser(options.messages);
  const text = contentText(user?.content);
  const action = parseUiAction(text);
  const parts: any[] = action
    ? [{ kind: "data", data: { version: "v0.9", action, userAction: action }, metadata: { mimeType: "application/json+a2ui" } }]
    : [{ kind: "text", text }];
  for (const p of Array.isArray(user?.content) ? (user!.content as any[]) : []) {
    if (p?.type === "file" || p?.type === "image") {
      const data = String(p.data ?? p.image ?? "");
      const bytes = data.startsWith("data:") ? data.slice(data.indexOf(",") + 1) : data;
      parts.push({ kind: "file", file: { name: p.filename ?? "attachment", mimeType: p.mediaType ?? "application/octet-stream", bytes } });
    }
  }
  const continuesTask = meta.taskId && meta.taskState && ["input-required", "auth-required"].includes(meta.taskState);
  const streaming = card?.capabilities?.streaming !== false;
  const extensions = (card?.capabilities?.extensions ?? []).map((e) => e.uri).filter((u) => u.startsWith(A2UI_EXTENSION_PREFIX));
  const empty = () => ({ text: "", ui: [] as A2uiMessage[], data: [] as unknown[], files: [] as string[], calls: [] as A2aCall[], responses: [] as A2aCall[] });

  const next: AgentMeta = { ...meta };
  const ui = new UiCollector();
  const artifacts = new Map<string, string>();
  const steps = new StepTracker(bus, runId, agent.name);
  const usage: Usage = {};
  const seenCalls = new Set<string>();
  const seenResponses = new Set<string>();
  let answer = "";
  let emittedText = "";
  let author: string | undefined;
  let authors = 0;
  // An ADK tool confirmation the agent is waiting on (answered with a function_response).
  let confirmation: { id: string; subject: NonNullable<AguiInterrupt["approve"]> } | undefined;
  // A suspended Mastra run: a tool to approve (requireApproval), or a tool's suspend() asking for data.
  let suspension: { prompt?: string; approve?: { id: string; name: string; args: unknown }; schema?: Record<string, unknown> } | undefined;

  const handle = function* (result: any): Generator<ChatChunk> {
    if (!result || typeof result !== "object") return;
    if (result.contextId) next.contextId = result.contextId;
    const kind = result.kind;
    // Google ADK says which agent wrote each event, and what each model call cost.
    const adk = result.metadata ?? result.status?.message?.metadata;
    if (typeof adk?.adk_author === "string" && adk.adk_author !== author && adk.adk_author !== "user") {
      if (author) {
        const ended = steps.end(`author_${authors}`);
        if (ended) yield ended;
      }
      author = adk.adk_author;
      authors++;
      yield steps.start({ id: `author_${authors}`, name: author!, kind: "agent" });
    }
    const u = adk?.adk_usage_metadata;
    if (u && typeof u === "object") {
      usage.inputTokens = (usage.inputTokens ?? 0) + (u.promptTokenCount ?? 0);
      usage.outputTokens = (usage.outputTokens ?? 0) + (u.candidatesTokenCount ?? 0);
      usage.totalTokens = (usage.totalTokens ?? 0) + (u.totalTokenCount ?? 0);
    }
    let content: ReturnType<typeof a2aParts> | undefined;
    let newArtifact = false;
    if (kind === "message") {
      content = a2aParts(result.parts);
      if (result.taskId) next.taskId = result.taskId;
    } else if (kind === "task") {
      next.taskId = result.id;
      next.taskState = result.status?.state;
      if (result.status?.message) content = a2aParts(result.status.message.parts);
      for (const artifact of result.artifacts ?? []) {
        const a = a2aParts(artifact.parts);
        if (a.text && !artifacts.has(artifact.artifactId)) {
          artifacts.set(artifact.artifactId, a.text);
          content = { ...(content ?? empty()), text: `${content?.text ?? ""}${a.text}` };
        }
        if (a.ui.length) content = { ...(content ?? empty()), ui: [...(content?.ui ?? []), ...a.ui] };
      }
    } else if (kind === "status-update") {
      next.taskId = result.taskId ?? next.taskId;
      next.taskState = result.status?.state;
      if (result.status?.message) content = a2aParts(result.status.message.parts);
      if (result.status?.state === "failed" || result.status?.state === "rejected") {
        throw new Error(content?.text || `Agent task ${result.status.state}`);
      }
    } else if (kind === "artifact-update") {
      next.taskId = result.taskId ?? next.taskId;
      const a = a2aParts(result.artifact?.parts ?? []);
      const id = result.artifact?.artifactId ?? "artifact";
      const previous = artifacts.get(id) ?? "";
      newArtifact = !result.append && !(previous && a.text.startsWith(previous));
      artifacts.set(id, result.append ? previous + a.text : a.text);
      content = { ...a, text: result.append ? a.text : a.text };
      if (!result.append && previous && a.text.startsWith(previous)) content.text = a.text.slice(previous.length);
      // The final answer as the task's artifact, after it was already streamed as status messages (Google ADK).
      else if (!result.append && !previous && a.text && emittedText.endsWith(a.text)) content.text = "";
    }
    if (!content) return;
    // Mastra's placeholder while a run starts isn't part of the answer.
    if ((kind === "status-update" || kind === "task") && result.status?.state === "working" && content.text.trim() === "Generating response...") content.text = "";
    // Mastra suspends a run with its suspend payload and the schema of the answer it wants.
    const suspended = content.data.find((d: any) => d && typeof d === "object" && "suspendPayload" in d) as { suspendPayload?: any; resumeSchema?: unknown } | undefined;
    if (suspended && result.status?.state === "input-required") {
      content.data = content.data.filter((d) => d !== suspended);
      const p = suspended.suspendPayload ?? {};
      const schema = typeof suspended.resumeSchema === "string" ? safeJson(suspended.resumeSchema) : (suspended.resumeSchema ?? (typeof p.resumeSchema === "string" ? safeJson(p.resumeSchema) : p.resumeSchema));
      suspension = {
        ...(content.text.trim() ? { prompt: content.text.trim() } : {}),
        ...(typeof p.toolCallId === "string" && p.suspendPayload === undefined ? { approve: { id: p.toolCallId, name: String(p.toolName ?? "tool"), args: p.args ?? {} } } : {}),
        ...(schema && typeof schema === "object" ? { schema: schema as Record<string, unknown> } : {}),
      };
      content.text = ""; // asked as an approval or a form instead
    }
    const stepId = steps.current();
    const piece = [content.text, ...content.files].filter(Boolean).join("\n");
    if (piece) {
      const sep = emittedText && (kind !== "artifact-update" || newArtifact) && !emittedText.endsWith("\n") ? "\n\n" : "";
      emittedText += sep + piece;
      answer += sep + piece;
      yield { type: "text", text: sep + piece, ...(stepId ? { stepId } : {}) };
    }
    for (const call of content.calls) {
      if (seenCalls.has(call.id)) continue;
      seenCalls.add(call.id);
      if (call.name === ADK_CONFIRM) {
        const subject = adkOriginalCall(call.args);
        if (subject) confirmation = { id: call.id, subject };
        continue;
      }
      yield { type: "tool-call", id: call.id, name: call.name, tool: call.name, source: agent.name, input: call.args, ...(stepId ? { stepId } : {}) };
    }
    for (const response of content.responses) {
      // ADK's placeholder while a call waits for confirmation isn't the call's result.
      const placeholder = /requires confirmation/i.test(JSON.stringify(response.response ?? ""));
      if (response.name === ADK_CONFIRM || placeholder || seenResponses.has(response.id)) continue;
      seenResponses.add(response.id);
      const error = (response.response as { error?: unknown } | undefined)?.error;
      yield { type: "tool-result", id: response.id, output: response.response, isError: Boolean(error) };
    }
    if (content.ui.length) {
      if (!ui.started) {
        ui.started = true;
        yield { type: "tool-call", id: ui.id, name: "a2ui", tool: "A2UI", source: agent.name, input: {} };
      }
      yield { type: "tool-result", id: ui.id, output: "UI shown to the user", isError: false, ui: { kind: "a2ui", messages: [...ui.add(content.ui)] } };
    }
    for (const data of content.data) {
      const id = `data_${randomUUID().slice(0, 8)}`;
      yield { type: "tool-call", id, name: "data", tool: "data", source: agent.name, input: {} };
      yield { type: "tool-result", id, output: data, isError: false };
    }
  };

  let sendParts = parts;
  let sendTask = continuesTask ? meta.taskId : undefined;
  for (let round = 0; round < (options.workspace.maxSteps ?? 12); round++) {
    const message = {
      kind: "message",
      role: "user",
      messageId: randomUUID(),
      parts: sendParts,
      ...(next.contextId ? { contextId: next.contextId } : {}),
      ...(sendTask ? { taskId: sendTask } : {}),
    };
    const body = {
      jsonrpc: "2.0",
      id: randomUUID(),
      method: streaming ? "message/stream" : "message/send",
      params: { message, configuration: { acceptedOutputModes: ["text/plain", "application/json", "application/json+a2ui"], blocking: true } },
    };
    bus.emit({ kind: "agent.request", runId, title: `→ ${agent.name} · A2A ${body.method}${round ? ` (round ${round + 1})` : ""}`, data: { endpoint, body, extensions } });

    const res = await (options.fetcher ?? fetch)(endpoint, {
      method: "POST",
      headers: headersFor(
        agent,
        env,
        {
          accept: streaming ? "text/event-stream" : "application/json",
          ...(extensions.length ? { "X-A2A-Extensions": extensions.join(", ") } : {}),
        },
        options.traceparent,
      ),
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}: ${(await res.text()).slice(0, 300)}`);

    const type = res.headers.get("content-type") ?? "";
    if (type.includes("text/event-stream") && res.body) {
      for await (const event of readSse(res.body, signal)) {
        let payload: any;
        try {
          payload = JSON.parse(event.data);
        } catch {
          continue;
        }
        const r = payload?.result;
        // Streamed text chunks would flood the inspector; log the last one of each artifact.
        if (!(r?.kind === "artifact-update" && r.append && !r.lastChunk)) {
          bus.emit({ kind: "agent.event", runId, title: `A2A ${r?.kind ?? (payload?.error ? "error" : "event")}${r?.status?.state ? ` · ${r.status.state}` : r?.artifact?.name ? ` · ${r.artifact.name}` : ""}`, parentId: steps.eventFor(), data: payload });
        }
        if (payload?.error) throw new Error(payload.error.message ?? JSON.stringify(payload.error));
        yield* handle(payload?.result);
      }
    } else {
      const payload: any = await res.json();
      bus.emit({ kind: "agent.event", runId, title: `A2A ${payload?.result?.kind ?? "response"}`, data: payload });
      if (payload?.error) throw new Error(payload.error.message ?? JSON.stringify(payload.error));
      yield* handle(payload?.result);
    }

    // Google ADK waits for a tool confirmation: ask, answer it in the same task, and carry on.
    if (confirmation && next.taskState === "input-required" && options.ask) {
      const { id, subject } = confirmation;
      confirmation = undefined;
      const reply = await options.ask({ kind: "tool-approval", runId, toolCallId: subject.id, serverId: `agent:${agent.id}`, serverName: agent.name, tool: subject.name, input: subject.args && typeof subject.args === "object" ? (subject.args as Record<string, unknown>) : { args: subject.args } }, signal);
      const approved = Boolean(reply.approved);
      yield { type: "interrupt", id, title: `Run ${subject.name}?`, value: subject.args, status: approved ? "answered" : "cancelled", answer: approved ? "approve" : "deny" };
      sendParts = [{ kind: "data", data: { id, name: ADK_CONFIRM, response: { confirmed: approved } }, metadata: { adk_type: "function_response" } }];
      sendTask = next.taskId;
      yield { type: "step", usage: {}, finishReason: "interrupt" };
      continue;
    }
    // Mastra: approve the tool (on its card), or answer the tool's suspend() with the form it asks for.
    if (suspension && next.taskState === "input-required" && options.ask) {
      const { approve, prompt, schema } = suspension;
      suspension = undefined;
      if (approve) {
        if (!seenCalls.has(approve.id)) {
          seenCalls.add(approve.id);
          yield { type: "tool-call", id: approve.id, name: approve.name, tool: approve.name, source: agent.name, input: approve.args, ...(steps.current() ? { stepId: steps.current() } : {}) };
        }
        const reply = await options.ask({ kind: "tool-approval", runId, toolCallId: approve.id, serverId: `agent:${agent.id}`, serverName: agent.name, tool: approve.name, input: approve.args && typeof approve.args === "object" ? (approve.args as Record<string, unknown>) : { args: approve.args } }, signal);
        const approved = Boolean(reply.approved);
        yield { type: "interrupt", id: approve.id, title: `Run ${approve.name}?`, value: approve.args, status: approved ? "answered" : "cancelled", answer: approved ? "approve" : "deny" };
        // Mastra doesn't send the tool's result over A2A: close the card with what happened.
        yield { type: "tool-result", id: approve.id, output: approved ? "Approved: it runs in the agent (the result isn't sent over A2A)." : "Denied.", isError: !approved };
        sendParts = [{ kind: "data", data: { approved } }];
      } else {
        const reply = await askInterrupt(options, { id: next.taskId ?? randomUUID(), title: prompt ?? `${agent.name} needs your input`, value: "", ...(schema ? { schema } : {}) });
        yield { type: "interrupt", id: next.taskId ?? randomUUID(), title: prompt ?? "The agent needs your input", value: schema ?? prompt, status: reply.status, ...(reply.status === "answered" ? { answer: reply.answer } : {}) };
        if (reply.status !== "answered") break;
        sendParts = [{ kind: "data", data: reply.answer && typeof reply.answer === "object" ? reply.answer : { answer: reply.answer } }];
      }
      sendTask = next.taskId;
      yield { type: "step", usage: {}, finishReason: "interrupt" };
      continue;
    }
    break;
  }
  yield* steps.endAll();

  if (next.taskState === "input-required" || next.taskState === "auth-required") {
    // The agent waits for the user: their next message continues this task.
    yield { type: "interrupt", id: next.taskId ?? randomUUID(), title: next.taskState === "auth-required" ? "The agent needs you to sign in" : "The agent needs your input", value: answer || next.taskState, status: "pending" };
  }
  const assistant: ModelMessage = {
    role: "assistant",
    content: [{ type: "text", text: answer || (ui.started ? "[interactive UI shown to the user]" : "") }],
    providerOptions: { [AGENT_META]: next as any },
  };
  yield { type: "finish", usage, durationMs: 0, messages: [assistant] };
}

/* ------------------------------------------------------------------ AG-UI */

interface FrontendTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  run: (args: any, toolCallId: string) => Promise<{ text: string; ui?: UiDescriptor; isError?: boolean }>;
  source: string;
  tool: string;
}

/** The workspace's MCP tools + render tool, offered to an AG-UI agent as frontend tools. */
async function frontendTools(options: RunRemoteAgentOptions): Promise<FrontendTool[]> {
  const tools: FrontendTool[] = [];
  const states = await Promise.all(options.servers.map((s) => options.mcp.ensure(s)));
  states.forEach((state, index) => {
    const server = options.servers[index]!;
    if (state.status !== "connected") return;
    const hidden = new Set(server.disabledTools ?? []);
    for (const tool of state.tools) {
      if (hidden.has(tool.name) || !toolVisibleToModel(tool)) continue;
      tools.push({
        name: toolKey(server.id, tool.name),
        description: tool.description ?? tool.name,
        parameters: { type: "object", properties: {}, ...(tool.inputSchema ?? {}) },
        source: server.name,
        tool: tool.name,
        run: async (args, toolCallId) => {
          if (options.authorizeTool) {
            const ok = await options.authorizeTool({ runId: options.runId, toolCallId, server, tool, input: args, signal: options.signal });
            if (!ok) return { text: "The user declined to run this tool.", isError: true };
          }
          const result = await options.mcp.callTool(server.id, tool.name, args ?? {}, { signal: options.signal, runId: options.runId, callId: toolCallId });
          const { detectResultUi, toolUiResourceUri } = await import("./ui.js");
          const appUri = toolUiResourceUri(tool);
          let ui: UiDescriptor | undefined = appUri ? { kind: "mcp-app", serverId: server.id, resourceUri: appUri } : detectResultUi(server.id, result);
          if (ui?.kind === "a2ui") ui = { kind: "a2ui", messages: await expandServerUi(ui.messages, server.id, options) };
          return { text: mcpContentToText(result), ui, isError: Boolean(result.isError) };
        },
      });
    }
  });
  const genUi = resolveGenerativeUi(options.workspace);
  if (genUi.enabled) {
    const registry = workspaceRegistry(genUi, options.catalogs);
    tools.push({
      name: genUi.toolName,
      description: buildRenderUiDescription(genUi, registry),
      parameters: buildRenderUiSchema(registry),
      source: "generative UI",
      tool: genUi.toolName,
      run: async (args, toolCallId) => {
        const { messages, problems } = renderUi(args, { fallbackId: `surface-${toolCallId.slice(-8)}`, registry, theme: genUi.theme });
        if (problems.length) return { text: `Invalid UI, nothing was shown. Fix these problems and call ${genUi.toolName} again:\n- ${problems.join("\n- ")}`, isError: true };
        return { text: "UI rendered. The user can now see and interact with it.", ui: { kind: "a2ui", messages } };
      },
    });
  }
  return tools;
}

/** AI SDK history → AG-UI messages. */
export function toAguiMessages(messages: ModelMessage[]): any[] {
  const out: any[] = [];
  for (const m of messages) {
    if (m.role === "system") out.push({ id: randomUUID(), role: "system", content: String(m.content) });
    else if (m.role === "user") out.push({ id: randomUUID(), role: "user", content: contentText(m.content) });
    else if (m.role === "assistant") {
      const parts = typeof m.content === "string" ? [{ type: "text", text: m.content }] : (m.content as any[]);
      const text = parts.filter((p) => p.type === "text").map((p) => p.text).join("");
      const toolCalls = parts
        .filter((p) => p.type === "tool-call")
        .map((p) => ({ id: p.toolCallId, type: "function", function: { name: p.toolName, arguments: JSON.stringify(p.input ?? {}) } }));
      out.push({ id: randomUUID(), role: "assistant", ...(text ? { content: text } : {}), ...(toolCalls.length ? { toolCalls } : {}) });
    } else if (m.role === "tool") {
      for (const p of m.content as any[]) {
        if (p.type !== "tool-result") continue;
        const value = p.output?.type === "text" || p.output?.type === "error-text" ? p.output.value : JSON.stringify(p.output?.value ?? p.output);
        out.push({ id: randomUUID(), role: "tool", toolCallId: p.toolCallId, content: String(value ?? "") });
      }
    }
  }
  return out;
}

/** How many collapsed RAW events to keep for the inspector. */
const RAW_KEEP = 200;

/** AG-UI attribution (ag-ui-crewai and others): which step an event belongs to, and its parent. */
interface Attribution {
  step_id?: string;
  parent_step_id?: string;
  path?: string[];
  boundary?: string;
}

function attributionOf(e: any): Attribution | undefined {
  const raw = e?.rawEvent ?? e?.raw_event;
  const a = raw?.attribution;
  return a && typeof a === "object" ? (a as Attribution) : undefined;
}

const BOUNDARY_KIND: Record<string, import("./agent.js").AgentStepKind> = { crew: "flow", flow: "flow", flow_method: "node", method: "step", agent: "agent", task: "task", node: "node" };

/** Keys AG-UI adapters keep in state for themselves (the chat, CopilotKit plumbing): not shown in the State tab. */
const PLUMBING = new Set(["messages", "copilotkit", "pending_tool_calls"]);
const shownState = (state: unknown) => (state && typeof state === "object" && !Array.isArray(state) ? Object.fromEntries(Object.entries(state as Record<string, unknown>).filter(([k]) => !PLUMBING.has(k) && !k.startsWith("_ag_ui_"))) : state);

/** An interrupt the AG-UI run ended with (`RUN_FINISHED.outcome` or the `on_interrupt` custom event). */
interface AguiInterrupt {
  id: string;
  value: unknown;
  schema?: Record<string, unknown>;
  /** The question, when the interrupt has one apart from what it shows (CrewAI's human feedback). */
  title?: string;
  /** A tool call the agent wants you to approve (Google ADK's tool confirmation, Mastra's requireApproval). */
  approve?: { id: string; name: string; args: unknown; hint?: string };
  /** How the answer goes back: ADK takes a bare boolean, Mastra `{ approved }`. */
  answerAs?: "boolean" | "object";
}

/** Google ADK asks to approve a tool call (`require_confirmation`) with this client-side call. */
const ADK_CONFIRM = "adk_request_confirmation";

/** The call an ADK confirmation is about, from its args or its interrupt metadata. */
function adkOriginalCall(source: any): AguiInterrupt["approve"] | undefined {
  const original = source?.originalFunctionCall;
  if (!original || typeof original !== "object") return undefined;
  const hint = source?.toolConfirmation?.hint;
  return { id: String(original.id ?? ""), name: String(original.name ?? "tool"), args: original.args ?? {}, ...(typeof hint === "string" ? { hint } : {}) };
}

function aguiInterrupts(e: any): AguiInterrupt[] {
  const list = e?.outcome?.type === "interrupt" ? e.outcome.interrupts : e?.type === "CUSTOM" && e.name === "on_interrupt" ? [e.value] : [];
  return (Array.isArray(list) ? list : []).map((it: any) => {
    const value = typeof it === "string" ? safeJson(it) : it;
    const v = value && typeof value === "object" ? (value as any) : {};
    // Google ADK's tool confirmation, as an interrupt (emit_interrupt_outcome=True).
    const adk = adkOriginalCall(v.metadata?.adk);
    if (adk) return { id: String(v.id ?? v.tool_call_id ?? randomUUID()), value: adk.args, title: adk.hint ?? `Run ${adk.name}?`, approve: adk, answerAs: "boolean" as const };
    // An interrupt about one tool call that asks for `approved` (Mastra's requireApproval): an approval on that call.
    const schema = v.responseSchema ?? v.response_schema;
    const toolCallId = v.toolCallId ?? v.tool_call_id;
    if (toolCallId && schema?.properties?.approved?.type === "boolean") {
      return { id: String(v.id ?? toolCallId), value: v.value ?? {}, approve: { id: String(toolCallId), name: "", args: {} }, answerAs: "object" as const };
    }
    // CrewAI's @human_feedback: the question, and the output it asks you to review.
    const review = v.metadata?.crewai?.output;
    if (review !== undefined && typeof v.message === "string") {
      return {
        id: String(v.id ?? v.interruptId ?? randomUUID()),
        title: v.message,
        value: typeof review === "string" ? review : JSON.stringify(review, null, 2),
        ...(v.responseSchema || v.response_schema ? { schema: v.responseSchema ?? v.response_schema } : {}),
      };
    }
    return {
      id: String(v.id ?? v.interruptId ?? v.interrupt_id ?? randomUUID()),
      value: v.value ?? v.payload ?? v.message ?? (typeof value === "object" ? value : it),
      ...(v.responseSchema || v.response_schema || v.schema ? { schema: v.responseSchema ?? v.response_schema ?? v.schema } : {}),
    };
  });
}

async function* runAgui(options: RunRemoteAgentOptions): AsyncGenerator<ChatChunk> {
  const { agent, bus, runId, signal } = options;
  const env = options.env ?? process.env;
  const meta = previousMeta(options.messages);
  const threadId = meta.threadId ?? randomUUID();
  let state: unknown = meta.state ?? {};
  const shared = agent.shareTools ? await frontendTools(options) : [];
  const byName = new Map(shared.map((t) => [t.name, t]));
  const produced: ModelMessage[] = [];
  const maxRounds = options.workspace.maxSteps ?? 12;
  let answer = "";
  const ui = new UiCollector();
  const steps = new StepTracker(bus, runId, agent.name);
  /** Ask to approve one of the agent's tool calls, on that call's card. */
  const approveCall = async (call: NonNullable<AguiInterrupt["approve"]>): Promise<boolean> => {
    if (!options.ask) return false;
    const reply = await options.ask({ kind: "tool-approval", runId, toolCallId: call.id, serverId: `agent:${agent.id}`, serverName: agent.name, tool: call.name, input: call.args && typeof call.args === "object" ? (call.args as Record<string, unknown>) : { args: call.args } }, signal);
    return Boolean(reply.approved);
  };
  // Answers to the interrupts the last round ended with.
  let resume: Array<{ interruptId: string; status: "resolved" | "cancelled"; payload?: unknown }> | undefined;
  // Messages already in the chat (sent, streamed or shown from a snapshot).
  const seen = new Set<string>();
  // The sub-agent an ADK agent transferred to (a step until the turn ends).
  let handoff: string | undefined;
  // The assistant message text last came from.
  let lastMessageId: string | undefined;

  for (let round = 0; round < maxRounds; round++) {
    const input = {
      threadId,
      runId: `${runId}-${round}`,
      state,
      messages: toAguiMessages([...options.messages, ...produced]),
      tools: shared.map(({ name, description, parameters }) => ({ name, description, parameters })),
      context: [],
      // ag-ui-langgraph reads the resume value from forwardedProps.command; the AG-UI spec from `resume`.
      forwardedProps: resume?.length === 1 && resume[0]!.status === "resolved" ? { command: { resume: resume[0]!.payload } } : {},
      ...(resume ? { resume } : {}),
    };
    resume = undefined;
    for (const m of input.messages) seen.add(String(m.id));
    bus.emit({ kind: "agent.request", runId, title: `→ ${agent.name} · AG-UI run${round ? ` (round ${round + 1})` : ""}`, data: { url: agent.url, body: input } });
    const res = await (options.fetcher ?? fetch)(resolveSecret(agent.url, env)!, {
      method: "POST",
      headers: headersFor(agent, env, { accept: "text/event-stream" }, options.traceparent),
      body: JSON.stringify(input),
      signal,
    });
    if (!res.ok || !res.body) throw new Error(`${res.status} ${res.statusText}: ${(await res.text()).slice(0, 300)}`);

    let text = "";
    const calls = new Map<string, { name: string; args: string; done: boolean; result?: string }>();
    const order: string[] = [];
    const interrupts: AguiInterrupt[] = [];
    // Steps without attribution, innermost last (AG-UI doesn't say which step an event belongs to).
    const loose: Array<{ name: string; id: string }> = [];
    // Adapters like ag-ui-langgraph re-emit every framework event as RAW; show them as one entry.
    const raw: unknown[] = [];
    const flushRaw = () => {
      if (raw.length === 0) return;
      bus.emit({
        kind: "agent.event",
        runId,
        title: `AG-UI RAW × ${raw.length} (collapsed)`,
        data: { count: raw.length, events: raw.slice(0, RAW_KEEP), ...(raw.length > RAW_KEEP ? { truncated: raw.length - RAW_KEEP } : {}) },
      });
      raw.length = 0;
    };

    for await (const event of readSse(res.body, signal)) {
      let e: any;
      try {
        e = JSON.parse(event.data);
      } catch {
        continue;
      }
      const type = String(e.type ?? event.event ?? "");
      const quiet = type === "TEXT_MESSAGE_CONTENT" || type === "TOOL_CALL_ARGS" || type.endsWith("_CHUNK") || type.includes("THINKING") || type.includes("REASONING");
      const attribution = attributionOf(e);
      if (type === "RAW" && !parseA2ui(e.value ?? e.content ?? e.event)) raw.push(e);
      else if (!quiet) {
        if (type === "RUN_FINISHED" || type === "RUN_ERROR") flushRaw();
        const title = `AG-UI ${type}${e.toolCallName ? ` · ${e.toolCallName}` : e.stepName ? ` · ${e.stepName}` : ""}`;
        if (type === "STEP_STARTED") {
          const name = String(e.stepName ?? "step");
          if (attribution?.step_id) {
            // The adapter says exactly where this step sits.
            const parent = attribution.parent_step_id ? steps.info(attribution.parent_step_id) : undefined;
            const ev = bus.emit({ kind: "agent.event", runId, title, parentId: parent?.eventId, data: e });
            yield steps.start({ id: attribution.step_id, name, kind: BOUNDARY_KIND[attribution.boundary ?? ""] ?? "step", ...(attribution.parent_step_id ? { parentId: attribution.parent_step_id } : {}), ...(attribution.path ? { path: attribution.path } : {}) }, ev.id);
          } else {
            // A step that starts while another is open is nested or parallel; AG-UI doesn't say which,
            // so its events are grouped on a best-effort basis.
            const outer = loose.at(-1);
            const ev = bus.emit({ kind: "agent.event", runId, title: outer ? `${title} · overlaps ${outer.name}` : title, parentId: outer ? steps.info(outer.id)?.eventId : undefined, data: e });
            const id = `step_${randomUUID().slice(0, 8)}`;
            loose.push({ name, id });
            yield steps.start({ id, name, kind: "node", ...(outer ? { parentId: outer.id } : {}) }, ev.id);
          }
        } else if (type === "STEP_FINISHED") {
          const name = String(e.stepName ?? "step");
          let id = attribution?.step_id && steps.isOpen(attribution.step_id) ? attribution.step_id : undefined;
          if (!id) {
            let index = loose.length - 1;
            while (index >= 0 && loose[index]!.name !== name) index--;
            id = index >= 0 ? loose.splice(index, 1)[0]!.id : steps.findOpen(name);
          }
          const info = id ? steps.info(id) : undefined;
          bus.emit({ kind: "agent.event", runId, title, parentId: info?.eventId, durationMs: info ? Date.now() - info.at : undefined, data: e });
          const chunk = id ? steps.end(id, { silent: true }) : undefined;
          if (chunk) yield chunk;
        } else {
          bus.emit({ kind: "agent.event", runId, title, parentId: steps.eventFor(attribution?.step_id), data: e });
        }
      }
      const stepId = attribution?.step_id ?? steps.current();
      switch (type) {
        case "TEXT_MESSAGE_CONTENT":
        case "TEXT_MESSAGE_CHUNK":
          if (typeof e.delta === "string" && e.delta) {
            // Another message (another model step): a new paragraph, not run into the last sentence.
            const messageId = e.messageId ? String(e.messageId) : undefined;
            const sep = messageId && lastMessageId && messageId !== lastMessageId && (answer + text) && !/\s$/.test(answer + text) ? "\n\n" : "";
            if (messageId) lastMessageId = messageId;
            text += sep + e.delta;
            yield { type: "text", text: sep + e.delta, ...(stepId ? { stepId } : {}) };
          }
          break;
        case "THINKING_TEXT_MESSAGE_CONTENT":
        case "REASONING_MESSAGE_CONTENT":
        case "REASONING_MESSAGE_CHUNK":
          if (typeof e.delta === "string") yield { type: "reasoning", text: e.delta, ...(stepId ? { stepId } : {}) };
          break;
        case "TOOL_CALL_START":
          calls.set(e.toolCallId, { name: e.toolCallName, args: "", done: false });
          order.push(e.toolCallId);
          break;
        case "TOOL_CALL_CHUNK": {
          if (!calls.has(e.toolCallId)) {
            calls.set(e.toolCallId, { name: e.toolCallName ?? "tool", args: "", done: false });
            order.push(e.toolCallId);
          }
          if (typeof e.delta === "string") calls.get(e.toolCallId)!.args += e.delta;
          break;
        }
        case "TOOL_CALL_ARGS":
          if (calls.has(e.toolCallId) && typeof e.delta === "string") calls.get(e.toolCallId)!.args += e.delta;
          break;
        case "TOOL_CALL_END": {
          const call = calls.get(e.toolCallId);
          if (!call) break;
          call.done = true;
          if (call.name === ADK_CONFIRM) break; // asked as an approval on the call it's about
          const known = byName.get(call.name);
          yield { type: "tool-call", id: e.toolCallId, name: call.name, tool: known?.tool ?? call.name, source: known?.source ?? agent.name, input: safeJson(call.args), ...(stepId ? { stepId } : {}) };
          break;
        }
        case "TOOL_CALL_RESULT": {
          const call = calls.get(e.toolCallId);
          if (call) call.result = typeof e.content === "string" ? e.content : JSON.stringify(e.content);
          // A Mastra sub-agent runs as the tool `agent-<id>`; its result lists the calls it made itself.
          const sub = call?.name.startsWith("agent-") ? (safeJson(call.result ?? "") as { subAgentToolResults?: Array<{ toolName?: string; toolCallId?: string; args?: unknown; result?: unknown }> } | undefined) : undefined;
          if (call && Array.isArray(sub?.subAgentToolResults)) {
            const stepIdOf = `sub_${e.toolCallId}`;
            yield steps.start({ id: stepIdOf, name: call.name.slice("agent-".length), kind: "subagent", ...(steps.current() ? { parentId: steps.current() } : {}) });
            for (const [i, r] of sub.subAgentToolResults.entries()) {
              const id = String(r.toolCallId ?? `${stepIdOf}_${i}`);
              yield { type: "tool-call", id, name: String(r.toolName ?? "tool"), tool: String(r.toolName ?? "tool"), source: agent.name, input: r.args ?? {}, stepId: stepIdOf };
              yield { type: "tool-result", id, output: r.result, isError: false };
            }
            const ended = steps.end(stepIdOf);
            if (ended) yield ended;
          }
          // Google ADK hands the conversation to a sub-agent with transfer_to_agent: what follows is that agent's.
          if (call?.name === "transfer_to_agent") {
            const target = (safeJson(call.args) as { agent_name?: string } | undefined)?.agent_name;
            if (target) {
              if (handoff) {
                const ended = steps.end(handoff);
                if (ended) yield ended;
              }
              handoff = `handoff_${e.toolCallId}`;
              yield steps.start({ id: handoff, name: target, kind: "agent" });
            }
          }
          const a2ui = parseA2ui(e.content);
          yield { type: "tool-result", id: e.toolCallId, output: e.content, isError: false, ...(a2ui ? { ui: { kind: "a2ui" as const, messages: a2ui } } : {}) };
          break;
        }
        case "STATE_SNAPSHOT":
          state = e.snapshot;
          yield { type: "agent-state", values: shownState(state), full: true, ...(stepId ? { stepId } : {}) };
          break;
        case "STATE_DELTA":
          state = applyJsonPatch(state, e.delta);
          yield { type: "agent-state", values: shownState(state), full: true, ...(stepId ? { stepId } : {}) };
          break;
        case "TEXT_MESSAGE_START":
          if (e.messageId) seen.add(String(e.messageId));
          break;
        case "MESSAGES_SNAPSHOT":
          // Agents that reply by adding messages to their state (CrewAI flows) send them only here.
          for (const m of Array.isArray(e.messages) ? e.messages : []) {
            const id = m?.id ? String(m.id) : undefined;
            if (m?.role !== "assistant" || !id || seen.has(id)) continue;
            seen.add(id);
            const content = typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((p: any) => p?.text ?? "").join("") : "";
            // Already streamed under another id (the CrewAI crew chat does this).
            if (!content.trim() || text.includes(content.trim()) || answer.includes(content.trim())) continue;
            const chunk = `${answer || text ? "\n\n" : ""}${content}`;
            text += chunk;
            yield { type: "text", text: chunk, ...(stepId ? { stepId } : {}) };
          }
          break;
        case "RUN_FINISHED":
          for (const it of aguiInterrupts(e)) if (!interrupts.some((x) => x.id === it.id)) interrupts.push(it);
          break;
        case "CUSTOM":
        case "ACTIVITY_SNAPSHOT":
        case "RAW": {
          if (type === "CUSTOM" && e.name === "on_interrupt") {
            for (const it of aguiInterrupts(e)) if (!interrupts.some((x) => x.id === it.id)) interrupts.push(it);
            break;
          }
          const a2ui = parseA2ui(e.value ?? e.content ?? e.event);
          if (a2ui) {
            if (!ui.started) {
              ui.started = true;
              yield { type: "tool-call", id: ui.id, name: "a2ui", tool: "A2UI", source: agent.name, input: {} };
            }
            yield { type: "tool-result", id: ui.id, output: "UI shown to the user", isError: false, ui: { kind: "a2ui", messages: [...ui.add(a2ui)] } };
          }
          break;
        }
        case "RUN_ERROR":
          throw new Error(e.message ?? "The agent reported an error");
        default:
          break;
      }
    }
    flushRaw();
    yield* steps.endAll(true);

    answer += text;
    // Frontend tool calls the agent expects us to run.
    const pending = order.map((id) => ({ id, ...calls.get(id)! })).filter((c) => c.result === undefined && (byName.has(c.name) || c.name === ADK_CONFIRM));
    // The agent's own calls it ran without sending a result (the CrewAI crew chat runs the whole crew as one):
    // close them, with the crew's output when the state has it, so they don't look like they're still running.
    // Not when the run stopped to ask: the call it asks about runs after your answer.
    const unresolved = interrupts.length || pending.length ? [] : order.filter((id) => calls.get(id)!.result === undefined && calls.get(id)!.done && !byName.has(calls.get(id)!.name));
    for (const id of unresolved) {
      const outputs = (state as { outputs?: unknown } | undefined)?.outputs;
      const ranAsCrew = steps.visited.some((v) => v.name === calls.get(id)!.name);
      const output = ranAsCrew && typeof outputs === "string" && outputs ? outputs : "Done (the agent didn't send a result).";
      calls.get(id)!.result = output;
      yield { type: "tool-result", id, output, isError: false };
    }
    const assistantParts: any[] = [];
    if (text) assistantParts.push({ type: "text", text });
    for (const id of order) {
      const c = calls.get(id)!;
      assistantParts.push({ type: "tool-call", toolCallId: id, toolName: c.name, input: safeJson(c.args) });
    }
    if (assistantParts.length) produced.push({ role: "assistant", content: assistantParts });
    const results: any[] = order
      .map((id) => ({ id, c: calls.get(id)! }))
      .filter(({ c }) => c.result !== undefined)
      .map(({ id, c }) => ({ type: "tool-result", toolCallId: id, toolName: c.name, output: { type: "text", value: c.result } }));
    // The agent paused for the user: ask, then run again with the answers.
    if (interrupts.length && pending.length === 0) {
      if (results.length) produced.push({ role: "tool", content: results });
      resume = [];
      for (const it of interrupts) {
        if (it.approve) {
          // Mastra names only the call: take its name and arguments from the call itself.
          const call = calls.get(it.approve.id);
          const subject = it.approve.name ? it.approve : { ...it.approve, name: call?.name ?? "tool", args: call ? safeJson(call.args) : {} };
          const approved = await approveCall(subject);
          if (!approved) yield { type: "tool-result", id: subject.id, output: "Denied.", isError: true };
          yield { type: "interrupt", id: it.id, title: it.title ?? `Run ${subject.name}?`, value: subject.args, status: approved ? "answered" : "cancelled", answer: approved ? "approve" : "deny" };
          resume.push({ interruptId: it.id, status: "resolved", payload: it.answerAs === "object" ? { approved } : approved });
          continue;
        }
        const reply = await askInterrupt(options, { id: it.id, value: it.value, ...(it.schema ? { schema: it.schema } : {}), title: it.title ?? `${agent.name} is waiting for you` });
        bus.emit({ kind: "agent.event", runId, title: `AG-UI interrupt · ${reply.status === "answered" ? "answered" : "cancelled"}`, data: { interrupt: it, reply } });
        yield { type: "interrupt", id: it.id, title: it.title ?? describeValue(it.value), value: it.value, status: reply.status, ...(reply.status === "answered" ? { answer: reply.answer } : {}) };
        resume.push(reply.status === "answered" ? { interruptId: it.id, status: "resolved", payload: reply.answer } : { interruptId: it.id, status: "cancelled" });
      }
      if (!options.ask) {
        // Nobody to ask (no UI): stop here, the agent stays paused.
        resume = undefined;
        break;
      }
      yield { type: "step", usage: {}, finishReason: "interrupt" };
      continue;
    }
    if (pending.length === 0) {
      if (results.length) produced.push({ role: "tool", content: results });
      break;
    }
    for (const call of pending) {
      if (call.name === ADK_CONFIRM) {
        // Answer the confirmation with ADK's ToolConfirmation payload; the agent then runs (or skips) the call.
        const subject = adkOriginalCall(safeJson(call.args));
        const approved = subject ? await approveCall(subject) : false;
        if (subject && !approved) yield { type: "tool-result", id: subject.id, output: "Denied.", isError: true };
        if (subject) yield { type: "interrupt", id: call.id, title: `Run ${subject.name}?`, value: subject.args, status: approved ? "answered" : "cancelled", answer: approved ? "approve" : "deny" };
        results.push({ type: "tool-result", toolCallId: call.id, toolName: call.name, output: { type: "text", value: JSON.stringify({ confirmed: approved }) } });
        continue;
      }
      const tool = byName.get(call.name)!;
      const started = Date.now();
      bus.emit({ kind: "tool.call", runId, title: `${tool.source} › ${tool.tool}`, data: { id: call.id, input: safeJson(call.args) } });
      try {
        const out = await tool.run(safeJson(call.args), call.id);
        bus.emit({ kind: out.isError ? "tool.error" : "tool.result", runId, title: `${tool.tool} ${out.isError ? "✗" : "✓"}`, durationMs: Date.now() - started, data: { id: call.id, output: out.text } });
        results.push({ type: "tool-result", toolCallId: call.id, toolName: call.name, output: { type: "text", value: out.text } });
        yield { type: "tool-result", id: call.id, output: out.text, isError: Boolean(out.isError), durationMs: Date.now() - started, ui: out.ui };
      } catch (error) {
        const message = errorMessage(error);
        results.push({ type: "tool-result", toolCallId: call.id, toolName: call.name, output: { type: "error-text", value: message } });
        yield { type: "tool-result", id: call.id, output: message, isError: true, durationMs: Date.now() - started };
      }
    }
    produced.push({ role: "tool", content: results });
    yield { type: "step", usage: {}, finishReason: "tool-calls" };
  }

  // Carry the thread id and agent state into the next turn.
  const last = [...produced].reverse().find((m) => m.role === "assistant");
  if (last) (last as any).providerOptions = { [AGENT_META]: { threadId, state } };
  else produced.push({ role: "assistant", content: [{ type: "text", text: answer }], providerOptions: { [AGENT_META]: { threadId, state } as any } });
  yield { type: "finish", usage: {}, durationMs: 0, messages: produced };
}

/** Minimal RFC 6902 (add / replace / remove) for AG-UI STATE_DELTA. */
export function applyJsonPatch(doc: unknown, ops: unknown): unknown {
  if (!Array.isArray(ops)) return doc;
  let root: any = structuredClone(doc ?? {});
  for (const op of ops as any[]) {
    const tokens = String(op.path ?? "").split("/").slice(1).map((t: string) => t.replace(/~1/g, "/").replace(/~0/g, "~"));
    if (tokens.length === 0) {
      if (op.op === "add" || op.op === "replace") root = structuredClone(op.value);
      continue;
    }
    let parent = root;
    for (const t of tokens.slice(0, -1)) {
      if (parent[t] == null || typeof parent[t] !== "object") parent[t] = {};
      parent = parent[t];
    }
    const key = tokens.at(-1)!;
    if (op.op === "remove") {
      if (Array.isArray(parent)) parent.splice(Number(key), 1);
      else delete parent[key];
    } else if (op.op === "add" || op.op === "replace") {
      if (Array.isArray(parent) && op.op === "add") {
        if (key === "-") parent.push(op.value);
        else parent.splice(Number(key), 0, op.value);
      } else parent[key] = op.value;
    }
  }
  return root;
}

/* ------------------------------------------------------------------ entry */

export async function* runRemoteAgent(options: RunRemoteAgentOptions): AsyncGenerator<ChatChunk> {
  const { agent, bus, runId, signal } = options;
  const started = Date.now();
  const { traceparent, traceId } = newTraceparent(runId);
  yield { type: "start", runId, model: agent.name, profileId: `agent:${agent.id}`, tools: 0 };
  bus.emit({ kind: "run.start", runId, title: `Run started · ${agent.name}`, data: { agent: agent.id, protocol: agent.protocol, url: agent.url, traceId } });
  try {
    const run = { ...options, traceparent: options.traceparent ?? traceparent };
    const inner =
      agent.protocol === "a2a"
        ? runA2a(run)
        : agent.protocol === "langgraph"
          ? runLangGraph(run)
          : agent.protocol === "hermes"
            ? runHermes(run)
            : agent.protocol === "openai-agent"
              ? runOpenAiAgent(run)
              : runAgui(run);
    // The agent's own tool calls (not the MCP tools Moka runs for it, which log themselves).
    const ownTools = new Map<string, { title: string; at: number }>();
    for await (const chunk of inner) {
      if (chunk.type === "tool-call" && chunk.source === agent.name && chunk.name !== "a2ui" && chunk.name !== "data") {
        ownTools.set(chunk.id, { title: `${agent.name} › ${chunk.tool}`, at: Date.now() });
        bus.emit({ kind: "tool.call", runId, title: `${agent.name} › ${chunk.tool}`, data: { id: chunk.id, input: chunk.input, agent: agent.id } });
      } else if (chunk.type === "tool-result" && ownTools.has(chunk.id)) {
        const call = ownTools.get(chunk.id)!;
        ownTools.delete(chunk.id);
        bus.emit({ kind: chunk.isError ? "tool.error" : "tool.result", runId, title: `${call.title} ${chunk.isError ? "✗" : "✓"}`, durationMs: chunk.durationMs ?? Date.now() - call.at, data: { id: chunk.id, output: chunk.output } });
      }
      if (chunk.type === "finish") {
        const durationMs = Date.now() - started;
        const usage = chunk.usage as Usage;
        bus.emit({ kind: "agent.response", runId, title: `← ${agent.name} · done`, durationMs });
        bus.emit({ kind: "run.finish", runId, title: `Run finished${usage.totalTokens ? ` · ${usage.totalTokens} tokens` : ""}`, durationMs, data: usage });
        yield { ...chunk, durationMs, usage };
      } else yield chunk;
    }
  } catch (error) {
    const message = signal?.aborted ? "Stopped" : describeError(error);
    bus.emit({ kind: "run.error", runId, level: "error", title: message, durationMs: Date.now() - started });
    yield { type: "error", message };
  }
}

/** Check that an agent is reachable (A2A: its card; AG-UI: a tiny run). */
export interface AgentTestResult {
  ok: boolean;
  latencyMs: number;
  card?: AgentCard;
  text?: string;
  events?: string[];
  error?: string;
  /** LangGraph: the graphs the server serves. */
  assistants?: Array<{ assistant_id: string; graph_id: string; name?: string }>;
  /** What the server said about itself (LangGraph `/info`, Hermes `/v1/capabilities`). */
  info?: unknown;
}

export async function testRemoteAgent(agent: AgentConfig, env: NodeJS.ProcessEnv = process.env): Promise<AgentTestResult> {
  const started = Date.now();
  if (agent.protocol === "langgraph") return testLangGraph(agent, env);
  if (agent.protocol === "hermes") return testHermes(agent, env);
  if (agent.protocol === "openai-agent") return testOpenAiAgent(agent, env);
  try {
    if (agent.protocol === "a2a") {
      cardCache.delete(resolveSecret(agent.url, env)!);
      const { card, endpoint } = await resolveA2a(agent, env, AbortSignal.timeout(10_000));
      return { ok: true, latencyMs: Date.now() - started, card: card ?? { url: endpoint } };
    }
    const res = await fetch(resolveSecret(agent.url, env)!, {
      method: "POST",
      headers: headersFor(agent, env, { accept: "text/event-stream" }),
      body: JSON.stringify({ threadId: randomUUID(), runId: randomUUID(), state: {}, messages: [{ id: randomUUID(), role: "user", content: "Hello! Reply with one short sentence." }], tools: [], context: [], forwardedProps: {} }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok || !res.body) throw new Error(`${res.status} ${res.statusText}`);
    const events: string[] = [];
    let text = "";
    for await (const event of readSse(res.body)) {
      try {
        const e = JSON.parse(event.data);
        events.push(e.type);
        if (e.type === "TEXT_MESSAGE_CONTENT" || e.type === "TEXT_MESSAGE_CHUNK") text += e.delta ?? "";
        if (e.type === "RUN_ERROR") throw new Error(e.message);
      } catch (error) {
        if (error instanceof SyntaxError) continue;
        throw error;
      }
    }
    return { ok: events.includes("RUN_FINISHED") || events.length > 0, latencyMs: Date.now() - started, text, events: [...new Set(events)] };
  } catch (error) {
    return { ok: false, latencyMs: Date.now() - started, error: errorMessage(error) };
  }
}
