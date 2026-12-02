import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { EventBus, runRemoteAgent, type AgentConfig, type ChatChunk } from "../src/index.js";

// Fake agent servers for each protocol, and a run through Moka's connector.

let servers: Server[] = [];
afterEach(() => {
  for (const s of servers) s.close();
  servers = [];
});

type Handler = (req: IncomingMessage, res: ServerResponse, body: any) => void | Promise<void>;

async function serve(handler: Handler): Promise<string> {
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body: any;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      body = raw;
    }
    await handler(req, res, body);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const sse = (res: ServerResponse) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  return (data: unknown, event?: string) => res.write(`${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`);
};

async function run(agent: AgentConfig, options: { ask?: (req: any) => Promise<any>; messages?: any[] } = {}) {
  const bus = new EventBus();
  const chunks: ChatChunk[] = [];
  for await (const c of runRemoteAgent({
    runId: "r1",
    agent,
    workspace: { id: "w", name: "W", mcpServerIds: [], skillIds: [], agentId: agent.id } as any,
    messages: options.messages ?? [{ role: "user", content: "Plan my trip" }],
    servers: [],
    catalogs: [],
    mcp: {} as any,
    bus,
    ...(options.ask ? { ask: options.ask as any } : {}),
  }))
    chunks.push(c);
  return { chunks, events: bus.history() };
}

describe("AG-UI agents", () => {
  it("nests steps by their attribution, and answers an interrupt", async () => {
    const bodies: any[] = [];
    const url = await serve((req, res, body) => {
      bodies.push(body);
      const send = sse(res);
      if (!body.resume) {
        send({ type: "RUN_STARTED" });
        send({ type: "STEP_STARTED", stepName: "Trip crew", rawEvent: { attribution: { step_id: "s1", boundary: "crew", path: ["Trip crew"] } } });
        send({ type: "STEP_STARTED", stepName: "Researcher", rawEvent: { attribution: { step_id: "s2", parent_step_id: "s1", boundary: "agent", path: ["Trip crew", "Researcher"] } } });
        send({ type: "TEXT_MESSAGE_CONTENT", delta: "Found 3 hotels.", rawEvent: { attribution: { step_id: "s2" } } });
        send({ type: "STEP_FINISHED", stepName: "Researcher", rawEvent: { attribution: { step_id: "s2" } } });
        send({ type: "STEP_FINISHED", stepName: "Trip crew", rawEvent: { attribution: { step_id: "s1" } } });
        send({ type: "RUN_FINISHED", outcome: { type: "interrupt", interrupts: [{ id: "i1", value: "Book the cheapest one?" }] } });
      } else {
        send({ type: "TEXT_MESSAGE_CONTENT", delta: " Booked." });
        send({ type: "RUN_FINISHED" });
      }
      res.end();
    });
    const asked: any[] = [];
    const { chunks, events } = await run(
      { id: "crew", name: "Trip crew", protocol: "ag-ui", url },
      { ask: async (req) => (asked.push(req), { action: "accept", content: { answer: "yes" } }) },
    );
    const starts = chunks.filter((c) => c.type === "agent-step" && c.phase === "start");
    expect(starts).toEqual([
      expect.objectContaining({ id: "s1", name: "Trip crew", kind: "flow" }),
      expect.objectContaining({ id: "s2", name: "Researcher", kind: "agent", parentId: "s1", path: ["Trip crew", "Researcher"] }),
    ]);
    expect(chunks.find((c) => c.type === "text")).toMatchObject({ text: "Found 3 hotels.", stepId: "s2" });
    // The Researcher step's inspector event sits under the crew's.
    const crew = events.find((e) => e.title === "AG-UI STEP_STARTED · Trip crew")!;
    expect(events.find((e) => e.title === "AG-UI STEP_STARTED · Researcher")!.parentId).toBe(crew.id);
    // The interrupt went to the user as a form, and the run resumed with the answer.
    expect(asked[0]).toMatchObject({ kind: "elicitation", serverName: "Trip crew", message: expect.stringContaining("Book the cheapest one?") });
    expect(chunks.find((c) => c.type === "interrupt")).toMatchObject({ id: "i1", status: "answered", answer: "yes" });
    expect(bodies[1].resume).toEqual([{ interruptId: "i1", status: "resolved", payload: "yes" }]);
    expect(bodies[1].forwardedProps).toEqual({ command: { resume: "yes" } });
    expect(chunks.filter((c) => c.type === "text").map((c: any) => c.text).join("")).toBe("Found 3 hotels. Booked.");
  });
});

describe("LangGraph agents", () => {
  function langgraph(onRun: (body: any, send: ReturnType<typeof sse>, n: number) => void, state: (n: number) => unknown) {
    const runs: any[] = [];
    return {
      runs,
      url: serve((req, res, body) => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/assistants/search") return void res.end(JSON.stringify([{ assistant_id: "a-1", graph_id: "agent", name: "agent" }]));
        if (req.url === "/threads") return void res.end(JSON.stringify({ thread_id: "th-1" }));
        if (req.url === "/threads/th-1/state") return void res.end(JSON.stringify(state(runs.length)));
        if (req.url === "/threads/th-1/runs/stream") {
          runs.push(body);
          const send = sse(res);
          onRun(body, send, runs.length);
          return void res.end();
        }
        res.statusCode = 404;
        res.end("{}");
      }),
    };
  }

  it("streams nodes, text and tools, then answers an interrupt with command.resume", async () => {
    const server = langgraph(
      (body, send, n) => {
        send({ run_id: `run-${n}` }, "metadata");
        if (n === 1) {
          send({ id: "t1", name: "agent", input: {}, triggers: ["start:agent"] }, "tasks");
          send([{ type: "AIMessageChunk", content: [{ type: "thinking", thinking: "Search first." }, { type: "text", text: "Looking…" }] }, { langgraph_node: "agent", langgraph_checkpoint_ns: "agent:t1" }], "messages");
          send({ agent: { messages: [{ type: "ai", content: "", tool_calls: [{ name: "search", args: { q: "flights" }, id: "c1" }], usage_metadata: { input_tokens: 12, output_tokens: 4, total_tokens: 16 } }] } }, "updates");
          send({ id: "t1", name: "agent", result: {}, interrupts: [] }, "tasks");
          send({ id: "t2", name: "tools", input: {}, triggers: [] }, "tasks");
          send({ id: "t9", name: "fetch", input: {}, triggers: [] }, "tasks|tools:t2");
          send({ id: "t9", name: "fetch", result: {} }, "tasks|tools:t2");
          send({ tools: { messages: [{ type: "tool", tool_call_id: "c1", name: "search", content: "3 flights" }] } }, "updates");
          send({ id: "t2", name: "tools", result: {} }, "tasks");
        } else {
          send([{ type: "AIMessageChunk", content: "Booked." }, { langgraph_checkpoint_ns: "agent:t3" }], "messages");
        }
      },
      (n) =>
        n === 1
          ? { values: { messages: [] }, next: ["human"], checkpoint: { checkpoint_id: "cp-1" }, metadata: { step: 3 }, tasks: [{ id: "t4", name: "human", interrupts: [{ id: "int-1", value: { question: "Book flight 2?" }, response_schema: { type: "object", properties: { ok: { type: "boolean" } } } }] }] }
          : { values: { messages: [], booked: true }, next: [], checkpoint: { checkpoint_id: "cp-2" }, parent_checkpoint: { checkpoint_id: "cp-1" }, metadata: { step: 5 }, tasks: [] },
    );
    const url = await server.url;
    const asked: any[] = [];
    const { chunks } = await run({ id: "lg", name: "Travel graph", protocol: "langgraph", url }, { ask: async (req) => (asked.push(req), { action: "accept", content: { ok: true } }) });

    expect(server.runs[0]).toMatchObject({ assistant_id: "a-1", input: { messages: [{ role: "user", content: "Plan my trip" }] }, stream_mode: ["messages-tuple", "updates", "tasks", "custom"], stream_subgraphs: true });
    const starts = chunks.filter((c) => c.type === "agent-step" && c.phase === "start") as any[];
    expect(starts.map((s) => [s.id, s.name, s.parentId])).toEqual([
      ["t1", "agent", undefined],
      ["t2", "tools", undefined],
      ["t9", "fetch", "t2"],
    ]);
    expect(chunks.find((c) => c.type === "reasoning")).toMatchObject({ text: "Search first.", stepId: "t1" });
    expect(chunks.find((c) => c.type === "tool-call")).toMatchObject({ id: "c1", name: "search", input: { q: "flights" }, stepId: "t1" });
    expect(chunks.find((c) => c.type === "tool-result")).toMatchObject({ id: "c1", output: "3 flights", isError: false });
    // The interrupt's own schema becomes the form; the answer resumes the run.
    expect(asked[0]).toMatchObject({ kind: "elicitation", requestedSchema: { type: "object", properties: { ok: { type: "boolean" } } } });
    expect(server.runs[1]).toMatchObject({ input: null, command: { resume: { ok: true } } });
    expect(chunks.find((c) => c.type === "checkpoint" && c.id === "cp-2")).toMatchObject({ parentId: "cp-1", step: 5, next: [] });
    const finish = chunks.at(-1) as any;
    expect(finish.type).toBe("finish");
    expect(finish.usage).toEqual({ inputTokens: 12, outputTokens: 4, totalTokens: 16 });
    expect(finish.messages[0].providerOptions.moka).toEqual({ threadId: "th-1", assistantId: "a-1", checkpointId: "cp-2" });
  });

  it("continues the same thread on the next turn", async () => {
    const server = langgraph(
      (_body, send) => send([{ type: "AIMessageChunk", content: "Again." }, {}], "messages"),
      () => ({ values: {}, next: [], checkpoint: { checkpoint_id: "cp-9" }, tasks: [] }),
    );
    const url = await server.url;
    const previous = { role: "assistant", content: [{ type: "text", text: "Hi" }], providerOptions: { moka: { threadId: "th-1", assistantId: "a-1" } } };
    const { chunks } = await run({ id: "lg", name: "G", protocol: "langgraph", url }, { messages: [{ role: "user", content: "hi" }, previous, { role: "user", content: "again" }] });
    expect(server.runs[0].input).toEqual({ messages: [{ role: "user", content: "again" }] });
    expect(chunks.filter((c) => c.type === "text").map((c: any) => c.text).join("")).toBe("Again.");
  });

  it("turns LangChain's tool-approval interrupt into the approval bar", async () => {
    const server = langgraph(
      () => undefined,
      (n) =>
        n === 1
          ? { values: {}, next: ["tools"], tasks: [{ id: "t1", name: "hitl", interrupts: [{ id: "int-9", value: { action_requests: [{ name: "send_email", args: { to: "bo@example.com" } }], review_configs: [{ action_name: "send_email", allowed_decisions: ["approve", "reject"] }] } }] }] }
          : { values: {}, next: [], tasks: [] },
    );
    const url = await server.url;
    const asked: any[] = [];
    await run({ id: "lg", name: "Mailer", protocol: "langgraph", url }, { ask: async (req) => (asked.push(req), { approved: true }) });
    expect(asked[0]).toMatchObject({ kind: "tool-approval", tool: "send_email", input: { to: "bo@example.com" } });
    expect(server.runs[1].command).toEqual({ resume: { decisions: [{ type: "approve" }] } });
  });
});

describe("Hermes agents", () => {
  it("streams a run, asks for an approval and posts the choice", async () => {
    const approvals: any[] = [];
    let release: () => void = () => undefined;
    const approved = new Promise<void>((r) => (release = r));
    const url = await serve(async (req, res, body) => {
      if (req.url === "/v1/runs" && req.method === "POST") {
        res.writeHead(202, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ run_id: "hr-1", status: "queued", ...(body ? {} : {}) }));
      }
      if (req.url === "/v1/runs/hr-1/approval") {
        approvals.push(body);
        release();
        return void res.end(JSON.stringify({ ok: true }));
      }
      if (req.url === "/v1/runs/hr-1/events") {
        const send = sse(res);
        send({ event: "run.started", run_id: "hr-1" });
        send({ event: "reasoning.available", text: "I need to clean up." });
        send({ event: "subagent.start", subagent_id: "sub-1", goal: "Find old files" });
        send({ event: "tool.started", tool: "terminal", preview: "ls /tmp", tool_call_id: "tc1" });
        send({ event: "tool.completed", tool: "terminal", duration: 0.25, error: false, preview: "a.log b.log", tool_call_id: "tc1" });
        send({ event: "subagent.complete", subagent_id: "sub-1", status: "completed", summary: "2 files" });
        send({ event: "approval.request", command: "rm /tmp/a.log", description: "Delete a file", choices: ["once", "session", "always", "deny"], request_id: "ap-1" });
        await approved;
        send({ event: "message.delta", delta: "Deleted a.log." });
        send({ event: "run.completed", output: "Deleted a.log.", usage: { input_tokens: 40, output_tokens: 6, total_tokens: 46 } });
        return void res.end();
      }
      res.statusCode = 404;
      res.end();
    });
    const asked: any[] = [];
    const { chunks } = await run({ id: "hermes", name: "Hermes", protocol: "hermes", url, apiKey: "k" }, { ask: async (req) => (asked.push(req), { approved: true, remember: "session" }) });
    expect(asked[0]).toMatchObject({ kind: "tool-approval", serverName: "Hermes", input: { command: "rm /tmp/a.log", description: "Delete a file" } });
    expect(approvals[0]).toEqual({ choice: "session", request_id: "ap-1" });
    expect(chunks.find((c) => c.type === "agent-step")).toMatchObject({ id: "sub-1", name: "Find old files", kind: "subagent" });
    expect(chunks.find((c) => c.type === "tool-call")).toMatchObject({ id: "tc1", name: "terminal", stepId: "sub-1" });
    expect(chunks.find((c) => c.type === "tool-result")).toMatchObject({ id: "tc1", output: "a.log b.log", durationMs: 250 });
    const finish = chunks.at(-1) as any;
    expect(finish.usage).toEqual({ inputTokens: 40, outputTokens: 6, totalTokens: 46 });
    expect(finish.messages[0].content[0].text).toBe("Deleted a.log.");
    expect(finish.messages[0].providerOptions.moka.sessionId).toMatch(/^moka-/);
  });
});

describe("OpenAI-compatible agents", () => {
  it("shows tool progress frames as tool cards", async () => {
    const url = await serve((req, res) => {
      const send = sse(res);
      send({ tool: "web_search", label: "Searching", toolCallId: "p1", status: "running" }, "hermes.tool.progress");
      send({ tool: "web_search", toolCallId: "p1", status: "completed" }, "hermes.tool.progress");
      send({ choices: [{ delta: { content: "Here you go." } }] });
      res.write("data: [DONE]\n\n");
      res.end();
    });
    const { chunks } = await run({ id: "oa", name: "Agent", protocol: "openai-agent", url, model: "hermes-agent" });
    expect(chunks.find((c) => c.type === "tool-call")).toMatchObject({ id: "p1", name: "web_search" });
    expect(chunks.find((c) => c.type === "tool-result")).toMatchObject({ id: "p1", isError: false });
    expect(chunks.find((c) => c.type === "text")).toMatchObject({ text: "Here you go." });
  });
});

describe("LangGraph time-travel and breakpoints", () => {
  it("forks from a checkpoint with no new input", async () => {
    const runs: any[] = [];
    const url = await serve((req, res, body) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/threads/th-1/state") return void res.end(JSON.stringify({ values: {}, next: [], checkpoint: { checkpoint_id: "cp-new" }, tasks: [] }));
      if (req.url === "/threads/th-1/runs/stream") {
        runs.push(body);
        sse(res)([{ type: "AIMessageChunk", content: "Took the other path." }, {}], "messages");
        return void res.end();
      }
      res.statusCode = 404;
      res.end("{}");
    });
    const previous = { role: "assistant", content: [{ type: "text", text: "Hi" }], providerOptions: { moka: { threadId: "th-1", assistantId: "a-1" } } };
    const bus = new EventBus();
    const chunks: ChatChunk[] = [];
    for await (const c of runRemoteAgent({ runId: "r2", agent: { id: "lg", name: "G", protocol: "langgraph", url }, workspace: { id: "w", name: "W", mcpServerIds: [], skillIds: [] } as any, messages: [{ role: "user", content: "hi" }, previous as any], servers: [], catalogs: [], mcp: {} as any, bus, checkpointId: "cp-3" })) chunks.push(c);
    expect(runs[0]).toMatchObject({ input: null, checkpoint_id: "cp-3" });
    expect(chunks.filter((c) => c.type === "text").map((c: any) => c.text).join("")).toBe("Took the other path.");
  });

  it("pauses at a node breakpoint and continues when you say so", async () => {
    const runs: any[] = [];
    const url = await serve((req, res, body) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/assistants/search") return void res.end(JSON.stringify([{ assistant_id: "a-1", graph_id: "g" }]));
      if (req.url === "/threads") return void res.end(JSON.stringify({ thread_id: "th-2" }));
      if (req.url === "/threads/th-2/state") return void res.end(JSON.stringify(runs.length === 1 ? { values: {}, next: ["book"], checkpoint: { checkpoint_id: "cp-1" }, tasks: [{ id: "t", name: "book", interrupts: [] }] } : { values: {}, next: [], checkpoint: { checkpoint_id: "cp-2" }, tasks: [] }));
      if (req.url === "/threads/th-2/runs/stream") {
        runs.push(body);
        sse(res)([{ type: "AIMessageChunk", content: runs.length === 1 ? "Ready to book. " : "Booked." }, {}], "messages");
        return void res.end();
      }
      res.statusCode = 404;
      res.end("{}");
    });
    const asked: any[] = [];
    const { chunks } = await run({ id: "lg", name: "G", protocol: "langgraph", url, interruptBefore: ["book"] }, { ask: async (req) => (asked.push(req), { action: "accept", content: {} }) });
    expect(runs[0].interrupt_before).toEqual(["book"]);
    expect(asked[0].message).toContain("Paused before book (breakpoint)");
    expect(runs[1]).toMatchObject({ input: null });
    expect(runs[1].command).toBeUndefined();
    expect(chunks.filter((c) => c.type === "text").map((c: any) => c.text).join("")).toBe("Ready to book. Booked.");
  });
});

describe("connect by URL", () => {
  it("recognises LangGraph, Mastra, Hermes, A2A, AG-UI and OpenAI-style agents", async () => {
    const { detectAgent } = await import("../src/index.js");
    const langgraph = await serve((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/info") return void res.end(JSON.stringify({ version: "0.4" }));
      if (req.url === "/assistants/search") return void res.end(JSON.stringify([{ assistant_id: "a1", graph_id: "travel" }]));
      res.statusCode = 404;
      res.end("{}");
    });
    expect(await detectAgent(langgraph)).toMatchObject({ protocol: "langgraph", name: "travel (LangGraph)", assistants: [{ assistant_id: "a1" }] });
    const hermes = await serve((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/capabilities") return void res.end(JSON.stringify({ object: "hermes.api_server.capabilities", platform: "hermes-agent" }));
      res.statusCode = 404;
      res.end("{}");
    });
    expect(await detectAgent(`${hermes}/v1`)).toMatchObject({ protocol: "hermes", url: hermes });
    const mastra = await serve((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/agents") return void res.end(JSON.stringify({ travelAgent: { id: "travelAgent", name: "Travel agent", instructions: "…", tools: {} }, hotelAgent: { id: "hotelAgent", name: "Hotel agent", instructions: "…" } }));
      res.statusCode = 404;
      res.end("{}");
    });
    expect(await detectAgent(mastra)).toMatchObject({ protocol: "a2a", name: "Travel agent (Mastra)", url: `${mastra}/api/.well-known/travelAgent/agent-card.json`, evidence: expect.stringContaining("hotelAgent") });
    const a2a = await serve((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/.well-known/agent-card.json") return void res.end(JSON.stringify({ name: "Support", skills: [], capabilities: {} }));
      res.statusCode = 404;
      res.end("{}");
    });
    expect(await detectAgent(a2a)).toMatchObject({ protocol: "a2a", name: "Support", url: `${a2a}/.well-known/agent-card.json` });
    const agui = await serve((req, res) => {
      if (req.method === "POST" && req.url === "/agent") {
        sse(res)({ type: "RUN_STARTED" });
        return void res.end();
      }
      res.statusCode = 404;
      res.end("{}");
    });
    expect(await detectAgent(`${agui}/agent`)).toMatchObject({ protocol: "ag-ui", url: `${agui}/agent` });
    const openai = await serve((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/models") return void res.end(JSON.stringify({ data: [{ id: "hermes-agent" }] }));
      res.statusCode = 404;
      res.end("{}");
    });
    expect(await detectAgent(openai)).toMatchObject({ protocol: "openai-agent", url: `${openai}/v1` });
    await expect(detectAgent("not a url")).rejects.toThrow(/isn't a URL/);
  });
});
