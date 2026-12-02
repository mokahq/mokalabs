import {
  agentSchema,
  canSteer,
  decodeOtlp,
  detectAgent,
  steerAgentRun,
  catalogConfigSchema,
  discoverSkills,
  errorMessage,
  exportCode,
  detectLmStudio,
  detectOllama,
  importMcpJson,
  loadCatalog,
  loadSkill,
  STANDARD_CATALOG,
  llmProfileSchema,
  mcpServerSchema,
  PROVIDER_PRESETS,
  modelCapabilities,
  redactConfig,
  skillSchema,
  changesAsCode,
  changesAsMarkdown,
  pickImprover,
  type CodeTarget,
  type ForkInfo,
  type ImproveOptions,
  type MokaEngine,
  type ProposedChange,
  type VariantScore,
  type SessionStore,
} from "@mokalabs/core";
import { exportSessions } from "@mokalabs/proxy";
import { Hono, type Context } from "hono";
import { stream } from "hono/streaming";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";

import { ENTRY_FILES, exportFiles, listFiles as listStudioFiles, readFile as readStudioFile, STUDIO_COMMAND, studioDir, TEMPLATES, typeStrippingFlags, writeFile as writeStudioFile, zip, type TemplateId } from "./studio.js";
import type { ProxySessions } from "./proxy-sessions.js";

export interface ServerOptions {
  engine: MokaEngine;
  sessions: SessionStore;
  /** Directory containing the built web UI. */
  webDir?: string;
  /** When set, every /api request must present this token. */
  token?: string;
  configPath: string;
  version: string;
  env?: NodeJS.ProcessEnv;
  /** Sessions recorded by @mokalabs/proxy. */
  proxy?: ProxySessions;
  /** Where servers with `record: true` write their traffic. */
  recordingsDir?: string;
  /** Server Studio: where new servers are created (~/.moka/studio). */
  studioRoot?: string;
  /** Server Studio: reloads a server when one of its files is saved. */
  studio?: { saved(dir: string, file: string): void };
}

const ENV_HINTS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GEMINI_API_KEY",
  "AZURE_API_KEY",
  "AZURE_RESOURCE_NAME",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
  "DEEPSEEK_API_KEY",
  "MISTRAL_API_KEY",
  "XAI_API_KEY",
  "TOGETHER_API_KEY",
];

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function badRequest(c: Context, message: string) {
  return c.json({ error: message }, 400);
}

async function body<T = any>(c: Context): Promise<T> {
  try {
    return (await c.req.json()) as T;
  } catch {
    return {} as T;
  }
}

function safeParse<T>(schema: { safeParse: (v: unknown) => any }, value: unknown): { data?: T; error?: string } {
  const result = schema.safeParse(value);
  if (result.success) return { data: result.data };
  return { error: result.error.issues.map((i: any) => `${i.path.join(".") || "value"}: ${i.message}`).join("; ") };
}

export function createApp(options: ServerOptions): Hono {
  const { engine, sessions, token } = options;
  const env = options.env ?? process.env;
  const app = new Hono();

  app.onError((error, c) => {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
  });

  // --- auth -----------------------------------------------------------------
  app.use("/api/*", async (c, next) => {
    if (c.req.path === "/api/health") return next();
    if (token) {
      const presented = c.req.header("x-moka-token") ?? c.req.query("token");
      if (presented !== token) return c.json({ error: "Unauthorized. Open the URL printed in your terminal." }, 401);
    }
    return next();
  });

  app.get("/api/health", (c) => c.json({ ok: true, version: options.version }));

  // --- proxy (@mokalabs/proxy sessions) --------------------------------------
  app.get("/api/proxy", (c) => c.json({ dir: options.proxy?.dir, sessions: options.proxy?.list() ?? [] }));
  // Everything recorded for the given sessions (all of them without ?ids), secrets redacted unless ?raw=1.
  app.get("/api/proxy/export", (c) => {
    if (!options.proxy) return c.json({ error: "The proxy watcher isn't running" }, 404);
    const ids = c.req.query("ids")?.split(",").filter(Boolean);
    const data = exportSessions(options.proxy.dir, { ids, redact: c.req.query("raw") !== "1" });
    return c.json(data);
  });

  // --- bootstrap / config -----------------------------------------------------
  // What the model reads before every conversation (system prompt, skills, tools), estimated in tokens.
  app.get("/api/budget", async (c) => c.json(await engine.contextBudget(c.req.query("workspaceId") || undefined)));

  // The security check of the workspace's connected MCP servers (tool poisoning, shadowing, changed tools).
  app.get("/api/security", async (c) => c.json({ servers: await engine.securityReport(c.req.query("workspaceId") || undefined) }));
  app.post("/api/security/:id/trust", async (c) => {
    await engine.trustTools(c.req.param("id"));
    return c.json({ ok: true, report: await engine.serverSecurity(c.req.param("id")) });
  });

  // Local model servers running right now (Ollama, LM Studio), to offer adding them.
  app.get("/api/local-models", async (c) => {
    const ollamaHost = env.OLLAMA_HOST ? (env.OLLAMA_HOST.startsWith("http") ? env.OLLAMA_HOST : `http://${env.OLLAMA_HOST}`).replace(/\/+$/, "") : undefined;
    const [ollama, lmstudio] = await Promise.all([detectOllama(ollamaHost), detectLmStudio()]);
    return c.json({ ollama, lmstudio });
  });

  app.get("/api/bootstrap", async (c) => {
    const config = engine.getConfig();
    const [skills, catalogs] = await Promise.all([engine.loadSkills(), engine.loadCatalogs()]);
    return c.json({
      catalogs: [STANDARD_CATALOG, ...catalogs],
      interactions: engine.interactions.pending(),
      version: options.version,
      configPath: options.configPath,
      config,
      presets: PROVIDER_PRESETS,
      // What each model is for, and how much say you have over its thinking (the chat input's controls).
      models: Object.fromEntries(config.llms.map((llm) => [llm.id, modelCapabilities(llm)])),
      env: Object.fromEntries(ENV_HINTS.map((k) => [k, Boolean(env[k])])),
      mcp: engine.mcp.states(),
      skills: skills.map(({ body: _b, ...rest }) => rest),
    });
  });

  app.put("/api/config", async (c) => {
    const next = await body(c);
    if (!next || typeof next !== "object" || Array.isArray(next) || !Array.isArray((next as any).workspaces)) {
      return badRequest(c, "Expected a full Moka config object");
    }
    try {
      const config = await engine.setConfig(next);
      return c.json({ config });
    } catch (error: any) {
      const issues = error?.issues?.map((i: any) => `${i.path.join(".")}: ${i.message}`).join("; ");
      return badRequest(c, issues || error?.message || "Invalid config");
    }
  });

  app.get("/api/config/export", (c) => {
    const redact = c.req.query("redact") !== "0";
    const config = redact ? redactConfig(engine.getConfig()) : engine.getConfig();
    return c.json({ $schema: "https://unpkg.com/@mokalabs/sandbox/dist/moka.schema.json", ...config });
  });

  app.post("/api/export", async (c) => {
    const { target, workspaceId } = await body<{ target: CodeTarget; workspaceId?: string }>(c);
    const config = redactConfig(engine.getConfig());
    const workspace = config.workspaces.find((w) => w.id === workspaceId) ?? engine.workspace(workspaceId);
    const llm = config.llms.find((l) => l.id === workspace.llmId) ?? config.llms[0];
    const servers = config.mcpServers.filter((s) => workspace.mcpServerIds.includes(s.id));
    const scoped = target === "moka" ? { ...config, activeWorkspaceId: workspace.id } : config;
    return c.json({ code: exportCode(target, { config: scoped, workspace, llm, servers }) });
  });

  // --- LLMs -----------------------------------------------------------------
  app.post("/api/llm/test", async (c) => {
    const { profile } = await body(c);
    const parsed = safeParse<any>(llmProfileSchema, profile);
    if (parsed.error) return badRequest(c, parsed.error);
    return c.json(await engine.testLlm(parsed.data));
  });

  app.post("/api/llm/context-window", async (c) => {
    const { profile } = await body(c);
    const parsed = safeParse<any>(llmProfileSchema, profile);
    if (parsed.error) return badRequest(c, parsed.error);
    return c.json({ contextWindow: (await engine.detectContextWindow(parsed.data)) ?? null });
  });

  app.post("/api/llm/models", async (c) => {
    const { profile } = await body(c);
    const parsed = safeParse<any>(llmProfileSchema, { model: "-", ...profile });
    if (parsed.error) return badRequest(c, parsed.error);
    try {
      return c.json({ models: await engine.listModels(parsed.data) });
    } catch (error: any) {
      return c.json({ models: [], error: errorMessage(error) });
    }
  });

  // --- Remote agents (A2A / AG-UI) -------------------------------------------
  app.post("/api/agents/test", async (c) => {
    const { agent } = await body(c);
    const parsed = safeParse<any>(agentSchema, agent);
    if (parsed.error) return badRequest(c, parsed.error);
    return c.json(await engine.testAgent(parsed.data));
  });

  // An agent's graph, checkpoints and state (Graph and State tabs, time-travel).
  const agentCall = async (c: any, run: () => Promise<unknown>) => {
    try {
      return c.json(await run());
    } catch (error) {
      return c.json({ error: errorMessage(error) }, 502);
    }
  };
  app.get("/api/agents/:id/graph", (c) => agentCall(c, () => engine.agentGraph(c.req.param("id"), c.req.query("assistantId") || undefined)));
  app.get("/api/agents/:id/history", (c) => agentCall(c, () => engine.agentHistory(c.req.param("id"), c.req.query("threadId") ?? "")));
  app.post("/api/agents/:id/state", async (c) => {
    const { threadId, values, asNode, checkpointId } = await body<{ threadId: string; values: unknown; asNode?: string; checkpointId?: string }>(c);
    if (!threadId) return badRequest(c, "threadId is required");
    return agentCall(c, () => engine.updateAgentState(c.req.param("id"), threadId, { values, ...(asNode ? { as_node: asNode } : {}), ...(checkpointId ? { checkpoint_id: checkpointId } : {}) }));
  });

  // OpenTelemetry traces (OTLP/HTTP, JSON or protobuf). Agents export to OTEL_EXPORTER_OTLP_ENDPOINT=<moka>/api/otlp.
  app.post("/api/otlp/v1/traces", async (c) => {
    const type = c.req.header("content-type") ?? "";
    try {
      const spans = decodeOtlp(new Uint8Array(await c.req.arrayBuffer()), type, c.req.header("content-encoding") ?? "");
      engine.traces.ingest(spans);
    } catch (error) {
      return c.json({ error: `Couldn't read the trace: ${errorMessage(error)}` }, 400);
    }
    // ExportTraceServiceResponse: empty, in the request's encoding.
    if (/json/i.test(type)) return c.json({});
    return c.body(new Uint8Array(), 200, { "content-type": "application/x-protobuf" });
  });

  // Paste a URL: what kind of agent is it?
  app.post("/api/agents/detect", async (c) => {
    const { url, headers } = await body<{ url: string; headers?: Record<string, string> }>(c);
    if (!url?.trim()) return badRequest(c, "url is required");
    try {
      return c.json(await detectAgent(url, headers ? { headers } : {}));
    } catch (error) {
      return c.json({ error: errorMessage(error) }, 422);
    }
  });

  // Send a message into an agent run that's still going (Hermes).
  app.post("/api/agents/steer", async (c) => {
    const { runId, text } = await body<{ runId: string; text: string }>(c);
    if (!runId || !text?.trim()) return badRequest(c, "runId and text are required");
    if (!canSteer(runId)) return c.json({ error: "This run can't be steered (it ended, or the agent doesn't support it)" }, 409);
    return c.json({ ok: await steerAgentRun(runId, text.trim()) });
  });

  // --- MCP ------------------------------------------------------------------
  app.get("/api/mcp", (c) => c.json({ servers: engine.mcp.states() }));

  /** Connect a server from a draft config (used by the form's "Test" button). */
  app.post("/api/mcp/test", async (c) => {
    const { server } = await body(c);
    const parsed = safeParse<any>(mcpServerSchema, server);
    if (parsed.error) return badRequest(c, parsed.error);
    const known = engine.getConfig().mcpServers.some((s) => s.id === parsed.data.id);
    const state = { ...(await engine.mcp.reconnect(parsed.data)) };
    // Draft servers are only connected long enough to report their capabilities.
    if (!known) await engine.mcp.disconnect(parsed.data.id);
    return c.json({ state });
  });

  app.post("/api/mcp/import", async (c) => {
    const { json } = await body<{ json: string }>(c);
    try {
      const servers = importMcpJson(json, engine.getConfig().mcpServers.map((s) => s.id));
      return c.json({ servers });
    } catch (error: any) {
      return badRequest(c, error?.message ?? "Invalid JSON");
    }
  });

  const serverOr404 = (c: Context) => {
    const server = engine.getConfig().mcpServers.find((s) => s.id === c.req.param("id"));
    return server;
  };

  app.post("/api/mcp/:id/connect", async (c) => {
    const server = serverOr404(c);
    if (!server) return c.json({ error: "Unknown server" }, 404);
    const { force } = await body<{ force?: boolean }>(c);
    const state = force ? await engine.mcp.reconnect(server) : await engine.mcp.ensure(server);
    return c.json({ state });
  });

  app.post("/api/mcp/:id/disconnect", async (c) => {
    await engine.mcp.disconnect(c.req.param("id"));
    return c.json({ ok: true });
  });

  app.post("/api/mcp/:id/call", async (c) => {
    const server = serverOr404(c);
    if (!server) return c.json({ error: "Unknown server" }, 404);
    const { tool, args, source } = await body<{ tool: string; args?: Record<string, unknown>; source?: string }>(c);
    const via = source === "app" ? "MCP App" : "manual";
    if (!tool) return badRequest(c, "tool is required");
    await engine.mcp.ensure(server);
    const started = Date.now();
    engine.bus.emit({ kind: "tool.call", title: `${server.name} › ${tool} (${via})`, serverId: server.id, data: { input: args ?? {} } });
    try {
      const result = await engine.mcp.callTool(server.id, tool, args ?? {});
      engine.bus.emit({
        kind: result.isError ? "tool.error" : "tool.result",
        title: `${tool} ${result.isError ? "✗" : "✓"} (${via})`,
        serverId: server.id,
        durationMs: Date.now() - started,
        level: result.isError ? "error" : "info",
        data: result,
      });
      return c.json({ result, durationMs: Date.now() - started });
    } catch (error: any) {
      engine.bus.emit({ kind: "tool.error", level: "error", title: `${tool} ✗ ${error?.message}`, serverId: server.id, durationMs: Date.now() - started });
      return c.json({ error: error?.message ?? String(error), durationMs: Date.now() - started }, 500);
    }
  });

  app.post("/api/mcp/:id/signout", async (c) => {
    const server = serverOr404(c);
    if (!server) return c.json({ error: "Unknown server" }, 404);
    return c.json({ state: await engine.mcp.signOut(server) });
  });

  app.post("/api/mcp/:id/resource", async (c) => {
    const server = serverOr404(c);
    if (!server) return c.json({ error: "Unknown server" }, 404);
    const { uri } = await body<{ uri: string }>(c);
    await engine.mcp.ensure(server);
    return c.json({ result: await engine.mcp.readResource(server.id, uri) });
  });

  app.post("/api/mcp/:id/subscribe", async (c) => {
    const server = serverOr404(c);
    if (!server) return c.json({ error: "Unknown server" }, 404);
    const { uri, subscribe = true } = await body<{ uri: string; subscribe?: boolean }>(c);
    if (!uri) return badRequest(c, "uri is required");
    await engine.mcp.ensure(server);
    try {
      const subscriptions = subscribe ? await engine.mcp.subscribe(server.id, uri) : await engine.mcp.unsubscribe(server.id, uri);
      return c.json({ subscriptions });
    } catch (error: any) {
      return badRequest(c, error?.message ?? String(error));
    }
  });

  app.post("/api/mcp/:id/prompt", async (c) => {
    const server = serverOr404(c);
    if (!server) return c.json({ error: "Unknown server" }, 404);
    const { name, args } = await body<{ name: string; args?: Record<string, string> }>(c);
    await engine.mcp.ensure(server);
    return c.json({ result: await engine.mcp.getPrompt(server.id, name, args) });
  });

  // --- Skills ---------------------------------------------------------------
  app.post("/api/skills/preview", async (c) => {
    const { skill } = await body(c);
    const parsed = safeParse<any>(skillSchema, skill);
    if (parsed.error) return badRequest(c, parsed.error);
    return c.json({ skill: await loadSkill(parsed.data, path.dirname(options.configPath)) });
  });

  app.post("/api/skills/discover", async (c) => {
    const { path: root } = await body<{ path: string }>(c);
    if (!root) return badRequest(c, "path is required");
    try {
      return c.json({ paths: await discoverSkills(path.resolve(path.dirname(options.configPath), root)) });
    } catch (error: any) {
      return badRequest(c, error?.message ?? String(error));
    }
  });

  // --- Generative UI: catalogs and playground --------------------------------
  app.get("/api/catalogs", async (c) => c.json({ catalogs: [STANDARD_CATALOG, ...(await engine.loadCatalogs())] }));

  app.post("/api/catalogs/preview", async (c) => {
    const { catalog } = await body(c);
    const parsed = safeParse<any>(catalogConfigSchema, catalog);
    if (parsed.error) return badRequest(c, parsed.error);
    return c.json({ catalog: await loadCatalog(parsed.data, path.dirname(options.configPath)) });
  });

  app.get("/api/ui/tool", async (c) => c.json(await engine.renderToolDefinition(c.req.query("workspaceId"))));

  app.post("/api/ui/preview", async (c) => {
    const { input, workspaceId, component } = await body<{ input: unknown; workspaceId?: string; component?: { catalogId: string; name: string } }>(c);
    if (component) return c.json(await engine.previewComponent(component.catalogId, component.name));
    return c.json(await engine.previewUi(input, workspaceId));
  });

  app.post("/api/ui/generate", async (c) => {
    const { prompt, workspaceId, llmId } = await body<{ prompt: string; workspaceId?: string; llmId?: string }>(c);
    if (!prompt?.trim()) return badRequest(c, "prompt is required");
    try {
      return c.json(await engine.generateUi(prompt, { workspaceId, llmId, signal: c.req.raw.signal }));
    } catch (error: any) {
      return c.json({ error: error?.message ?? String(error) }, 502);
    }
  });

  // --- Human in the loop (approvals, elicitation, sampling) -----------------
  app.get("/api/interactions", (c) => c.json({ interactions: engine.interactions.pending() }));

  app.post("/api/interactions/:id", async (c) => {
    const { response } = await body<{ response: any }>(c);
    if (!response || typeof response !== "object") return badRequest(c, "response is required");
    const ok = await engine.respond(c.req.param("id"), response);
    return ok ? c.json({ ok }) : c.json({ error: "This request is no longer pending" }, 404);
  });

  // --- Chat -----------------------------------------------------------------
  app.post("/api/chat", async (c) => {
    const req = await body<{ messages: any[]; workspaceId?: string; llmId?: string; agentId?: string; forkOf?: ForkInfo; webSearch?: boolean; agentCheckpoint?: string; answers?: unknown[] }>(c);
    if (!Array.isArray(req.messages)) return badRequest(c, "messages must be an array");
    c.header("Content-Type", "application/x-ndjson; charset=utf-8");
    c.header("Cache-Control", "no-cache, no-transform");
    c.header("X-Accel-Buffering", "no");
    const controller = new AbortController();
    const upstream = c.req.raw.signal;
    upstream?.addEventListener("abort", () => controller.abort(), { once: true });
    return stream(c, async (s) => {
      s.onAbort(() => controller.abort());
      for await (const chunk of engine.chat({
        messages: req.messages,
        workspaceId: req.workspaceId,
        llmId: req.llmId,
        agentId: req.agentId,
        ...(req.forkOf ? { forkOf: req.forkOf } : {}),
        ...(req.webSearch === true ? { webSearch: true } : {}),
        ...(typeof req.agentCheckpoint === "string" && req.agentCheckpoint ? { agentCheckpoint: req.agentCheckpoint } : {}),
        ...(Array.isArray(req.answers) ? { answers: req.answers } : {}),
        signal: controller.signal,
      })) {
        if (s.aborted) break;
        await s.write(`${JSON.stringify(chunk)}\n`);
      }
    });
  });

  // --- Tool tests: a workspace's tests on several models, results as they finish ---
  app.post("/api/tests/run", async (c) => {
    const req = await body<{ workspaceId?: string; llmIds: string[]; runs?: number; toolMode?: "run" | "read-only" | "none"; testIds?: string[] }>(c);
    if (!Array.isArray(req.llmIds) || req.llmIds.length === 0) return badRequest(c, "llmIds must list at least one model");
    if (req.toolMode && !["run", "read-only", "none"].includes(req.toolMode)) return badRequest(c, "toolMode must be run, read-only or none");
    c.header("Content-Type", "application/x-ndjson; charset=utf-8");
    c.header("Cache-Control", "no-cache, no-transform");
    c.header("X-Accel-Buffering", "no");
    const controller = new AbortController();
    c.req.raw.signal?.addEventListener("abort", () => controller.abort(), { once: true });
    return stream(c, async (s) => {
      s.onAbort(() => controller.abort());
      for await (const result of engine.runTests({ ...req, signal: controller.signal })) {
        if (s.aborted) break;
        await s.write(`${JSON.stringify(result)}\n`);
      }
    });
  });

  // --- Improve: better tool wording, proposed from failures and verified on the tests ---
  app.get("/api/improve/improver", async (c) => {
    const ctx = await engine.improveContext(c.req.query("workspaceId") || undefined);
    return c.json({ improverId: pickImprover(ctx.llms, ctx.workspaceLlmId)?.id });
  });
  app.post("/api/improve", async (c) => {
    const req = await body<ImproveOptions>(c);
    if (!Array.isArray(req.llmIds) || req.llmIds.length === 0) return badRequest(c, "llmIds must list at least one model");
    c.header("Content-Type", "application/x-ndjson; charset=utf-8");
    c.header("Cache-Control", "no-cache, no-transform");
    c.header("X-Accel-Buffering", "no");
    const controller = new AbortController();
    c.req.raw.signal?.addEventListener("abort", () => controller.abort(), { once: true });
    return stream(c, async (s) => {
      s.onAbort(() => controller.abort());
      try {
        for await (const event of engine.improve({ ...req, signal: controller.signal })) {
          if (s.aborted) break;
          await s.write(`${JSON.stringify(event)}\n`);
        }
      } catch (error) {
        if (!s.aborted) await s.write(`${JSON.stringify({ type: "error", message: errorMessage(error) })}\n`);
      }
    });
  });
  app.post("/api/improve/code", async (c) => {
    const req = await body<{ changes: ProposedChange[]; workspaceId?: string; before?: VariantScore; after?: VariantScore }>(c);
    const ctx = await engine.improveContext(req.workspaceId);
    return c.json({ ts: changesAsCode(req.changes ?? [], "ts"), python: changesAsCode(req.changes ?? [], "python"), markdown: changesAsMarkdown(req.changes ?? [], ctx.tools, req.before, req.after) });
  });

  // --- Server Studio: MCP servers written in Moka ---
  // Folders Studio may read and write: its own root, and the folders of the config's Studio servers.
  const studioFolder = (dir: string | undefined): string => {
    if (!dir) throw new Error("dir is required");
    const full = path.resolve(dir);
    const root = options.studioRoot ? path.resolve(options.studioRoot) : undefined;
    const known = engine.getConfig().mcpServers.map((s) => studioDir(s)).filter(Boolean);
    if (known.includes(full) || (root && !path.relative(root, full).startsWith("..") && path.relative(root, full) !== "")) return full;
    throw new Error("Not a Studio server's folder.");
  };
  const addStudioServer = async (name: string, dir: string) => {
    const config = engine.getConfig();
    const base = `studio-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "server"}`;
    let id = base;
    for (let n = 2; config.mcpServers.some((s) => s.id === id); n++) id = `${base}-${n}`;
    const workspace = engine.workspace();
    await engine.setConfig({
      ...config,
      mcpServers: [...config.mcpServers, { id, name, transport: "stdio", command: STUDIO_COMMAND, args: [dir] }],
      workspaces: config.workspaces.map((w) => (w.id === workspace.id ? { ...w, mcpServerIds: [...w.mcpServerIds, id] } : w)),
    });
    return id;
  };
  app.get("/api/studio", (c) => {
    const servers = engine.getConfig().mcpServers.filter((s) => studioDir(s));
    return c.json({
      root: options.studioRoot,
      typescript: typeStrippingFlags() !== undefined,
      node: process.versions.node,
      templates: Object.entries(TEMPLATES).map(([id, t]) => ({ id, label: t.label, description: t.description })),
      projects: servers.map((s) => ({ serverId: s.id, name: s.name, dir: studioDir(s)!, files: listStudioFiles(studioDir(s)!) })),
    });
  });
  app.get("/api/studio/file", (c) => {
    try {
      return c.json({ content: readStudioFile(studioFolder(c.req.query("dir")), c.req.query("path") ?? "") });
    } catch (error) {
      return c.json({ error: errorMessage(error) }, 400);
    }
  });
  app.put("/api/studio/file", async (c) => {
    const req = await body<{ dir: string; path: string; content: string }>(c);
    try {
      const dir = studioFolder(req.dir);
      writeStudioFile(dir, req.path, String(req.content ?? ""));
      options.studio?.saved(dir, req.path);
      return c.json({ ok: true });
    } catch (error) {
      return c.json({ error: errorMessage(error) }, 400);
    }
  });
  app.post("/api/studio/create", async (c) => {
    const req = await body<{ name: string; template?: TemplateId; dir?: string }>(c);
    const name = String(req.name ?? "").trim();
    if (!name) return badRequest(c, "name is required");
    const template = TEMPLATES[req.template ?? "blank"];
    if (!template) return badRequest(c, "Unknown template");
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "server";
    const dir = path.resolve(req.dir?.trim() || path.join(options.studioRoot ?? ".", slug));
    if (existsSync(dir) && listStudioFiles(dir).length) return badRequest(c, `${dir} isn't empty. Use "Open folder" for an existing server.`);
    mkdirSync(dir, { recursive: true });
    for (const [file, content] of Object.entries(template.files(name))) writeFileSync(path.join(dir, file), content);
    return c.json({ serverId: await addStudioServer(name, dir), dir });
  });
  app.post("/api/studio/open", async (c) => {
    const req = await body<{ dir: string; name?: string }>(c);
    const dir = path.resolve(String(req.dir ?? ""));
    if (!ENTRY_FILES.some((f) => existsSync(path.join(dir, f)))) return badRequest(c, `No server.ts (or server.mjs) in ${dir}.`);
    const existing = engine.getConfig().mcpServers.find((s) => studioDir(s) === dir);
    if (existing) return c.json({ serverId: existing.id, dir });
    return c.json({ serverId: await addStudioServer(req.name?.trim() || path.basename(dir), dir), dir });
  });
  app.get("/api/studio/export", (c) => {
    try {
      const dir = studioFolder(c.req.query("dir"));
      const server = engine.getConfig().mcpServers.find((s) => studioDir(s) === dir);
      const name = server?.name ?? path.basename(dir);
      const files = Object.fromEntries(listStudioFiles(dir).map((f) => [f.path, readStudioFile(dir, f.path)]));
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "mcp-server";
      c.header("Content-Type", "application/zip");
      c.header("Content-Disposition", `attachment; filename="${slug}.zip"`);
      return c.body(new Uint8Array(zip(exportFiles(name, files), slug)));
    } catch (error) {
      return c.json({ error: errorMessage(error) }, 400);
    }
  });

  // --- Recordings (servers with record: true), replayable with moka:mock ---
  app.get("/api/recordings", async (c) => {
    const dir = options.recordingsDir;
    const recordings: Array<{ server: string; name: string; file: string; size: number; at: number }> = [];
    if (dir) {
      for (const server of await readdir(dir).catch(() => [] as string[])) {
        for (const name of await readdir(path.join(dir, server)).catch(() => [] as string[])) {
          if (!name.endsWith(".jsonl")) continue;
          const file = path.join(dir, server, name);
          const info = await stat(file).catch(() => undefined);
          if (info) recordings.push({ server, name, file, size: info.size, at: info.mtimeMs });
        }
      }
    }
    recordings.sort((a, b) => b.at - a.at);
    return c.json({ dir, recordings });
  });
  app.delete("/api/recordings", async (c) => {
    const file = c.req.query("file") ?? "";
    const dir = options.recordingsDir;
    if (!dir || !file.endsWith(".jsonl") || path.relative(dir, path.resolve(file)).startsWith("..")) return badRequest(c, "Not a recording");
    await rm(path.resolve(file), { force: true });
    return c.json({ ok: true });
  });

  app.post("/api/tests/suggest", async (c) => {
    const req = await body<{ workspaceId?: string; count?: number }>(c);
    try {
      return c.json({ tests: await engine.suggestTests(req.workspaceId, req.count) });
    } catch (error) {
      return c.json({ error: errorMessage(error) }, 400);
    }
  });

  // --- Inspector event stream -------------------------------------------------
  app.get("/api/events", (c) => {
    c.header("Content-Type", "application/x-ndjson; charset=utf-8");
    c.header("Cache-Control", "no-cache, no-transform");
    c.header("X-Accel-Buffering", "no");
    return stream(c, async (s) => {
      const queue: string[] = [];
      let wake: (() => void) | undefined;
      const push = (line: string) => {
        queue.push(line);
        wake?.();
      };
      for (const event of engine.bus.history()) push(JSON.stringify(safeEvent(event)));
      const unsubscribe = engine.bus.subscribe((event) => push(JSON.stringify(safeEvent(event))));
      const heartbeat = setInterval(() => push(JSON.stringify({ kind: "heartbeat", ts: Date.now() })), 15_000);
      s.onAbort(() => {
        unsubscribe();
        clearInterval(heartbeat);
        wake?.();
      });
      try {
        while (!s.aborted) {
          if (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));
          wake = undefined;
          const batch = queue.splice(0, queue.length);
          if (batch.length) await s.write(`${batch.join("\n")}\n`);
        }
      } finally {
        unsubscribe();
        clearInterval(heartbeat);
      }
    });
  });

  /** The browser reports UI traffic (MCP App JSON-RPC, A2UI actions) so it shows in the inspector. */
  app.post("/api/events/ui", async (c) => {
    const { kind, title, direction, serverId, data } = await body<any>(c);
    if (kind !== "ui.rpc" && kind !== "ui.action") return badRequest(c, "kind must be ui.rpc or ui.action");
    engine.bus.emit({
      kind,
      title: String(title ?? kind).slice(0, 200),
      direction: direction === "in" || direction === "out" ? direction : undefined,
      serverId: typeof serverId === "string" ? serverId : undefined,
      data,
    });
    return c.json({ ok: true });
  });

  app.delete("/api/events", (c) => {
    engine.bus.clear();
    return c.json({ ok: true });
  });

  // --- Sessions -------------------------------------------------------------
  app.get("/api/sessions", async (c) => c.json({ sessions: await sessions.list() }));
  app.get("/api/sessions/:id", async (c) => {
    const session = await sessions.get(c.req.param("id"));
    return session ? c.json({ session }) : c.json({ error: "Not found" }, 404);
  });
  app.put("/api/sessions/:id", async (c) => {
    const session = await body(c);
    try {
      await sessions.put({ ...session, id: c.req.param("id"), updatedAt: Date.now() });
      return c.json({ ok: true });
    } catch (error: any) {
      return badRequest(c, error?.message ?? "Invalid session");
    }
  });
  app.delete("/api/sessions/:id", async (c) => {
    await sessions.delete(c.req.param("id"));
    return c.json({ ok: true });
  });

  app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

  // --- OAuth redirect (no token: the browser arrives here from the provider) --
  app.get("/oauth/callback", async (c) => {
    const { code, state, error, error_description: description } = c.req.query();
    const page = (title: string, detail: string, ok: boolean) =>
      c.html(
        `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title>` +
          `<body style="font:15px system-ui;display:grid;place-items:center;height:100vh;margin:0;background:#faf8f6;color:#1d1714">` +
          `<div style="text-align:center;max-width:420px"><div style="font-size:40px">${ok ? "☕" : "⚠️"}</div><h2>${escapeHtml(title)}</h2>` +
          `<p style="color:#6f6259">${escapeHtml(detail)}</p></div>` +
          `<script>try{window.opener&&window.opener.postMessage({moka:"oauth-done"},"*")}catch(e){}${ok ? "setTimeout(()=>window.close(),1200)" : ""}</script>`,
        ok ? 200 : 400,
      );
    if (error) return page("Sign-in failed", description || error, false);
    if (!code || !state) return page("Sign-in failed", "The provider didn't return a code.", false);
    try {
      const state_ = await engine.mcp.finishAuth(state, code);
      return page(`Signed in to ${state_.name}`, state_.status === "connected" ? "You can close this tab and go back to Moka." : `Connected, but: ${state_.error ?? state_.status}`, true);
    } catch (e: any) {
      return page("Sign-in failed", e?.message ?? String(e), false);
    }
  });

  // --- Static UI ------------------------------------------------------------
  if (options.webDir) {
    const webDir = path.resolve(options.webDir);
    app.get("*", async (c) => {
      const requested = decodeURIComponent(new URL(c.req.url).pathname);
      let file = path.resolve(webDir, `.${requested}`);
      if (!file.startsWith(webDir)) return c.text("Forbidden", 403);
      try {
        const info = await stat(file);
        if (info.isDirectory()) file = path.join(file, "index.html");
      } catch {
        file = path.join(webDir, "index.html");
      }
      try {
        const data = await readFile(file);
        const type = MIME[path.extname(file)] ?? "application/octet-stream";
        const immutable = requested.startsWith("/assets/");
        return c.body(data, 200, {
          "Content-Type": type,
          "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
        });
      } catch {
        return c.text("Moka UI not built. Run `pnpm build`.", 404);
      }
    });
  }

  return app;
}

/** Keep the event stream light: truncate huge payloads (e.g. base64 images). */
function safeEvent<T extends { data?: unknown }>(event: T): T {
  if (event.data === undefined) return event;
  const json = JSON.stringify(event.data);
  if (json.length <= 200_000) return event;
  return { ...event, data: { truncated: true, preview: json.slice(0, 20_000), bytes: json.length } };
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}
