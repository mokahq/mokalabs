import { explainContextOverflow, isContextOverflow, type PromptSize } from "./context-overflow.js";
import { clearContextWindowCache, CONTEXT_WINDOW_SOURCE, contextFit, resolveContextWindow } from "./context-window.js";
import { estimateTokens, toolTokens } from "./budget.js";
import type { BreakpointDecision, BreakpointHit, Debugger } from "./breakpoints.js";
import { dynamicTool, jsonSchema, NoSuchToolError, stepCountIs, streamText, type ModelMessage, type ToolSet } from "ai";
import { adaptAttachments } from "./attachments.js";
import type { LlmProfile, McpServerConfig, WebSearchConfig, Workspace } from "./config.js";
import { formatResults, searchProvider, WEB_SEARCH_LABELS, webFetch, webSearch, webSearchSystemPrompt } from "./web-search.js";
import type { EventBus } from "./events.js";
import {
  errorClassOf,
  outcomeUnknown as isOutcomeUnknown,
  shortHash,
  stableJson,
  toolFingerprint,
  withErrorClass,
  type ToolErrorClass,
  type ToolLineage,
} from "./lineage.js";
import { errorMessage, type McpManager, type McpTool } from "./mcp.js";
import { applyToolOverride, toolOverrideFor, type ToolOverrides } from "./overrides.js";
import { createModel, noThinkSwitch, reasoningOptions } from "./providers.js";
import { repairToolName } from "./tool-names.js";
import { readSkillFile, skillsSystemPrompt, type LoadedSkill } from "./skills.js";
import {
  buildRenderUiDescription,
  buildRenderUiSchema,
  ComponentRegistry,
  expandMessages,
  parseCatalog,
  renderUi,
  resolveGenerativeUi,
  STANDARD_CATALOG,
  surfaceCatalogIds,
  workspaceRegistry,
  type LoadedCatalog,
} from "./catalog.js";
import { detectResultUi, toolUiResourceUri, toolVisibleToModel, type UiDescriptor } from "./ui.js";

/** What a remote agent's step is: a graph node, a crew agent or task, a flow method, a subagent. */
export type AgentStepKind = "node" | "agent" | "task" | "flow" | "subagent" | "step";

/** Chunks streamed to UIs while a run is in progress. */
export type ChatChunk =
  | { type: "start"; runId: string; model: string; profileId: string; tools: number }
  /** `stepId`: the agent step (graph node, crew agent, subagent) that produced it. */
  | { type: "text"; text: string; stepId?: string }
  | { type: "reasoning"; text: string; stepId?: string }
  /** A remote agent's step started or ended: a graph node, a crew agent or task, a subagent. */
  | { type: "agent-step"; phase: "start" | "end"; id: string; parentId?: string; name: string; kind: AgentStepKind; path?: string[]; durationMs?: number; error?: string }
  /** A remote agent paused for the user (LangGraph interrupt, AG-UI interrupt, A2A input-required, Hermes approval) and what they answered. */
  | { type: "interrupt"; id: string; title: string; value: unknown; status: "answered" | "cancelled" | "pending"; answer?: unknown; stepId?: string; kind?: "steer" }
  /** A remote agent's state after a step (LangGraph values, AG-UI state). */
  | { type: "agent-state"; values: unknown; stepId?: string; /** The whole state (an AG-UI snapshot), not just the step's update. */ full?: boolean }
  /** A checkpoint the agent saved (LangGraph), to fork from. */
  | { type: "checkpoint"; id: string; parentId?: string; step?: number; next?: string[] }
  | {
      type: "tool-call";
      id: string;
      name: string;
      tool: string;
      source: string;
      stepId?: string;
      /** The MCP server that runs the tool (absent for skills and built-ins). */
      serverId?: string;
      input: unknown;
      /** An earlier call in this run with the same tool and arguments, for tools that may write. */
      duplicateOf?: string;
      /** Attempts of the same MCP tool call in this run share a lineage (retries). */
      lineage?: ToolLineage;
    }
  | {
      type: "tool-result";
      id: string;
      output: unknown;
      isError: boolean;
      durationMs?: number;
      ui?: UiDescriptor;
      raw?: RawToolResult;
      /** Why the call failed. */
      errorClass?: ToolErrorClass;
      /** A tool that may write failed in a way that leaves it unknown whether the write happened. */
      outcomeUnknown?: boolean;
      /** This attempt succeeded after an earlier attempt with an unknown outcome: the write may have happened twice. */
      possibleDoubleWrite?: boolean;
      /** Changed at a breakpoint: the call ran with `input` instead of the model's arguments, or its result was typed in. */
      edited?: "arguments" | "result";
      input?: unknown;
    }
  | { type: "step"; usage: Usage; finishReason: string }
  /** `replacesLast`: `messages` starts with a replacement for the last message sent (a fork's tool results). */
  | { type: "finish"; usage: Usage; durationMs: number; messages: ModelMessage[]; replacesLast?: boolean }
  /** `errorKind` "context-overflow": the prompt didn't fit in the model's context window. */
  | { type: "error"; message: string; errorKind?: "context-overflow" };

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface RunAgentOptions {
  runId: string;
  llm: LlmProfile;
  workspace: Workspace;
  servers: McpServerConfig[];
  skills: LoadedSkill[];
  messages: ModelMessage[];
  mcp: McpManager;
  bus: EventBus;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /** Every loaded A2UI catalog (the workspace picks which ones render_ui may use). */
  catalogs?: LoadedCatalog[];
  /** Called before an MCP tool runs; resolve false to block the call. */
  authorizeTool?: (request: ToolAuthorization) => Promise<boolean>;
  /**
   * Which MCP tools really run (tool tests): all (default), only those marked
   * read-only, or none. Tools that don't run return a note saying so, and the
   * model carries on.
   */
  toolMode?: ToolMode;
  /** Tool wording to try for this run (Improve), over the servers' saved `toolOverrides`. */
  toolOverrides?: ToolOverrides;
  /** Time-travel: the run and step this run was forked from. */
  forkOf?: { runId?: string; step: number; edit: string; tool?: string; label?: string };
  /** Breakpoints: asked before and after each MCP tool call, on errors, and before each model step. */
  debug?: Debugger;
  /** A model by id, for switching model at a paused model step. */
  pickModel?: (llmId: string) => LlmProfile | undefined;
  /** Web search is on for this message: adds web_search and web_fetch. */
  webSearch?: boolean;
  /** Which search provider to use (moka.json `webSearch`). */
  webSearchConfig?: WebSearchConfig;
  /** For tests: what web_search and web_fetch use to reach the web. */
  webFetcher?: typeof fetch;
}

type Pause = (hit: Omit<BreakpointHit, "runId">, signal?: AbortSignal) => Promise<BreakpointDecision | undefined>;

export type ToolMode = "run" | "read-only" | "none";

/** What Moka's chat renders, so models use it (workspace `formatHints`, default on). */
export const FORMAT_HINTS = `## Formatting
Your replies are shown as GitHub-flavored Markdown. Use headings, lists and tables where they help. Give code blocks a language (\`\`\`ts, \`\`\`python). Write math as $x^2$ or $$...$$, callouts as "> [!NOTE]", "> [!TIP]" or "> [!WARNING]", diagrams as \`\`\`mermaid, and colored text as <span style="color:...">. Short answers can be plain text.`;

/** Default wait for a model's first output, and the cap for a pause mid-reply. */
export const MODEL_TIMEOUT_MS = 300_000;
const MODEL_PAUSE_MS = 120_000;

/**
 * Gives up on a model that goes quiet: nothing at all for `timeoutMs` (default
 * 5 minutes) after a request, or a pause of 2 minutes mid-reply. Only counts
 * while Moka waits on the model, not while tools run or wait for approval.
 */
class ModelWatchdog {
  private readonly controller = new AbortController();
  readonly signal: AbortSignal;
  timedOut = false;
  private timer?: ReturnType<typeof setTimeout>;
  private toolsRunning = 0;
  private waitedMs = 0;
  private readonly firstMs: number;
  private readonly pauseMs: number;

  constructor(private readonly llm: Pick<LlmProfile, "name" | "timeoutMs">, parent?: AbortSignal) {
    this.firstMs = llm.timeoutMs ?? MODEL_TIMEOUT_MS;
    this.pauseMs = Math.min(this.firstMs, MODEL_PAUSE_MS);
    this.signal = parent ? AbortSignal.any([parent, this.controller.signal]) : this.controller.signal;
    this.arm(this.firstMs);
  }

  /** A stream part arrived. */
  saw(type: string): void {
    if (type === "tool-call") this.toolsRunning++;
    else if ((type === "tool-result" || type === "tool-error") && this.toolsRunning > 0) this.toolsRunning--;
    if (type === "finish") return this.stop();
    if (this.toolsRunning > 0) return this.pause();
    // After a step, the next request to the model starts: wait for its first output again.
    this.arm(type === "finish-step" ? this.firstMs : this.pauseMs);
  }

  message(): string {
    return `${this.llm.name} sent nothing for ${formatSeconds(this.waitedMs)}, so Moka stopped waiting. The model or its gateway may be overloaded, or the request too large; try again, or raise "timeoutMs" on the model.`;
  }

  stop(): void {
    this.pause();
  }

  /** The run is paused at a breakpoint: no timeout while the user looks. */
  hold(): void {
    this.pause();
  }

  /** Back from a breakpoint before a model step: wait for its first output again. */
  resume(): void {
    this.arm(this.firstMs);
  }

  private pause(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private arm(ms: number): void {
    this.pause();
    this.timer = setTimeout(() => {
      this.timedOut = true;
      this.waitedMs = ms;
      this.controller.abort(new Error("model timeout"));
    }, ms);
    this.timer.unref?.();
  }
}

function formatSeconds(ms: number): string {
  return ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000} minute${ms === 60_000 ? "" : "s"}` : `${+(ms / 1000).toFixed(1)}s`;
}

export interface ToolAuthorization {
  runId: string;
  toolCallId: string;
  server: McpServerConfig;
  tool: McpTool;
  input: unknown;
  signal?: AbortSignal;
}

interface ToolBinding {
  source: string;
  tool: string;
  serverId?: string;
  /** The MCP tool says it only reads (`readOnlyHint`), so repeating it is harmless. */
  readOnly?: boolean;
  /** Hash of the tool's input schema, part of its retry fingerprint. */
  schemaHash?: string;
  /** The MCP tool says repeating a call with the same arguments has no extra effect (`idempotentHint`). */
  idempotent?: boolean;
}

/** The attempts of one tool call within a run. */
interface Lineage {
  id: string;
  fingerprint: string;
  attempts: number;
  /** How the latest finished attempt ended. */
  last?: "ok" | "unknown" | "error";
  /** Some attempt ended with an unknown outcome. */
  unknown?: boolean;
}

/** The untouched MCP result, forwarded to MCP Apps as `ui/notifications/tool-result`. */
export interface RawToolResult {
  content?: unknown[];
  structuredContent?: unknown;
  isError?: boolean;
}

interface ToolSideChannel {
  ui?: UiDescriptor;
  raw?: RawToolResult;
  /** Changed at a breakpoint: the arguments it ran with, or the result the model got. */
  edited?: { input?: unknown; result?: boolean };
}

/** Tool names must match ^[a-zA-Z0-9_-]{1,64}$ for most providers. */
export function toolKey(prefix: string, name: string): string {
  const clean = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, "_");
  const key = `${clean(prefix)}__${clean(name)}`;
  return key.length <= 64 ? key : key.slice(0, 64);
}

/** Flatten MCP content blocks into something a model can read. */
export function mcpContentToText(result: { content?: unknown[]; structuredContent?: unknown }): string {
  const parts = (result.content ?? []).map((block: any) => {
    switch (block?.type) {
      case "text":
        return block.text;
      case "image":
        return `[image ${block.mimeType ?? ""}]`;
      case "audio":
        return `[audio ${block.mimeType ?? ""}]`;
      case "resource":
        if (String(block.resource?.uri ?? "").startsWith("ui://")) return `[interactive UI shown to the user: ${block.resource.uri}]`;
        if (String(block.resource?.mimeType ?? "").startsWith("application/json+a2ui")) return "[interactive UI shown to the user]";
        return block.resource?.text ?? `[resource ${block.resource?.uri ?? ""}]`;
      case "resource_link":
        return `[resource ${block.uri}]`;
      default:
        return JSON.stringify(block);
    }
  });
  if (parts.length === 0 && result.structuredContent !== undefined) return JSON.stringify(result.structuredContent);
  return parts.join("\n");
}

export function normaliseSchema(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  const s = { ...(schema ?? {}) };
  if (s.type !== "object") s.type = "object";
  if (!s.properties) s.properties = {};
  return s;
}

export async function* runAgent(options: RunAgentOptions): AsyncGenerator<ChatChunk> {
  const { runId, llm, workspace, bus, mcp, signal } = options;
  const started = Date.now();
  const bindings = new Map<string, ToolBinding>();
  const sideChannel = new Map<string, ToolSideChannel>();
  const tools: ToolSet = {};
  const instructions: string[] = [];
  const overridden: string[] = [];

  // 1. Connect MCP servers in parallel and expose their tools.
  const states = await Promise.all(options.servers.map((server) => mcp.ensure(server)));
  states.forEach((state, index) => {
    const server = options.servers[index]!;
    if (state.status !== "connected") {
      bus.emit({ kind: "log", level: "warn", runId, title: `Skipping ${server.name}: ${state.error ?? state.status}` });
      return;
    }
    if (state.instructions) instructions.push(`### ${server.name}\n${state.instructions}`);
    const hidden = new Set(server.disabledTools ?? []);
    for (const mcpTool of state.tools) {
      if (hidden.has(mcpTool.name) || !toolVisibleToModel(mcpTool)) continue;
      const key = toolKey(server.id, mcpTool.name);
      bindings.set(key, {
        source: server.name,
        tool: mcpTool.name,
        serverId: server.id,
        readOnly: mcpTool.annotations?.readOnlyHint === true,
        idempotent: mcpTool.annotations?.idempotentHint === true,
        schemaHash: shortHash(stableJson(mcpTool.inputSchema ?? {})),
      });
      // The wording the model sees (an override, if there is one); calls still go to the server's tool.
      const override = toolOverrideFor(server, mcpTool.name, options.toolOverrides);
      if (override) overridden.push(key);
      tools[key] = mcpToolToAiTool(applyToolOverride(mcpTool, override), server, options, sideChannel, (hit, s) => pause?.(hit, s) ?? Promise.resolve(undefined));
    }
  });

  // 2. Skills get two built-in tools (progressive disclosure).
  const skills = options.skills.filter((s) => !s.error);
  if (skills.length > 0) {
    const byName = new Map(skills.map((s) => [s.name.toLowerCase(), s]));
    const find = (name: string) => {
      const skill = byName.get(String(name).toLowerCase()) ?? skills.find((s) => s.id === name);
      if (!skill) throw new Error(`Unknown skill "${name}". Available: ${skills.map((s) => s.name).join(", ")}`);
      return skill;
    };
    bindings.set("load_skill", { source: "skills", tool: "load_skill" });
    tools.load_skill = dynamicTool({
      description: "Load the full instructions of a skill by name. Call this before using a skill.",
      inputSchema: jsonSchema({
        type: "object",
        properties: { name: { type: "string", description: "Skill name" } },
        required: ["name"],
      }),
      execute: async (input: any) => {
        const skill = find(input.name);
        bus.emit({ kind: "skill.load", runId, title: `Loaded skill ${skill.name}`, data: { id: skill.id } });
        const files = skill.files.length ? `\n\n---\nFiles in this skill (read with read_skill_file):\n${skill.files.map((f) => `- ${f}`).join("\n")}` : "";
        return `# Skill: ${skill.name}\n\n${skill.body}${files}`;
      },
    });
    if (skills.some((s) => s.files.length > 0)) {
      bindings.set("read_skill_file", { source: "skills", tool: "read_skill_file" });
      tools.read_skill_file = dynamicTool({
        description: "Read a file that belongs to a skill (scripts, references, templates).",
        inputSchema: jsonSchema({
          type: "object",
          properties: {
            skill: { type: "string", description: "Skill name" },
            path: { type: "string", description: "File path relative to the skill folder" },
          },
          required: ["skill", "path"],
        }),
        execute: async (input: any) => readSkillFile(find(input.skill), input.path),
      });
    }
  }

  // 3. Generative UI: any model can render native UI through A2UI.
  const genUi = resolveGenerativeUi(workspace);
  if (genUi.enabled) {
    const registry = workspaceRegistry(genUi, options.catalogs ?? []);
    const name = genUi.toolName;
    bindings.set(name, { source: "generative UI", tool: name });
    tools[name] = dynamicTool({
      description: buildRenderUiDescription(genUi, registry),
      inputSchema: jsonSchema(buildRenderUiSchema(registry) as any),
      execute: async (input: any, { toolCallId }) => {
        const { messages, problems } = renderUi(input, {
          fallbackId: `surface-${toolCallId.slice(-8)}`,
          registry: genUi.repair ? registry : new ComponentRegistry(registry.catalogs),
          theme: genUi.theme,
        });
        if (problems.length && (genUi.repair || messages.length === 0)) {
          throw new Error(`Invalid UI, nothing was shown. Fix these problems and call ${name} again:\n- ${problems.join("\n- ")}`);
        }
        sideChannel.set(toolCallId, { ui: { kind: "a2ui", messages } });
        const surfaceId = messages.find((m) => m.createSurface)?.createSurface?.surfaceId;
        return `UI rendered${surfaceId ? ` (surface "${surfaceId}")` : ""}. The user can now see and interact with it; do not repeat its contents in text.`;
      },
    });
  }

  // 4. Web search, when it's on for this message.
  if (options.webSearch) {
    const max = options.webSearchConfig?.maxResults ?? 5;
    const label = WEB_SEARCH_LABELS[searchProvider(options.webSearchConfig)];
    bindings.set("web_search", { source: "Web search", tool: "web_search", readOnly: true });
    tools.web_search = dynamicTool({
      description: `Search the web (${label}). Returns titles, links and snippets. Use web_fetch to read a page.`,
      inputSchema: jsonSchema({
        type: "object",
        properties: { query: { type: "string", description: "What to search for" } },
        required: ["query"],
      }),
      execute: async (input: any, { abortSignal }) => {
        const query = String(input?.query ?? "").trim();
        if (!query) throw new Error("query is empty");
        const results = await webSearch(query, max, { config: options.webSearchConfig, env: options.env, signal: abortSignal, ...(options.webFetcher ? { fetcher: options.webFetcher } : {}) });
        return formatResults(query, results);
      },
    });
    bindings.set("web_fetch", { source: "Web search", tool: "web_fetch", readOnly: true });
    tools.web_fetch = dynamicTool({
      description: "Read a web page as text (http or https). Long pages are cut.",
      inputSchema: jsonSchema({
        type: "object",
        properties: { url: { type: "string", description: "The page's URL" } },
        required: ["url"],
      }),
      execute: async (input: any, { abortSignal }) => webFetch(String(input?.url ?? ""), { signal: abortSignal, ...(options.webFetcher ? { fetcher: options.webFetcher } : {}) }),
    });
  }

  const system = [
    workspace.systemPrompt?.trim(),
    workspace.formatHints !== false && !options.toolMode ? FORMAT_HINTS : "",
    skillsSystemPrompt(skills),
    instructions.length ? `## MCP server instructions\n\n${instructions.join("\n\n")}` : "",
    options.webSearch ? webSearchSystemPrompt() : "",
    // Reasoning off: Qwen3's own switch.
    noThinkSwitch(llm),
  ]
    .filter(Boolean)
    .join("\n\n");

  yield { type: "start", runId, model: llm.model, profileId: llm.id, tools: Object.keys(tools).length };
  bus.emit({
    kind: "run.start",
    runId,
    title: `${options.forkOf ? "Fork" : "Run"} started · ${llm.name} (${llm.model})${options.forkOf?.label ? ` · ${options.forkOf.label}` : ""}`,
    data: { profile: llm.id, model: llm.model, tools: Object.keys(tools), system, ...(overridden.length ? { overridden } : {}), ...(options.forkOf ? { forkOf: options.forkOf } : {}) },
  });

  const toolStarts = new Map<string, number>();
  // Retry lineage: attempts of the same MCP tool call (same server, tool, schema and arguments) in this run.
  const lineages = new Map<string, Lineage>();
  const attempts = new Map<string, { lineage: Lineage; attempt: number; write: boolean; idempotent: boolean }>();
  // The arguments exactly as the model streamed them, before parsing.
  const rawInputs = new Map<string, string>();
  // Tool calls the SDK couldn't parse or match to a tool.
  const invalidCalls = new Set<string>();
  let stepStarted = Date.now();
  let stepIndex = 0;
  // What the current model step has produced so far (for the inspector).
  let stepOutput: { text: string; reasoning: string; toolCalls: Array<{ id: string; name: string; input: unknown }> } = { text: "", reasoning: "", toolCalls: [] };
  // "Stop" at a breakpoint ends the run like the Stop button.
  const stopper = new AbortController();
  const watchdog = new ModelWatchdog(llm, signal ? AbortSignal.any([signal, stopper.signal]) : stopper.signal);
  const pause: Pause | undefined = options.debug
    ? async (hit, abortSignal) => {
        const decision = await options.debug!({ ...hit, runId }, abortSignal ?? watchdog.signal);
        if (decision?.action === "stop") {
          stopper.abort(new Error("Stopped at a breakpoint"));
          throw withErrorClass(new Error("Stopped at a breakpoint."), "cancelled");
        }
        return decision;
      }
    : undefined;

  try {
    // One stream part → what the chat and the inspector see. Also used for the tool calls of a fork, which Moka runs itself.
    const onPart = function* (part: any): Generator<ChatChunk> {
      switch (part.type) {
        case "text-delta":
          stepOutput.text += part.text;
          yield { type: "text", text: part.text };
          break;
        case "reasoning-delta":
          stepOutput.reasoning += part.text;
          yield { type: "reasoning", text: part.text };
          break;
        case "start-step":
          stepStarted = Date.now();
          stepIndex++;
          stepOutput = { text: "", reasoning: "", toolCalls: [] };
          bus.emit({
            kind: "llm.request",
            runId,
            title: `→ ${llm.model} · step ${stepIndex}`,
            data: {
              model: llm.model,
              provider: llm.provider,
              step: stepIndex,
              ...(system ? { system } : {}),
              messages: part.request?.messages,
              body: parseBody(part.request?.body),
              warnings: part.warnings,
            },
          });
          break;
        case "finish-step": {
          const usage = toUsage(part.usage);
          bus.emit({
            kind: "llm.response",
            runId,
            title: `← ${llm.model} · ${part.finishReason} · ${usage.totalTokens ?? "?"} tok`,
            durationMs: Date.now() - stepStarted,
            data: {
              finishReason: part.finishReason,
              usage,
              // What this step produced, so a trace reads request → reply.
              output: { ...(stepOutput.reasoning ? { reasoning: stepOutput.reasoning } : {}), ...(stepOutput.text ? { text: stepOutput.text } : {}), ...(stepOutput.toolCalls.length ? { toolCalls: stepOutput.toolCalls } : {}) },
              response: { id: part.response?.id, modelId: part.response?.modelId },
            },
          });
          yield { type: "step", usage, finishReason: part.finishReason };
          break;
        }
        case "tool-input-delta":
          rawInputs.set(part.id, (rawInputs.get(part.id) ?? "") + part.delta);
          break;
        case "tool-call": {
          stepOutput.toolCalls.push({ id: part.toolCallId, name: part.toolName, input: part.input });
          const binding: ToolBinding = bindings.get(part.toolName) ?? { source: "unknown", tool: part.toolName };
          toolStarts.set(part.toolCallId, Date.now());
          let duplicateOf: string | undefined;
          let lineage: ToolLineage | undefined;
          let note = "";
          let warn = false;
          const rawInput = rawInputs.get(part.toolCallId);
          rawInputs.delete(part.toolCallId);
          const invalid = (part as { invalid?: boolean }).invalid === true;
          if (invalid) invalidCalls.add(part.toolCallId);
          if (binding.serverId) {
            const fingerprint = toolFingerprint(binding.serverId, binding.tool, binding.schemaHash ?? "", part.input);
            let line = lineages.get(fingerprint);
            if (!line) lineages.set(fingerprint, (line = { id: part.toolCallId, fingerprint, attempts: 0 }));
            const previous = line.last;
            line.attempts++;
            const write = !binding.readOnly;
            const idempotent = binding.idempotent === true;
            attempts.set(part.toolCallId, { lineage: line, attempt: line.attempts, write, idempotent });
            lineage = { id: line.id, attempt: line.attempts, fingerprint };
            if (line.attempts > 1) {
              if (!write) note = ` · attempt ${line.attempts}`;
              // Repeating an idempotent write is safe: no duplicate warning.
              else if (idempotent) note = ` · attempt ${line.attempts} (idempotent)`;
              else if (previous === "unknown") {
                // The last attempt may or may not have written; this one might write it again.
                note = ` · retry after an unknown outcome (attempt ${line.attempts})`;
                warn = true;
                duplicateOf = line.id;
              } else if (previous === "error") note = ` · retry after an error (attempt ${line.attempts})`;
              else {
                // The earlier call succeeded (or is still running): this repeats a write.
                note = " · same call again";
                warn = true;
                duplicateOf = line.id;
              }
            }
          }
          bus.emit({
            kind: "tool.call",
            runId,
            title: `${binding.source} › ${binding.tool}${note}`,
            ...(warn ? { level: "warn" as const } : {}),
            data: {
              id: part.toolCallId,
              input: part.input,
              ...(rawInput !== undefined ? { rawInput } : {}),
              ...(invalid ? { invalid } : {}),
              ...(duplicateOf ? { duplicateOf } : {}),
              ...(lineage ? { lineage } : {}),
            },
          });
          yield {
            type: "tool-call",
            id: part.toolCallId,
            name: part.toolName,
            tool: binding.tool,
            source: binding.source,
            ...(binding.serverId ? { serverId: binding.serverId } : {}),
            input: part.input,
            ...(duplicateOf ? { duplicateOf } : {}),
            ...(lineage ? { lineage } : {}),
          };
          break;
        }
        case "tool-result": {
          if ((part as any).preliminary) break;
          const durationMs = elapsed(toolStarts, part.toolCallId);
          const at = attempts.get(part.toolCallId);
          attempts.delete(part.toolCallId);
          // A success after an attempt whose outcome is unknown: both may have written.
          const possibleDoubleWrite = !!(at?.write && !at.idempotent && at.lineage.unknown);
          if (at) at.lineage.last = "ok";
          bus.emit({
            kind: "tool.result",
            runId,
            title: `${bindings.get(part.toolName)?.tool ?? part.toolName} ✓${possibleDoubleWrite ? " · may have run twice (an earlier attempt's outcome is unknown)" : ""}`,
            ...(possibleDoubleWrite ? { level: "warn" as const } : {}),
            durationMs,
            data: { id: part.toolCallId, output: part.output, ...lineageData(at), ...(possibleDoubleWrite ? { possibleDoubleWrite } : {}) },
          });
          const extra = sideChannel.get(part.toolCallId);
          sideChannel.delete(part.toolCallId);
          yield {
            type: "tool-result",
            id: part.toolCallId,
            output: part.output,
            isError: false,
            durationMs,
            ui: extra?.ui,
            raw: extra?.raw,
            ...(possibleDoubleWrite ? { possibleDoubleWrite } : {}),
            ...breakpointEdits(extra),
          };
          break;
        }
        case "tool-error": {
          const durationMs = elapsed(toolStarts, part.toolCallId);
          const message = errorMessage(part.error);
          const invalid = invalidCalls.delete(part.toolCallId);
          const errorClass = signal?.aborted ? "cancelled" : invalid && !bindings.has(part.toolName) && !(part.toolName in tools) ? "unknown-tool" : invalid ? "input" : errorClassOf(part.error);
          const at = attempts.get(part.toolCallId);
          attempts.delete(part.toolCallId);
          const outcomeUnknown = !!at?.write && isOutcomeUnknown(part.error, errorClass);
          if (at) {
            at.lineage.last = outcomeUnknown ? "unknown" : "error";
            if (outcomeUnknown) at.lineage.unknown = true;
          }
          const tool = bindings.get(part.toolName)?.tool ?? part.toolName;
          bus.emit({
            kind: "tool.error",
            runId,
            level: "error",
            title: outcomeUnknown ? `${tool} ✗ ${errorClass} · outcome unknown (the write may have happened)` : `${tool} ✗ ${message.slice(0, 80)}`,
            durationMs,
            data: { id: part.toolCallId, error: message, errorClass, ...lineageData(at), ...(outcomeUnknown ? { outcomeUnknown } : {}) },
          });
          const extra = sideChannel.get(part.toolCallId);
          sideChannel.delete(part.toolCallId);
          yield {
            type: "tool-result",
            id: part.toolCallId,
            output: message,
            isError: true,
            durationMs,
            ui: extra?.ui,
            raw: extra?.raw,
            errorClass,
            ...(outcomeUnknown ? { outcomeUnknown } : {}),
            ...breakpointEdits(extra),
          };
          break;
        }
        case "error":
          throw part.error;
        // Stopped (the Stop button, or Stop at a breakpoint): end the run as stopped, not finished.
        case "abort":
          throw new Error("aborted");
        default:
          break;
      }
    };

    // A fork whose last step's tool calls have no results yet (their arguments were edited): run them first, like the model's own calls.
    let messages = options.messages;
    let resultMessage: ModelMessage | undefined;
    const pending = pendingToolCalls(messages);
    if (pending) {
      const done: any[] = [];
      for (const call of pending.calls) {
        yield* onPart({ type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: call.input });
        const tool = tools[call.toolName] as { execute?: (input: unknown, options: any) => Promise<unknown> } | undefined;
        try {
          if (!tool?.execute) throw withErrorClass(new Error(`Tool ${call.toolName} is not available in this workspace.`), "unknown-tool");
          const output = await tool.execute(call.input, { toolCallId: call.toolCallId, messages, abortSignal: watchdog.signal });
          yield* onPart({ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, input: call.input, output });
          done.push({ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output: typeof output === "string" ? { type: "text", value: output } : { type: "json", value: output ?? null } });
        } catch (error) {
          yield* onPart({ type: "tool-error", toolCallId: call.toolCallId, toolName: call.toolName, input: call.input, error });
          done.push({ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output: { type: "error-text", value: errorMessage(error) } });
        }
      }
      // Results go in the step's tool message, in the order the model made the calls.
      const order = pending.order;
      const merged = [...(pending.existing?.content ?? []), ...done].sort((a: any, b: any) => order.indexOf(a.toolCallId) - order.indexOf(b.toolCallId));
      resultMessage = { role: "tool", content: merged } as ModelMessage;
      messages = [...(pending.existing ? messages.slice(0, -1) : messages), resultMessage];
    }

    // Check that the prompt fits before sending it: a prompt too big fails, or (Ollama) is cut without a word.
    const contextWindow = await resolveContextWindow(llm, options.env);
    if (contextWindow) {
      const size = promptSize(system, tools, bindings, messages);
      const input = size.system + size.tools.reduce((n, t) => n + t.tokens, 0) + size.conversation;
      const fit = contextFit(input, contextWindow.tokens, llm.maxOutputTokens);
      if (fit === "over") {
        const message = explainContextOverflow(llm, size, undefined, contextWindow);
        bus.emit({ kind: "run.error", runId, level: "error", title: message, durationMs: Date.now() - started, data: { input, contextWindow } });
        yield { type: "error", message, errorKind: "context-overflow" };
        return;
      }
      if (fit === "tight")
        bus.emit({
          kind: "log",
          runId,
          level: "warn",
          title: `The prompt (≈${input.toLocaleString("en-US")} tokens) leaves little room for the reply in ${llm.name}'s ${contextWindow.tokens.toLocaleString("en-US")}-token context window (${CONTEXT_WINDOW_SOURCE[contextWindow.source]})`,
          data: { input, contextWindow, maxOutputTokens: llm.maxOutputTokens },
        });
    }

    const result = streamText({
      model: createModel(llm, options.env),
      system: system || undefined,
      messages: adaptAttachments(messages, llm.provider),
      tools: Object.keys(tools).length ? tools : undefined,
      stopWhen: stepCountIs(workspace.maxSteps ?? 12),
      temperature: llm.temperature,
      maxOutputTokens: llm.maxOutputTokens,
      // Ask for the model's reasoning so the chat can show how it got there.
      ...reasoningOptions(llm),
      // Breakpoints before a model step: see what it's about to be sent, or switch model for it.
      ...(pause
        ? {
            prepareStep: async ({ stepNumber, messages: sending }: { stepNumber: number; messages: ModelMessage[] }) => {
              watchdog.hold();
              try {
                const decision = await pause({ phase: "model-step", step: stepNumber + 1, model: llm.model, messages: sending });
                const next = decision?.llmId && decision.llmId !== llm.id ? options.pickModel?.(decision.llmId) : undefined;
                if (next) bus.emit({ kind: "log", runId, title: `Step ${stepNumber + 1} runs on ${next.name} (${next.model}), chosen at a breakpoint` });
                return next ? { model: createModel(next, options.env) } : undefined;
              } finally {
                watchdog.resume();
              }
            },
          }
        : {}),
      // The inspector shows what each step sent: the messages, and the exact request body.
      include: { requestBody: true, requestMessages: true },
      // A gateway that never answers (or stops halfway) ends the run with an error instead of hanging.
      abortSignal: watchdog.signal,
      maxRetries: 1,
      // A call to `order_coffee` or `default_api.order_coffee` means `moka-demo__order_coffee` when nothing else fits.
      repairToolCall: async ({ toolCall, tools: available, error }) => {
        if (!NoSuchToolError.isInstance(error)) return null;
        const name = repairToolName(toolCall.toolName, Object.keys(available));
        if (!name || name === toolCall.toolName) return null;
        bus.emit({ kind: "log", runId, level: "warn", title: `The model called "${toolCall.toolName}"; Moka ran "${name}", the only tool with that name`, data: { id: toolCall.toolCallId, called: toolCall.toolName, ran: name } });
        return { ...toolCall, toolName: name };
      },
    });

    for await (const part of result.fullStream) {
      watchdog.saw(part.type);
      yield* onPart(part);
    }

    const [usage, responseMessages] = await Promise.all([result.totalUsage, result.responseMessages]);
    const durationMs = Date.now() - started;
    bus.emit({ kind: "run.finish", runId, title: `Run finished · ${usage.totalTokens ?? "?"} tokens`, durationMs, data: toUsage(usage) });
    // A fork's tool results replace the tool message it sent (or follow its last message).
    const produced = [...(resultMessage ? [resultMessage] : []), ...(responseMessages as ModelMessage[])];
    yield { type: "finish", usage: toUsage(usage), durationMs, messages: produced, ...(pending?.existing ? { replacesLast: true } : {}) };
  } catch (error) {
    let message = signal?.aborted ? "Stopped" : stopper.signal.aborted ? "Stopped at a breakpoint" : watchdog.timedOut ? watchdog.message() : describeError(error);
    // A prompt too big for the model: say what took the room and how to make it fit.
    const overflow = !signal?.aborted && !stopper.signal.aborted && isContextOverflow(message);
    if (overflow) {
      // Ask again: the model may have been reloaded with another context since.
      clearContextWindowCache();
      message = explainContextOverflow(llm, promptSize(system, tools, bindings, options.messages), message, await resolveContextWindow(llm, options.env));
    }
    bus.emit({ kind: "run.error", runId, level: "error", title: message, durationMs: Date.now() - started, data: serialiseError(error) });
    yield { type: "error", message, ...(overflow ? { errorKind: "context-overflow" as const } : {}) };
  } finally {
    watchdog.stop();
  }
}

function mcpToolToAiTool(mcpTool: McpTool, server: McpServerConfig, options: RunAgentOptions, sideChannel: Map<string, ToolSideChannel>, pause: Pause) {
  const appUri = toolUiResourceUri(mcpTool);
  return dynamicTool({
    description: mcpTool.description ?? mcpTool.title ?? mcpTool.name,
    inputSchema: jsonSchema(normaliseSchema(mcpTool.inputSchema) as any),
    execute: async (input: any, { abortSignal, toolCallId }) => {
      const mode = options.toolMode ?? "run";
      if (mode === "none" || (mode === "read-only" && mcpTool.annotations?.readOnlyHint !== true)) {
        options.bus.emit({ kind: "log", runId: options.runId, serverId: server.id, title: `${mcpTool.name} not run (test run, ${mode === "none" ? "no tools run" : "only read-only tools run"})`, data: { tool: mcpTool.name, input } });
        return `[Test run: ${mcpTool.name} was not executed, so there is no real result. Assume it succeeded and continue.]`;
      }
      const where = { serverId: server.id, serverName: server.name, tool: mcpTool.name, toolCallId };
      const before = await pause({ phase: "before-tool", ...where, input }, abortSignal);
      if (before?.action === "skip") return `[Skipped at a breakpoint: ${mcpTool.name} did not run, so there is no result. Continue without it.]`;
      if (before?.action === "fail") throw withErrorClass(new Error(before.message || `${mcpTool.name} failed (set at a breakpoint).`), "tool");
      if (before?.input !== undefined) {
        input = before.input;
        sideChannel.set(toolCallId, { ...sideChannel.get(toolCallId), edited: { input } });
      }
      const edited = (result: boolean) => sideChannel.set(toolCallId, { ...sideChannel.get(toolCallId), edited: { ...sideChannel.get(toolCallId)?.edited, result } });
      if (options.authorizeTool) {
        const allowed = await options.authorizeTool({ runId: options.runId, toolCallId, server, tool: mcpTool, input, signal: abortSignal });
        if (!allowed) throw withErrorClass(new Error("The user declined to run this tool. Ask them how to proceed instead of retrying."), "declined");
      }
      let result: Awaited<ReturnType<McpManager["callTool"]>>;
      try {
        result = await options.mcp.callTool(server.id, mcpTool.name, input ?? {}, { signal: abortSignal, runId: options.runId, callId: toolCallId });
      } catch (error) {
        // Tell the model when a write may have happened anyway, so it checks instead of assuming it failed.
        const errorClass = errorClassOf(error);
        if (mcpTool.annotations?.readOnlyHint !== true && errorClass !== "cancelled" && isOutcomeUnknown(error, errorClass) && error instanceof Error) {
          error.message +=
            errorClass === "timeout"
              ? "\n\nThe tool may have run anyway. Check whether it did before retrying."
              : "\n\nThe request reached the server, but the connection broke before it answered, so the tool may have run. Check whether it did before retrying.";
        }
        // At an error breakpoint, a result typed by the user stands in for the error.
        const onError = await pause({ phase: "error", ...where, input, error: errorMessage(error) }, abortSignal);
        if (onError?.output !== undefined) {
          edited(true);
          return onError.output;
        }
        throw error;
      }
      let ui: UiDescriptor | undefined = appUri ? { kind: "mcp-app", serverId: server.id, resourceUri: appUri } : detectResultUi(server.id, result);
      if (ui?.kind === "a2ui") ui = { kind: "a2ui", messages: await expandServerUi(ui.messages, server.id, options) };
      sideChannel.set(toolCallId, { ...sideChannel.get(toolCallId), ui, raw: { content: result.content, structuredContent: result.structuredContent, isError: result.isError } });
      const text = mcpContentToText(result);
      if (result.isError) {
        const onError = await pause({ phase: "error", ...where, input, error: text || "Tool reported an error" }, abortSignal);
        if (onError?.output !== undefined) {
          edited(true);
          return onError.output;
        }
        throw withErrorClass(new Error(text || "Tool reported an error"), "tool");
      }
      const after = await pause({ phase: "after-tool", ...where, input, output: text }, abortSignal);
      if (after?.action === "fail") throw withErrorClass(new Error(after.message || `${mcpTool.name} failed (set at a breakpoint).`), "tool");
      if (after?.output !== undefined && after.output !== text) edited(true);
      return after?.output ?? text;
    },
  });
}

/**
 * Tool calls in the last step of `messages` that have no result yet: the
 * history ends with an assistant message with tool calls, or with its tool
 * message missing some results. That's a fork with edited arguments.
 */
export function pendingToolCalls(messages: ModelMessage[]): { calls: Array<{ toolCallId: string; toolName: string; input: unknown }>; order: string[]; existing?: { content: unknown[] } } | undefined {
  const last = messages.at(-1) as any;
  const assistant = (last?.role === "tool" ? messages.at(-2) : last) as any;
  if (assistant?.role !== "assistant" || !Array.isArray(assistant.content)) return undefined;
  const calls = assistant.content.filter((p: any) => p?.type === "tool-call" && !p.providerExecuted);
  if (!calls.length) return undefined;
  const existing = last?.role === "tool" && Array.isArray(last.content) ? { content: last.content as unknown[] } : undefined;
  const answered = new Set((existing?.content ?? []).map((p: any) => p?.toolCallId));
  const open = calls.filter((c: any) => !answered.has(c.toolCallId));
  if (!open.length) return undefined;
  return { calls: open.map((c: any) => ({ toolCallId: c.toolCallId, toolName: c.toolName, input: c.input })), order: calls.map((c: any) => c.toolCallId), ...(existing ? { existing } : {}) };
}

/** What was changed at a breakpoint, for the chat: the arguments a tool ran with, or a result typed in. */
function breakpointEdits(extra: ToolSideChannel | undefined): { input?: unknown; edited?: "arguments" | "result" } {
  if (!extra?.edited) return {};
  return { ...(extra.edited.input !== undefined ? { input: extra.edited.input } : {}), edited: extra.edited.result ? "result" : "arguments" };
}

/** Roughly what a request carried, by part, for explaining a prompt that doesn't fit. */
function promptSize(system: string, tools: ToolSet, bindings: Map<string, ToolBinding>, messages: ModelMessage[]): PromptSize {
  const bySource = new Map<string, { source: string; count: number; tokens: number }>();
  for (const [key, tool] of Object.entries(tools)) {
    const source = bindings.get(key)?.source ?? "Moka";
    const schema = (tool as { inputSchema?: { jsonSchema?: unknown } }).inputSchema?.jsonSchema ?? {};
    const entry = bySource.get(source) ?? { source, count: 0, tokens: 0 };
    entry.count++;
    entry.tokens += toolTokens(key, (tool as { description?: string }).description ?? "", schema);
    bySource.set(source, entry);
  }
  return { system: estimateTokens(system), tools: [...bySource.values()], conversation: estimateTokens(JSON.stringify(messages)) };
}

/** A request body as JSON when it is JSON text (most providers), else as it came. */
function parseBody(body: unknown): unknown {
  if (typeof body !== "string") return body;
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

function lineageData(at: { lineage: Lineage; attempt: number } | undefined): { lineage?: ToolLineage } {
  return at ? { lineage: { id: at.lineage.id, attempt: at.attempt, fingerprint: at.lineage.fingerprint } } : {};
}

function elapsed(starts: Map<string, number>, id: string): number | undefined {
  const start = starts.get(id);
  starts.delete(id);
  return start ? Date.now() - start : undefined;
}

function toUsage(usage: any): Usage {
  return {
    inputTokens: usage?.inputTokens,
    outputTokens: usage?.outputTokens,
    totalTokens: usage?.totalTokens ?? ((usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0) || undefined),
  };
}

export function describeError(error: unknown): string {
  const e = error as any;
  const status = e?.statusCode ? `${e.statusCode} ` : "";
  let detail = errorMessage(error);
  if (e?.responseBody) {
    try {
      const body = JSON.parse(e.responseBody);
      detail = body?.error?.message ?? body?.message ?? detail;
    } catch {
      // keep original
    }
  }
  return `${status}${detail}`.trim();
}

function serialiseError(error: unknown): unknown {
  const e = error as any;
  if (!(error instanceof Error)) return error;
  return { name: e.name, message: e.message, statusCode: e.statusCode, url: e.url, responseBody: e.responseBody };
}

const serverCatalogs = new Map<string, { at: number; catalog?: LoadedCatalog }>();

/**
 * Expand custom components in A2UI returned by an MCP tool. Catalogs come from
 * Moka's config, or from the server itself when a surface's catalogId is a
 * resource URI it serves (e.g. `catalog://my-server/v1`).
 */
export async function expandServerUi(
  messages: Record<string, any>[],
  serverId: string,
  options: { mcp: McpManager; catalogs?: LoadedCatalog[] },
): Promise<Record<string, any>[]> {
  const catalogs = [STANDARD_CATALOG, ...(options.catalogs ?? []).filter((c) => !c.error)];
  for (const catalogId of surfaceCatalogIds(messages)) {
    if (catalogs.some((c) => c.catalogId === catalogId || c.id === catalogId) || /^https?:/.test(catalogId)) continue;
    const key = `${serverId}\u0000${catalogId}`;
    let entry = serverCatalogs.get(key);
    if (!entry || Date.now() - entry.at > 60_000) {
      entry = { at: Date.now() };
      try {
        const result: any = await options.mcp.readResource(serverId, catalogId);
        const text = result?.contents?.find((c: any) => typeof c.text === "string")?.text;
        if (text) entry.catalog = { ...parseCatalog(JSON.parse(text), { id: catalogId }), id: catalogId, source: "mcp" };
      } catch {
        // not a resource on this server: leave components as-is
      }
      serverCatalogs.set(key, entry);
    }
    if (entry.catalog) catalogs.push(entry.catalog);
  }
  return catalogs.length > 1 ? expandMessages(messages, new ComponentRegistry(catalogs)) : messages;
}
