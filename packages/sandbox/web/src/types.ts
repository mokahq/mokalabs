export type ProviderKind = "openai" | "anthropic" | "google" | "azure" | "ollama" | "openai-compatible";

export interface LlmProfile {
  id: string;
  name: string;
  provider: ProviderKind;
  model: string;
  apiKey?: string;
  baseURL?: string;
  headers?: Record<string, string>;
  resourceName?: string;
  apiVersion?: string;
  useChatApi?: boolean;
  stream?: boolean;
  temperature?: number;
  maxOutputTokens?: number;
  /** Tokens the model reads and writes per request; detected when unset. */
  contextWindow?: number;
  timeoutMs?: number;
  providerOptions?: Record<string, unknown>;
  /** Show the model's reasoning: auto (default), off, or an effort level. */
  reasoning?: "auto" | "off" | "low" | "medium" | "high";
  /** What the model is for; detected from its name when unset (Whisper and co. are transcription). */
  kind?: "chat" | "transcription";
}

/** How much say you have over a model's thinking (see reasoningControl in core). */
export type ReasoningControl = "levels" | "toggle" | "always";

export interface ModelCapabilities {
  kind: "chat" | "transcription";
  reasoning?: ReasoningControl;
}

export type AgentProtocol = "a2a" | "ag-ui" | "langgraph" | "hermes" | "openai-agent";

export interface AgentConfig {
  id: string;
  name: string;
  protocol: AgentProtocol;
  url: string;
  headers?: Record<string, string>;
  apiKey?: string;
  shareTools?: boolean;
  /** LangGraph */
  assistantId?: string;
  config?: Record<string, unknown>;
  inputKey?: string;
  interruptBefore?: string[];
  interruptAfter?: string[];
  /** Hermes / OpenAI agent */
  model?: string;
}

export interface McpServerConfig {
  id: string;
  name: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  disabledTools?: string[];
  timeoutMs?: number;
  toolTimeoutMs?: number;
  resetTimeoutOnProgress?: boolean;
  maxTotalTimeoutMs?: number;
  approval?: { default?: ApprovalMode; tools?: Record<string, ApprovalMode> };
  oauth?: boolean | { clientId?: string; clientSecret?: string; scopes?: string[] };
  sampling?: "ask" | "auto" | "deny";
  /** Better wording for tools, applied on Moka's side (Improve writes these). */
  toolOverrides?: Record<string, ToolOverride>;
  /** MCP revision: auto (2026-07-28 if the server has it, else 2025), 2025 or 2026. */
  protocol?: "auto" | "2025" | "2026";
  /** Write this server's traffic to ~/.moka/recordings, to replay it with moka:mock. */
  record?: boolean;
  /** Delays and failures injected into tool calls on Moka's side. */
  faults?: Faults;
}

export type FaultKind = "error" | "tool-error" | "hang" | "crash" | "malformed";

export interface FaultRule {
  tools?: string[];
  rate?: number;
  delayMs?: number | [number, number];
  fail?: FaultKind;
}

export interface Faults {
  enabled?: boolean;
  seed?: number;
  rules: FaultRule[];
}

/** A file written by a server with `record: true`. */
export interface RecordingFile {
  server: string;
  name: string;
  file: string;
  size: number;
  at: number;
}

export interface ToolOverride {
  description?: string;
  params?: Record<string, { description?: string; examples?: unknown[] }>;
}

export type ApprovalMode = "auto" | "ask";

export interface SurfaceTheme {
  primaryColor?: string;
  font?: string;
  radius?: number;
  density?: "compact" | "comfortable";
  agentDisplayName?: string;
  iconUrl?: string;
}

export interface GenerativeUiConfig {
  enabled?: boolean;
  toolName?: string;
  description?: string;
  instructions?: string;
  standard?: boolean;
  catalogIds?: string[];
  allow?: string[];
  deny?: string[];
  theme?: SurfaceTheme;
  examples?: boolean;
  repair?: boolean;
}

export interface CatalogConfig {
  id: string;
  name?: string;
  path?: string;
  url?: string;
  catalog?: Record<string, unknown>;
}

export interface CatalogComponent {
  description?: string;
  props?: Record<string, JsonSchema>;
  required?: string[];
  template?: Array<Record<string, any>>;
  html?: string;
  csp?: { resourceDomains?: string[]; connectDomains?: string[] };
  height?: number;
  example?: Record<string, unknown>;
  builtin?: boolean;
}

export interface LoadedCatalog {
  id: string;
  catalogId: string;
  name: string;
  description?: string;
  version?: string;
  instructions?: string;
  theme?: SurfaceTheme;
  components: Record<string, CatalogComponent>;
  examples?: Array<{ title?: string; prompt?: string; components: Array<Record<string, any>>; data?: Record<string, unknown> }>;
  source: "builtin" | "file" | "url" | "inline" | "mcp";
  path?: string;
  error?: string;
}

export type Interaction = { id: string; createdAt: number } & (
  | { kind: "tool-approval"; runId?: string; toolCallId: string; serverId: string; serverName: string; tool: string; input: unknown; annotations?: Record<string, unknown> }
  | { kind: "elicitation"; serverId: string; serverName: string; message: string; mode: "form" | "url"; requestedSchema?: JsonSchema; url?: string }
  | { kind: "sampling"; serverId: string; serverName: string; messages: unknown[]; systemPrompt?: string; maxTokens?: number; modelHint?: string }
  | ({ kind: "breakpoint"; breakpointId?: string } & BreakpointHit)
);

export type BreakpointPhase = "before-tool" | "after-tool" | "error" | "model-step";

/** Where a run is paused. */
export interface BreakpointHit {
  phase: BreakpointPhase;
  runId: string;
  serverId?: string;
  serverName?: string;
  tool?: string;
  toolCallId?: string;
  input?: unknown;
  output?: string;
  error?: string;
  step?: number;
  model?: string;
  messages?: unknown[];
}

export interface Breakpoint {
  id: string;
  on: BreakpointPhase;
  /** Tool name or `server/tool`; empty: every tool. */
  tool?: string;
  when?: { arg: string; op: "eq" | "ne" | "contains" | "gt" | "lt" | "exists"; value?: unknown };
  enabled?: boolean;
}

export interface SkillConfig {
  id: string;
  path?: string;
  content?: string;
  name?: string;
  description?: string;
}

export interface Workspace {
  id: string;
  name: string;
  llmId?: string;
  agentId?: string;
  mcpServerIds: string[];
  skillIds: string[];
  systemPrompt?: string;
  starterPrompts?: string[];
  maxSteps?: number;
  generativeUi?: boolean | GenerativeUiConfig;
  requireApproval?: boolean;
  tests?: ToolTest[];
  /** Where chats pause (Breakpoints panel in the inspector). */
  breakpoints?: Breakpoint[];
  /** `false`: keep the breakpoints but don't stop at them. */
  breakpointsActive?: boolean;
}

export interface MokaConfig {
  version: 1;
  activeWorkspaceId?: string;
  llms: LlmProfile[];
  mcpServers: McpServerConfig[];
  skills: SkillConfig[];
  agents: AgentConfig[];
  catalogs: CatalogConfig[];
  workspaces: Workspace[];
  ui?: { starLink?: boolean; animations?: boolean; branding?: boolean };
  /** Built-in web search (the Search button in the chat input). */
  webSearch?: WebSearchConfig;
}

export type WebSearchProvider = "duckduckgo" | "brave" | "tavily" | "searxng";

export interface WebSearchConfig {
  provider?: WebSearchProvider;
  apiKey?: string;
  url?: string;
  maxResults?: number;
}

export interface ProviderPreset {
  id: string;
  label: string;
  provider: ProviderKind;
  baseURL?: string;
  envKey?: string;
  defaultModel: string;
  docsUrl?: string;
  needsKey: boolean;
}

export type UiDescriptor =
  | { kind: "mcp-app"; serverId: string; resourceUri: string }
  | { kind: "mcp-ui"; serverId: string; uri: string; mimeType: string; html?: string; url?: string }
  | { kind: "a2ui"; messages: Array<Record<string, any>> };

export interface RawToolResult {
  content?: unknown[];
  structuredContent?: unknown;
  isError?: boolean;
}

export interface McpTool {
  _meta?: Record<string, any>;
  name: string;
  title?: string;
  description?: string;
  inputSchema: JsonSchema;
  annotations?: Record<string, unknown>;
}

export interface McpServerState {
  id: string;
  name: string;
  /** `disconnected`: it was connected, then the server closed the connection (exited or crashed). */
  status: "idle" | "connecting" | "connected" | "disconnected" | "error" | "auth";
  error?: string;
  authUrl?: string;
  oauth?: { signedIn: boolean };
  serverInfo?: { name?: string; version?: string };
  instructions?: string;
  tools: McpTool[];
  prompts: Array<{ name: string; description?: string; arguments?: Array<{ name: string; description?: string; required?: boolean }> }>;
  resources: Array<{ uri: string; name?: string; title?: string; description?: string; mimeType?: string }>;
  resourceTemplates?: Array<{ uriTemplate: string; name?: string; title?: string; description?: string; mimeType?: string }>;
  canSubscribe?: boolean;
  subscriptions?: string[];
  stderr: string[];
  /** HTTP/SSE servers: the latest exchange with the endpoint, secret values masked. */
  http?: HttpExchange;
  /** The negotiated MCP revision; `modern` is 2026-07-28 and later. */
  protocol?: { version?: string; era: "modern" | "legacy" };
}

export interface HttpExchange {
  method: string;
  url: string;
  at: number;
  durationMs?: number;
  status?: number;
  error?: string;
  requestHeaders: Record<string, string>;
  responseHeaders?: Record<string, string>;
  /** Lower-cased names of headers that came from the server's config. */
  configured: string[];
}

export interface LoadedSkill {
  id: string;
  name: string;
  description: string;
  body?: string;
  dir?: string;
  files: string[];
  error?: string;
}

export interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  description?: string;
  enum?: unknown[];
  default?: unknown;
  items?: JsonSchema;
  title?: string;
  minimum?: number;
  maximum?: number;
  anyOf?: JsonSchema[];
  [key: string]: unknown;
}

export interface MokaEvent {
  id: string;
  ts: number;
  kind: string;
  title: string;
  runId?: string;
  serverId?: string;
  durationMs?: number;
  direction?: "in" | "out";
  level?: "info" | "warn" | "error";
  /** JSON-RPC correlation: responses, cancellations and "no response" markers point at their request. */
  rpc?: {
    id: string;
    method?: string;
    pairId?: string;
    reason?: string;
    outcome?: "ok" | "error" | "cancelled" | "late" | "unanswered";
    /** For tools/call: the tool call (`tool.call` data.id) this message belongs to. */
    callId?: string;
    /** MCP 2026-07-28: what an `input_required` result asks for. */
    inputRequired?: Array<{ key: string; method: string }>;
    /** MCP 2026-07-28: the round of a request retried with the client's answers (2 = first retry). */
    round?: number;
  };
  /** Parent event, e.g. the AG-UI step (graph node) that emitted this one. */
  parentId?: string;
  data?: unknown;
}

/** Attempts of the same MCP tool call (same server, tool, schema and arguments) in a run share a lineage. */
export interface ToolLineage {
  /** Tool call id of the first attempt. */
  id: string;
  attempt: number;
  fingerprint: string;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export type ChatChunk =
  | { type: "start"; runId: string; model: string; profileId: string; tools: number }
  | { type: "text"; text: string; stepId?: string }
  | { type: "reasoning"; text: string; stepId?: string }
  | { type: "tool-call"; id: string; name: string; tool: string; source: string; serverId?: string; input: unknown; duplicateOf?: string; lineage?: ToolLineage; stepId?: string }
  | { type: "agent-step"; phase: "start" | "end"; id: string; parentId?: string; name: string; kind: AgentStepKind; path?: string[]; durationMs?: number; error?: string }
  | { type: "interrupt"; id: string; title: string; value: unknown; status: "answered" | "cancelled" | "pending"; answer?: unknown; stepId?: string; kind?: "steer" }
  | { type: "agent-state"; values: unknown; stepId?: string; full?: boolean }
  | { type: "checkpoint"; id: string; parentId?: string; step?: number; next?: string[] }
  | {
      type: "tool-result";
      id: string;
      output: unknown;
      isError: boolean;
      durationMs?: number;
      ui?: UiDescriptor;
      raw?: RawToolResult;
      errorClass?: string;
      outcomeUnknown?: boolean;
      possibleDoubleWrite?: boolean;
      /** Changed at a breakpoint. */
      edited?: "arguments" | "result";
      input?: unknown;
    }
  | { type: "step"; usage: Usage; finishReason: string }
  | { type: "finish"; usage: Usage; durationMs: number; messages: unknown[]; replacesLast?: boolean }
  | { type: "error"; message: string; errorKind?: "context-overflow" };

/** A file, image or MCP resource the user attached to a message. */
export interface Attachment {
  id: string;
  name: string;
  mediaType: string;
  size: number;
  kind: "image" | "file" | "text" | "resource";
  /** data: URL for images and binary files. */
  dataUrl?: string;
  /** Inline text for text files and MCP resources. */
  text?: string;
  /** MCP resource origin. */
  uri?: string;
  serverId?: string;
}

/** A remote agent's step: a graph node, a crew agent or task, a subagent. */
export type AgentStepKind = "node" | "agent" | "task" | "flow" | "subagent" | "step";

export interface AgentStepRef {
  id: string;
  name: string;
  kind: AgentStepKind;
  path?: string[];
}

export interface AgentStepRecord extends AgentStepRef {
  parentId?: string;
  durationMs?: number;
  error?: string;
}

export type Part =
  /** `step`: the agent step that wrote it (remote agents). */
  | { type: "text"; text: string; edited?: boolean; step?: AgentStepRef }
  /** A remote agent paused for the user, and what they answered. */
  | { type: "interrupt"; id: string; title: string; value: unknown; status: "answered" | "cancelled" | "pending"; answer?: unknown; step?: AgentStepRef; kind?: "steer" }
  | { type: "attachment"; attachment: Omit<Attachment, "text"> & { text?: undefined } }
  /** `ms`: how long the model thought, once it moved on. */
  | { type: "reasoning"; text: string; ms?: number; step?: AgentStepRef }
  | {
      type: "tool";
      id: string;
      name: string;
      tool: string;
      source: string;
      serverId?: string;
      input: unknown;
      output?: unknown;
      isError?: boolean;
      durationMs?: number;
      status: "running" | "done" | "error";
      /** Same tool and arguments as an earlier call in this turn, for a tool that may write. */
      duplicateOf?: string;
      lineage?: ToolLineage;
      /** Why it failed: timeout, cancelled, transport, protocol, tool, declined, input, other. */
      errorClass?: string;
      /** A tool that may write failed so that nobody knows whether the write happened. */
      outcomeUnknown?: boolean;
      /** Succeeded after an attempt with an unknown outcome: the write may have happened twice. */
      possibleDoubleWrite?: boolean;
      ui?: UiDescriptor;
      raw?: RawToolResult;
      /** Time-travel: this result or these arguments were changed by hand in a fork. */
      edited?: "result" | "arguments";
      step?: AgentStepRef;
    };

/** Time-travel: where a fork branches off a turn, and what was changed there. */
export interface ForkMeta {
  /** 1-based step of the turn the fork starts at. */
  step: number;
  edit: "result" | "arguments" | "reply" | "model" | "retry";
  tool?: string;
  label: string;
  /** The run it was forked from. */
  runId?: string;
}

/** One branch of a turn: its reply, the turn's model messages, and the conversation after it. */
export interface Branch {
  label: string;
  fork?: ForkMeta;
  message: UiMessage;
  turnModel: unknown[];
  tail: UiMessage[];
  tailModel: unknown[];
}

/** A server session recorded by @mokalabs/proxy (another client, such as GitHub Copilot, and one server). */
export interface ProxySession {
  id: string;
  serverId: string;
  client: string;
  clientInfo?: { name?: string; version?: string };
  protocolVersion?: string;
  name: string;
  command: string;
  args: string[];
  cwd: string;
  pid: number;
  startedAt: number;
  lastAt: number;
  endedAt?: number;
  exitCode?: number | null;
  live: boolean;
  requests: number;
  errors: number;
  timeouts: number;
}

export interface UiMessage {
  id: string;
  role: "user" | "assistant";
  parts: Part[];
  meta?: {
    model?: string;
    profileId?: string;
    runId?: string;
    usage?: Usage;
    durationMs?: number;
    steps?: number;
    error?: string;
    firstTokenMs?: number;
    /** User messages produced by a UI (A2UI button, MCP App ui/message). */
    via?: "a2ui" | "mcp-app" | "checkpoint";
    /** When a user message was sent (ms since epoch). */
    sentAt?: number;
    /** Time-travel: the first parts, up to here, are shared with the branch this one was forked from. */
    inherited?: number;
    /** The prompt didn't fit in the model's context window. */
    errorKind?: "context-overflow";
    /** Remote agents: every step of the run, in order. */
    agentSteps?: AgentStepRecord[];
    /** Remote agents: the agent's state after each step (latest last). */
    agentStates?: Array<{ stepId?: string; values: unknown; full?: boolean }>;
    /** LangGraph: the checkpoints this turn saved, to fork from. */
    checkpoints?: Array<{ id: string; parentId?: string; step?: number; next?: string[] }>;
  };
  /** Time-travel: how this branch was forked. */
  fork?: ForkMeta;
  /** Time-travel: every branch of this turn (the active one is `branch`). */
  branches?: Branch[];
  branch?: number;
}

export interface SessionData {
  messages: UiMessage[];
  modelMessages: unknown[];
}

export interface SessionSummary {
  id: string;
  title: string;
  workspaceId?: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
}

export interface Bootstrap {
  version: string;
  configPath: string;
  config: MokaConfig;
  presets: ProviderPreset[];
  env: Record<string, boolean>;
  mcp: McpServerState[];
  skills: LoadedSkill[];
  catalogs: LoadedCatalog[];
  interactions: Interaction[];
  /** By model id. */
  models?: Record<string, ModelCapabilities>;
}

/** What a workspace's model reads before every conversation, estimated in tokens (see contextBudget in core). */
export interface BudgetItem {
  kind: "system" | "skills" | "instructions" | "tool";
  name: string;
  source: string;
  serverId?: string;
  tokens: number;
  hidden?: boolean;
}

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

export interface ContextBudget {
  total: number;
  items: BudgetItem[];
  notConnected: Array<{ id: string; name: string; status: string }>;
  model?: { name: string; model: string; contextWindow?: ContextWindow; maxOutputTokens?: number };
}

/** The MCP security check (see security.ts in core). */
export interface SecurityFinding {
  id: string;
  severity: "high" | "medium" | "info";
  title: string;
  detail: string;
  where: string;
  evidence?: { before: string; match: string; after: string };
}

export interface ToolChange {
  tool: string;
  kind: "changed" | "added" | "removed";
  since?: number;
  before?: { description?: string; schema?: string };
  after?: { description?: string; schema?: string };
}

export interface ServerSecurity {
  serverId: string;
  name: string;
  findings: SecurityFinding[];
  changes: ToolChange[];
}

/** A tool test (see tests.ts in core). */
export interface ToolTest {
  id: string;
  name?: string;
  prompt: string;
  expectTools?: string[];
  forbidTools?: string[];
  expectArgs?: Record<string, Record<string, unknown>>;
  answerIncludes?: string[];
  /** What follows the prompt: more messages, and `{ resume }` answers to the agent's interrupts. */
  turns?: Array<string | { resume: unknown }>;
  expectSteps?: string[];
  forbidSteps?: string[];
  expectInterrupts?: number;
  expectState?: Record<string, unknown>;
}

export interface TestResult {
  testId: string;
  llmId: string;
  run: number;
  passed: boolean;
  reasons: string[];
  calls: Array<{ tool: string; server?: string; input: unknown }>;
  text: string;
  durationMs: number;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  error?: string;
  runId: string;
  /** Agents: the steps the run went through. */
  path?: string[];
  interrupts?: number;
}

/* ------------------------------------------------------------ Improve */

export type DiagnosisKind = "wrong-tool" | "missed-call" | "wrong-args" | "forbidden-call" | "answer" | "error";

export interface Diagnosis {
  kind: DiagnosisKind;
  tool?: string;
  testId: string;
  models: Array<{ llmId: string; failed: number; runs: number }>;
  detail: string;
}

export interface ProposedChange {
  serverId: string;
  tool: string;
  description?: string;
  params?: Record<string, { description?: string; examples?: unknown[] }>;
  reason: string;
}

export interface Proposal {
  id: string;
  summary: string;
  changes: ProposedChange[];
}

export interface VariantScore {
  variant: string;
  passed: number;
  total: number;
  holdoutPassed: number;
  holdoutTotal: number;
  perModel: Array<{ llmId: string; passed: number; total: number }>;
}

export interface ProposalVerdict extends VariantScore {
  accepted: boolean;
  notes: string[];
  regressions: string[];
  findings: SecurityFinding[];
  tokens: { before: number; after: number };
}

export type ImproveResult = TestResult & { variant: string; holdout: boolean };

export type ImproveEvent =
  | { type: "start"; improver: { id: string; name: string; model: string }; tests: number; models: string[]; runs: number; estimatedRuns: number }
  | { type: "phase"; phase: "baseline" | "diagnosis" | "holdout" | "proposals" | "verify" | "verdict" }
  | { type: "result"; result: ImproveResult }
  | { type: "diagnosis"; diagnosis: Diagnosis[] }
  | { type: "holdout"; tests: ToolTest[] }
  | { type: "proposals"; proposals: Proposal[] }
  | { type: "verdict"; baseline: VariantScore; verdicts: ProposalVerdict[]; winner?: string }
  | { type: "done"; message?: string }
  | { type: "error"; message: string };
