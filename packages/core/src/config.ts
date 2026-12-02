import { breakpointSchema } from "./breakpoints.js";
import { z } from "zod";

/**
 * Provider kinds Moka knows how to talk to natively. Everything else can be
 * reached through `openai-compatible` with a base URL.
 */
export const PROVIDER_KINDS = [
  "openai",
  "anthropic",
  "google",
  "azure",
  "ollama",
  "openai-compatible",
] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

const stringRecord = z.record(z.string(), z.string());

export const llmProfileSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  provider: z.enum(PROVIDER_KINDS),
  model: z.string().min(1),
  /** Literal key, or `env:VAR_NAME` / `${VAR_NAME}` to read from the environment. */
  apiKey: z.string().optional(),
  baseURL: z.string().optional(),
  headers: stringRecord.optional(),
  /** Azure only. */
  resourceName: z.string().optional(),
  apiVersion: z.string().optional(),
  /** OpenAI only: use the Chat Completions API instead of Responses. */
  useChatApi: z.boolean().optional(),
  /**
   * `false`: ask for the whole reply in one response instead of a stream. For
   * gateways that don't stream reliably; Moka still shows the reply as it would a stream.
   */
  stream: z.boolean().optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  /**
   * How many tokens the model reads and writes per request. Unset: Moka asks
   * LM Studio, Ollama or OpenRouter, or uses the published size of well-known
   * hosted models. Used to warn before a prompt won't fit and in the context budget.
   */
  contextWindow: z.number().int().positive().optional(),
  /**
   * How long to wait for the model before giving up with an error: for the
   * first part of each reply, and (capped at 2 minutes) for a pause in the
   * middle of one. Default 300000 (5 minutes).
   */
  timeoutMs: z.number().int().positive().optional(),
  /** Free-form provider options passed straight to the AI SDK. */
  providerOptions: z.record(z.string(), z.any()).optional(),
  /**
   * The model's reasoning ("thinking"), shown in the chat as it happens.
   * `auto` (default): ask for it where the model can think, at its usual
   * effort. `low` / `medium` / `high`: also set how hard it thinks. `off`:
   * ask the model not to think, as far as it allows (some always think a little).
   */
  reasoning: z.enum(["auto", "off", "low", "medium", "high"]).optional(),
  /**
   * What the model is for. Detected from its name when unset: Whisper, Parakeet
   * and other speech-to-text models are `transcription` (the chat then takes
   * audio files and returns their text); everything else is `chat`.
   */
  kind: z.enum(["chat", "transcription"]).optional(),
});
export type LlmProfile = z.infer<typeof llmProfileSchema>;

export const toolOverrideSchema = z.object({
  description: z.string().optional(),
  params: z.record(z.string(), z.object({ description: z.string().optional(), examples: z.array(z.unknown()).optional() })).optional(),
});
export type ToolOverride = z.infer<typeof toolOverrideSchema>;

export const FAULT_KINDS = ["error", "tool-error", "hang", "crash", "malformed"] as const;
export type FaultKind = (typeof FAULT_KINDS)[number];

/** One fault rule: which tool calls it applies to, how often, and what happens. */
export const faultRuleSchema = z.object({
  /** Tool names (default: every tool). */
  tools: z.array(z.string()).optional(),
  /** Share of matching calls hit, 0 to 1 (default 1). */
  rate: z.number().min(0).max(1).optional(),
  /** Delay before the call is sent: a fixed number of ms, or a [min, max] range. */
  delayMs: z.union([z.number().int().min(0), z.tuple([z.number().int().min(0), z.number().int().min(0)])]).optional(),
  /** Instead of a reply: a JSON-RPC error, an isError result, no reply, a closed connection, or a result that breaks the schema. */
  fail: z.enum(FAULT_KINDS).optional(),
});
export type FaultRule = z.infer<typeof faultRuleSchema>;

export const faultsSchema = z.object({
  /** Off without deleting the rules. */
  enabled: z.boolean().optional(),
  /** Same seed, same faults on every run. */
  seed: z.number().int().optional(),
  rules: z.array(faultRuleSchema),
});
export type Faults = z.infer<typeof faultsSchema>;

export const MCP_TRANSPORTS = ["stdio", "http", "sse"] as const;
export const MCP_APPROVAL_MODES = ["auto", "ask"] as const;
export type ApprovalMode = (typeof MCP_APPROVAL_MODES)[number];
export type McpTransport = (typeof MCP_TRANSPORTS)[number];

export const mcpServerSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  transport: z.enum(MCP_TRANSPORTS),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: stringRecord.optional(),
  cwd: z.string().optional(),
  url: z.string().optional(),
  headers: stringRecord.optional(),
  /** Tools hidden from the model (still callable from the tool runner). */
  disabledTools: z.array(z.string()).optional(),
  /**
   * Better wording for tools, applied on Moka's side (the server is
   * unchanged): a tool's description, and its parameters' descriptions and
   * examples. Written by Improve, or by hand.
   */
  toolOverrides: z.record(z.string(), z.lazy(() => toolOverrideSchema)).optional(),
  /** Write this server's JSON-RPC traffic to ~/.moka/recordings/<server id>/, to replay it later with `moka mock`. */
  record: z.boolean().optional(),
  /** Delays and failures injected into tool calls on Moka's side, to see how models and clients cope. */
  faults: z.lazy(() => faultsSchema).optional(),
  /** Connection timeout, and the tool-call timeout when `toolTimeoutMs` isn't set. */
  timeoutMs: z.number().int().positive().optional(),
  /** How long to wait for a tool call before giving up (default 120000, or `timeoutMs`). */
  toolTimeoutMs: z.number().int().positive().optional(),
  /** Progress notifications restart the tool timeout (default true). The MCP SDK's own default is false. */
  resetTimeoutOnProgress: z.boolean().optional(),
  /** Hard limit for a tool call even while progress keeps arriving. */
  maxTotalTimeoutMs: z.number().int().positive().optional(),
  /**
   * OAuth for http/sse servers. On by default when the server asks for it and
   * no Authorization header is set; `false` disables it, an object sets a
   * pre-registered client and scopes.
   */
  oauth: z
    .union([
      z.boolean(),
      z.object({ clientId: z.string().optional(), clientSecret: z.string().optional(), scopes: z.array(z.string()).optional() }),
    ])
    .optional(),
  /**
   * MCP protocol revision. `2025` is the classic handshake (2025-11-25 and
   * earlier); `2026` requires 2026-07-28; `auto` asks the server with
   * `server/discover` and falls back to 2025. Default: `auto` for http,
   * `2025` for stdio and sse.
   */
  protocol: z.enum(["auto", "2025", "2026"]).optional(),
  /** MCP sampling requests from this server: ask the user (default), allow, or refuse. */
  sampling: z.enum(["ask", "auto", "deny"]).optional(),
  /**
   * When to ask the user before the model runs a tool. `default` applies to
   * every tool (tools annotated destructiveHint default to "ask"); `tools`
   * overrides individual tools.
   */
  approval: z
    .object({
      default: z.enum(MCP_APPROVAL_MODES).optional(),
      tools: z.record(z.string(), z.enum(MCP_APPROVAL_MODES)).optional(),
    })
    .optional(),
});
export type McpServerConfig = z.infer<typeof mcpServerSchema>;

export const skillSchema = z.object({
  id: z.string().min(1),
  /** Folder containing SKILL.md, or a path to a SKILL.md file. */
  path: z.string().optional(),
  /** Inline SKILL.md content (frontmatter optional). */
  content: z.string().optional(),
  /** Overrides for frontmatter values. */
  name: z.string().optional(),
  description: z.string().optional(),
});
export type SkillConfig = z.infer<typeof skillSchema>;

/** `langgraph`: a LangGraph Agent Server (`langgraph dev`). `hermes`: Hermes Agent's API server. `openai-agent`: any agent behind an OpenAI-style chat completions endpoint. */
export const AGENT_PROTOCOLS = ["a2a", "ag-ui", "langgraph", "hermes", "openai-agent"] as const;
export type AgentProtocol = (typeof AGENT_PROTOCOLS)[number];

/** A remote agent Moka can chat with instead of a raw model. */
export const agentSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  protocol: z.enum(AGENT_PROTOCOLS),
  /**
   * A2A: agent card URL or JSON-RPC endpoint. AG-UI: the agent's run endpoint.
   * LangGraph: the server (`http://127.0.0.1:2024`). Hermes: the API server
   * (`http://127.0.0.1:8642`). OpenAI agent: the base URL (`…/v1`).
   */
  url: z.string().min(1),
  headers: stringRecord.optional(),
  /** Sent as `Authorization: Bearer …` (Hermes, OpenAI agents, LangGraph Platform). Literal, or `env:VAR` / `${VAR}`. */
  apiKey: z.string().optional(),
  /** AG-UI: offer the workspace's MCP tools and render tool to the agent as frontend tools. */
  shareTools: z.boolean().optional(),
  /** LangGraph: the assistant or graph id to run (default: the first one the server lists). */
  assistantId: z.string().optional(),
  /** LangGraph: run config (`configurable`, …), e.g. to pick the model inside the graph. */
  config: z.record(z.string(), z.unknown()).optional(),
  /** LangGraph: the state key that holds the conversation (default `messages`). */
  inputKey: z.string().optional(),
  /** LangGraph: pause before or after these nodes (LangGraph's own breakpoints). */
  interruptBefore: z.array(z.string()).optional(),
  interruptAfter: z.array(z.string()).optional(),
  /** Hermes / OpenAI agent: the model name to send. */
  model: z.string().optional(),
});
export type AgentConfig = z.infer<typeof agentSchema>;

export const catalogConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  /** A catalog JSON file (relative paths resolve against the config file). */
  path: z.string().optional(),
  /** A catalog JSON served over HTTP(S). */
  url: z.string().optional(),
  /** An inline catalog object. */
  catalog: z.record(z.string(), z.any()).optional(),
});
export type CatalogConfig = z.infer<typeof catalogConfigSchema>;

export const surfaceThemeSchema = z.object({
  primaryColor: z.string().optional(),
  font: z.string().optional(),
  radius: z.number().min(0).max(40).optional(),
  density: z.enum(["compact", "comfortable"]).optional(),
  agentDisplayName: z.string().optional(),
  iconUrl: z.string().optional(),
});

export const generativeUiSchema = z.object({
  enabled: z.boolean().optional(),
  /** Name of the tool the model calls. Default "render_ui". */
  toolName: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,64}$/, "letters, digits, _ and - only")
    .optional(),
  /** Replace the generated tool description entirely. */
  description: z.string().optional(),
  /** Extra guidance appended to the tool description. */
  instructions: z.string().optional(),
  /** Include the A2UI standard catalog. Default true. */
  standard: z.boolean().optional(),
  /** Custom catalogs (ids from the top-level `catalogs`). */
  catalogIds: z.array(z.string()).optional(),
  /** Only these component names. */
  allow: z.array(z.string()).optional(),
  /** Never these component names. */
  deny: z.array(z.string()).optional(),
  theme: surfaceThemeSchema.optional(),
  /** Put catalog examples in the tool description. Default true. */
  examples: z.boolean().optional(),
  /** Send validation errors back to the model so it can fix its UI. Default true. */
  repair: z.boolean().optional(),
});
export type GenerativeUiConfig = z.infer<typeof generativeUiSchema>;

/** A tool test: a prompt, and what a model should (and shouldn't) do with the workspace's tools. */
export const toolTestSchema = z.object({
  id: z.string().min(1),
  /** A short name; the prompt is shown when it's missing. */
  name: z.string().optional(),
  prompt: z.string().min(1),
  /** MCP tools the model must call (any order). */
  expectTools: z.array(z.string()).optional(),
  /** Tools the model must not call (negative tests). */
  forbidTools: z.array(z.string()).optional(),
  /** Arguments the expected tools must be called with, by tool name (partial match; strings ignore case). */
  expectArgs: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  /** Text the final answer must contain (ignoring case). */
  answerIncludes: z.array(z.string()).optional(),
  /**
   * What follows the prompt: more user messages (strings), and answers to the
   * agent's interrupts and approvals (`{ "resume": value }`, used in order;
   * for an approval, `false` or "reject" rejects).
   */
  turns: z.array(z.union([z.string(), z.object({ resume: z.unknown() })])).optional(),
  /** Agent steps (graph nodes, crew agents) the run must go through. */
  expectSteps: z.array(z.string()).optional(),
  /** Agent steps the run must not go through. */
  forbidSteps: z.array(z.string()).optional(),
  /** How many times the agent must stop to ask the user. */
  expectInterrupts: z.number().int().min(0).optional(),
  /** The agent's final state, by dotted path (partial match, like expectArgs). */
  expectState: z.record(z.string(), z.unknown()).optional(),
});
export type ToolTest = z.infer<typeof toolTestSchema>;

export const workspaceSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  llmId: z.string().optional(),
  /** Chat with a remote agent (A2A / AG-UI) instead of `llmId`. */
  agentId: z.string().optional(),
  mcpServerIds: z.array(z.string()).default([]),
  skillIds: z.array(z.string()).default([]),
  systemPrompt: z.string().optional(),
  /** Tell the model what Moka's chat can show (code, tables, math, callouts, diagrams). Default on; not sent in tool tests. */
  formatHints: z.boolean().optional(),
  starterPrompts: z.array(z.string()).optional(),
  maxSteps: z.number().int().min(1).max(100).optional(),
  /** Generative UI (A2UI): `false` to disable, or settings for the render_ui tool. Default on. */
  generativeUi: z.union([z.boolean(), generativeUiSchema]).optional(),
  /** Ask before every MCP tool call in this workspace (overrides per-server settings). */
  requireApproval: z.boolean().optional(),
  /** Tool tests for this workspace's servers, run across models (Tests view, `moka test`). */
  tests: z.array(toolTestSchema).optional(),
  /** Where chats pause: before or after a tool, on an error, or before each model step. Tests and Improve don't pause. */
  breakpoints: z.array(breakpointSchema).optional(),
  /** `false`: keep the breakpoints but don't stop at them. */
  breakpointsActive: z.boolean().optional(),
});
export type Workspace = z.infer<typeof workspaceSchema>;

export const WEB_SEARCH_PROVIDERS = ["duckduckgo", "brave", "tavily", "searxng"] as const;

/** The built-in web search, turned on per message with the Search button in the chat input. */
export const webSearchConfigSchema = z.object({
  /** Default `duckduckgo` (no key). `brave` and `tavily` need `apiKey`; `searxng` needs `url`. */
  provider: z.enum(WEB_SEARCH_PROVIDERS).optional(),
  /** Literal key, or `env:VAR_NAME` / `${VAR_NAME}` to read from the environment. */
  apiKey: z.string().optional(),
  /** SearXNG only: the instance, e.g. `http://localhost:8080`. */
  url: z.string().optional(),
  /** Results per search (default 5). */
  maxResults: z.number().int().min(1).max(20).optional(),
});
export type WebSearchConfig = z.infer<typeof webSearchConfigSchema>;

export const mokaConfigSchema = z.object({
  $schema: z.string().optional(),
  version: z.literal(1).default(1),
  activeWorkspaceId: z.string().optional(),
  llms: z.array(llmProfileSchema).default([]),
  mcpServers: z.array(mcpServerSchema).default([]),
  skills: z.array(skillSchema).default([]),
  /** Remote agents (A2A, AG-UI). */
  agents: z.array(agentSchema).default([]),
  /** A2UI component catalogs available to workspaces. */
  catalogs: z.array(catalogConfigSchema).default([]),
  workspaces: z.array(workspaceSchema).default([]),
  /** Built-in web search (the Search button in the chat input). */
  webSearch: webSearchConfigSchema.optional(),
  /** App preferences. */
  ui: z
    .object({
      /** Show the small "Star it on GitHub" line on the empty chat screen and in the terminal banner (default true). */
      starLink: z.boolean().optional(),
      /** Animate Moka the puppy: eyes that follow the cursor, petting and peekaboo (default true). */
      animations: z.boolean().optional(),
      /** Show Moka's branding in the chat: the puppy, the name, the star link (default true). Off gives a neutral chat for demos of your own product. */
      branding: z.boolean().optional(),
    })
    .optional(),
});
export type MokaConfig = z.infer<typeof mokaConfigSchema>;

export function emptyConfig(): MokaConfig {
  return mokaConfigSchema.parse({
    workspaces: [{ id: "default", name: "Default", mcpServerIds: [], skillIds: [] }],
    activeWorkspaceId: "default",
  });
}

/** Validate and normalise a config, guaranteeing at least one workspace. */
export function parseConfig(input: unknown): MokaConfig {
  const config = mokaConfigSchema.parse(input ?? {});
  if (config.workspaces.length === 0) {
    config.workspaces.push({ id: "default", name: "Default", mcpServerIds: [], skillIds: [] });
  }
  if (!config.activeWorkspaceId || !config.workspaces.some((w) => w.id === config.activeWorkspaceId)) {
    config.activeWorkspaceId = config.workspaces[0]!.id;
  }
  return config;
}

export function activeWorkspace(config: MokaConfig): Workspace {
  return config.workspaces.find((w) => w.id === config.activeWorkspaceId) ?? config.workspaces[0]!;
}

const ENV_PREFIX = /^env:([A-Za-z_][A-Za-z0-9_]*)$/;
const ENV_TEMPLATE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * Resolve `env:NAME` and `${NAME}` references against `env`.
 * Unknown variables resolve to an empty string.
 */
export function resolveSecret(
  value: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (value == null || value === "") return value;
  const direct = ENV_PREFIX.exec(value);
  if (direct) return env[direct[1]!] ?? "";
  return value.replace(ENV_TEMPLATE, (_, name: string) => env[name] ?? "");
}

export function resolveRecord(
  record: Record<string, string> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> | undefined {
  if (!record) return record;
  return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, resolveSecret(v, env) ?? ""]));
}

function isSecretReference(value: string): boolean {
  return ENV_PREFIX.test(value) || /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(value);
}

const SENSITIVE_KEY = /(key|token|secret|password|authorization|auth|cookie)/i;

/**
 * Produce a copy of the config that is safe to share: literal API keys and
 * sensitive-looking headers / env values are replaced with placeholders,
 * while `env:` references are kept.
 */
export function redactConfig(config: MokaConfig): MokaConfig {
  const scrub = (value: string | undefined, placeholder: string) =>
    value == null || value === "" || isSecretReference(value) ? value : placeholder;
  const scrubRecord = (record: Record<string, string> | undefined) =>
    record &&
    Object.fromEntries(
      Object.entries(record).map(([k, v]) => [k, SENSITIVE_KEY.test(k) ? scrub(v, "<redacted>")! : v]),
    );
  return {
    ...config,
    llms: config.llms.map((llm) => ({
      ...llm,
      apiKey: scrub(llm.apiKey, "<set-me>"),
      headers: scrubRecord(llm.headers),
    })),
    mcpServers: config.mcpServers.map((s) => ({
      ...s,
      env: scrubRecord(s.env),
      headers: scrubRecord(s.headers),
      ...(typeof s.oauth === "object" && s.oauth.clientSecret ? { oauth: { ...s.oauth, clientSecret: scrub(s.oauth.clientSecret, "<set-me>") } } : {}),
    })),
    agents: config.agents.map((a) => ({ ...a, headers: scrubRecord(a.headers), ...(a.apiKey ? { apiKey: scrub(a.apiKey, "<set-me>") } : {}) })),
    ...(config.webSearch ? { webSearch: { ...config.webSearch, apiKey: scrub(config.webSearch.apiKey, "<set-me>") } } : {}),
  };
}

export function slugify(input: string): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "item";
}

export function uniqueId(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const slug = slugify(base);
  if (!used.has(slug)) return slug;
  for (let i = 2; ; i++) {
    const candidate = `${slug}-${i}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** JSON Schema for moka.json, for editor autocompletion (`"$schema"`). */
export function mokaJsonSchema(): Record<string, unknown> {
  const schema = z.toJSONSchema(mokaConfigSchema, { io: "input" }) as Record<string, unknown>;
  return {
    ...schema,
    $id: "https://unpkg.com/@mokalabs/sandbox/dist/moka.schema.json",
    title: "Moka config",
    description: "Models, MCP servers, skills and workspaces for Moka (npx @mokalabs/sandbox).",
  };
}
