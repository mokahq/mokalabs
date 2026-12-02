import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { canSteer, EventBus, parseDelegationReport, runRemoteAgent, steerAgentRun, type AgentConfig, type ChatChunk } from "../src/index.js";

// Hermes Agent's API server, as recorded from a real `hermes gateway`: the
// canonical session authority (git main) and the legacy mode of Hermes 0.19.

let servers: Server[] = [];
afterEach(() => {
  for (const s of servers) s.close();
  servers = [];
});

interface Row {
  id: number;
  role: string;
  content?: string | null;
  tool_call_id?: string | null;
  tool_calls?: unknown;
  tool_name?: string | null;
  display_kind?: string | null;
}

/** A fake Hermes: `script` writes a run's events; rows are its sessions' transcripts. */
function fakeHermes(options: {
  features?: Record<string, unknown>;
  script: (send: (e: Record<string, unknown>) => void, ctx: { body: any; posted: Promise<any>; rows: Row[]; addRow: (r: Omit<Row, "id">) => number }) => Promise<void>;
  rows?: Record<string, Row[]>;
}) {
  const requests: Array<{ method: string; url: string; body: any }> = [];
  const sessions: Record<string, Row[]> = options.rows ?? {};
  let nextId = 100;
  let postedResolve: (b: any) => void = () => undefined;
  let posted = new Promise<any>((r) => (postedResolve = r));
  const handler = async (req: IncomingMessage, res: ServerResponse, body: any) => {
    const url = req.url ?? "";
    requests.push({ method: req.method ?? "GET", url, body });
    const json = (status: number, x: unknown) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(x)));
    if (url === "/v1/capabilities") return json(200, { object: "hermes.api_server.capabilities", platform: "hermes-agent", features: { run_submission: true, run_events_sse: true, ...options.features } });
    if (url === "/v1/runs" && req.method === "POST") {
      current = body;
      return json(202, { run_id: "run_1", status: "started" });
    }
    const m = /^\/api\/sessions\/([^/?]+)\/messages/.exec(url);
    if (m) return sessions[decodeURIComponent(m[1]!)] ? json(200, { object: "list", data: sessions[decodeURIComponent(m[1]!)] }) : json(404, { error: "not found" });
    if (/\/v1\/runs\/run_1\/(approval|clarify|steer|stop)$/.test(url)) {
      postedResolve({ url, body });
      posted = new Promise<any>((r) => (postedResolve = r));
      return json(200, { status: "resolved" });
    }
    if (url === "/v1/runs/run_1/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (e: Record<string, unknown>) => res.write(`data: ${JSON.stringify({ run_id: "run_1", timestamp: Date.now() / 1000, ...e })}\n\n`);
      const sid = String(current?.session_id);
      const rows = (sessions[sid] ??= []);
      await options.script(send, { body: current, posted, rows, addRow: (r) => (rows.push({ id: ++nextId, ...r }), nextId) });
      return void res.end();
    }
    json(404, {});
  };
  let current: any;
  return { handler, requests, sessions };
}

async function start(fake: ReturnType<typeof fakeHermes>): Promise<string> {
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    await fake.handler(req, res, raw ? JSON.parse(raw) : undefined);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function run(url: string, options: { ask?: (req: any) => Promise<any>; messages?: any[]; runId?: string; during?: (runId: string) => Promise<void> } = {}) {
  const agent: AgentConfig = { id: "hermes", name: "Hermes", protocol: "hermes", url, apiKey: "k" };
  const bus = new EventBus();
  const chunks: ChatChunk[] = [];
  const runId = options.runId ?? "r1";
  for await (const c of runRemoteAgent({
    runId,
    agent,
    workspace: { id: "w", name: "W", mcpServerIds: [], skillIds: [], agentId: agent.id } as any,
    messages: options.messages ?? [{ role: "user", content: "please clean the build folder" }],
    servers: [],
    catalogs: [],
    mcp: {} as any,
    bus,
    ...(options.ask ? { ask: options.ask as any } : {}),
  })) {
    chunks.push(c);
    if (c.type === "start" && options.during) void options.during(runId);
  }
  return { chunks, events: bus.history(), text: chunks.filter((c) => c.type === "text").map((c: any) => c.text).join("") };
}

const finishMeta = (chunks: ChatChunk[]) => ((chunks.at(-1) as any).messages[0].providerOptions.moka as Record<string, unknown>);

describe("Hermes (canonical session authority)", () => {
  it("answers an approval with its exact prompt id and generation, and fills tool cards from the transcript", async () => {
    const fake = fakeHermes({
      features: { run_steer: true },
      script: async (send, { posted, addRow }) => {
        addRow({ role: "user", content: "please clean the build folder" });
        send({ event: "tool.started", tool: "terminal", preview: "ls -la", tool_call_id: "call_1" });
        send({ event: "tool.completed", tool: "terminal", duration: 0, error: false, tool_call_id: "call_1", preview: "" });
        send({ event: "tool.started", tool: "terminal", preview: "rm -rf ./build", tool_call_id: "call_2" });
        send({ event: "approval.request", kind: "approval", prompt_id: "7d49", execution_generation: 1, command: "rm -rf ./build", description: "recursive delete", choices: ["once", "deny", "session", "always"] });
        await posted;
        send({ event: "tool.completed", tool: "terminal", duration: 0.2, error: false, tool_call_id: "call_2", preview: "" });
        addRow({ role: "assistant", tool_calls: JSON.stringify([{ id: "call_1", type: "function", function: { name: "terminal", arguments: '{"command":"ls -la"}' } }]) });
        addRow({ role: "tool", tool_call_id: "call_1", tool_name: "terminal", content: '{"output": "build\\nsrc", "exit_code": 0}' });
        addRow({ role: "assistant", tool_calls: [{ id: "call_2", type: "function", function: { name: "terminal", arguments: '{"command":"rm -rf ./build"}' } }] });
        addRow({ role: "tool", tool_call_id: "call_2", tool_name: "terminal", content: '{"output": "", "exit_code": 0, "approval": "approved by the user"}' });
        for (const w of ["Done", ", removed ", "build."]) send({ event: "message.delta", delta: w });
        addRow({ role: "assistant", content: "Done, removed build." });
        send({ event: "run.completed", output: "Done, removed build.", usage: { input_tokens: 385, output_tokens: 60, total_tokens: 445 }, completed: true, partial: false, interrupted: false });
      },
    });
    const url = await start(fake);
    const asked: any[] = [];
    const { chunks, text } = await run(url, { ask: async (req) => (asked.push(req), { approved: true, remember: "session" }) });

    expect(asked[0]).toMatchObject({ kind: "tool-approval", tool: "terminal", input: { command: "rm -rf ./build", description: "recursive delete" } });
    const approval = fake.requests.find((r) => r.url.endsWith("/approval"))!;
    expect(approval.body).toEqual({ request_id: "7d49", execution_generation: 1, choice: "session" });
    expect(fake.requests.find((r) => r.url === "/v1/runs")!.body).toMatchObject({ input: "please clean the build folder", session_id: expect.stringMatching(/^moka-/) });
    expect(chunks.find((c) => c.type === "interrupt")).toMatchObject({ status: "answered", answer: "session", title: "Run `rm -rf ./build`? (recursive delete)" });
    // The stream's empty previews are replaced by the transcript's results, with the full arguments.
    const results = chunks.filter((c): c is Extract<ChatChunk, { type: "tool-result" }> => c.type === "tool-result");
    expect(results.at(-2)).toMatchObject({ id: "call_1", output: '{"output": "build\\nsrc", "exit_code": 0}', input: { command: "ls -la" } });
    expect(results.at(-1)).toMatchObject({ id: "call_2", durationMs: 200, input: { command: "rm -rf ./build" } });
    expect(text).toBe("Done, removed build.");
    expect(finishMeta(chunks)).toMatchObject({ sessionId: expect.stringMatching(/^moka-/), lastMessageId: 106 });
  });

  it("asks Hermes's clarifying question as a form and answers it", async () => {
    const fake = fakeHermes({
      script: async (send, { posted }) => {
        send({ event: "tool.started", tool: "clarify", preview: "Which city should I plan for?", tool_call_id: "call_1" });
        send({ event: "clarify.request", kind: "clarify", prompt_id: "d61f", execution_generation: 1, question: 'Which city should I plan for?\nReply "skip" to skip this question.', choices: ["Paris (Recommended)", "Tokyo"], multi_select: false });
        await posted;
        send({ event: "run.completed", output: "Tokyo it is." });
      },
    });
    const url = await start(fake);
    const asked: any[] = [];
    const { chunks } = await run(url, { ask: async (req) => (asked.push(req), { action: "accept", content: { answer: "Tokyo" } }) });
    expect(asked[0]).toMatchObject({ kind: "elicitation", requestedSchema: { properties: { answer: { enum: ["Paris (Recommended)", "Tokyo"] } } } });
    expect(asked[0].message).toMatch(/^Which city should I plan for\?/);
    expect(asked[0].message).not.toContain("skip");
    expect(fake.requests.find((r) => r.url.endsWith("/clarify"))!.body).toEqual({ request_id: "d61f", execution_generation: 1, answer: "Tokyo" });
    expect(chunks.find((c) => c.type === "interrupt")).toMatchObject({ status: "answered", answer: "Tokyo" });
  });

  it("waits for background subagents and shows each report under its subagent", async () => {
    let sid = "";
    const fake = fakeHermes({
      script: async (send, { body, addRow, rows }) => {
        sid = body.session_id;
        send({ event: "tool.started", tool: "delegate_task", preview: "Summarise the folder", tool_call_id: "call_9" });
        send({ event: "tool.completed", tool: "delegate_task", duration: 0, error: false, tool_call_id: "call_9", preview: "" });
        addRow({ role: "assistant", tool_calls: [{ id: "call_9", function: { name: "delegate_task", arguments: '{"goal":"Summarise the folder"}' } }] });
        addRow({ role: "tool", tool_call_id: "call_9", tool_name: "delegate_task", content: '{"status": "dispatched", "mode": "background", "count": 1, "delegation_id": "deleg_aa", "goals": ["Summarise the folder"]}' });
        send({ event: "run.completed", output: "A subagent is on it." });
        // The report lands in the session a little later.
        setTimeout(() => {
          rows.push({ id: 900, role: "user", display_kind: "async_delegation_complete", content: "[ASYNC DELEGATION BATCH COMPLETE — deleg_aa]\nA background fan-out unit…\n\n--- ✓ TASK 1/1: Summarise the folder  (status=completed, api_calls=1, 0.12s) ---\nThe folder has a README and src.\nFull live transcript (complete tool/assistant trace): /tmp/x.log" });
        }, 300);
      },
    });
    const url = await start(fake);
    const { chunks } = await run(url, { messages: [{ role: "user", content: "please delegate a research task" }] });
    const steps = chunks.filter((c) => c.type === "agent-step") as any[];
    expect(steps.map((s) => [s.phase, s.id, s.name, s.kind])).toEqual([
      ["start", "deleg_aa:1", "Summarise the folder", "subagent"],
      ["end", "deleg_aa:1", "Summarise the folder", "subagent"],
    ]);
    expect(chunks.find((c) => c.type === "text" && c.stepId === "deleg_aa:1")).toMatchObject({ text: "\n\nThe folder has a README and src." });
    expect(sid).toMatch(/^moka-/);
    expect(finishMeta(chunks).lastMessageId).toBe(900);
  });

  it("starts a branch with the chat's history when the session has moved on (a retry or an edit)", async () => {
    const fake = fakeHermes({
      rows: {
        "moka-old": [
          { id: 1, role: "user", content: "hello" },
          { id: 2, role: "assistant", content: "You said: hello" },
          { id: 3, role: "user", content: "second" },
          { id: 4, role: "assistant", content: "You said: second" },
        ],
      },
      script: async (send, { body }) => send({ event: "run.completed", output: `You said: ${body.input}` }),
    });
    const url = await start(fake);
    const messages = [
      { role: "user", content: "hello" },
      { role: "assistant", content: [{ type: "text", text: "You said: hello" }], providerOptions: { moka: { sessionId: "moka-old", lastMessageId: 2 } } },
      { role: "user", content: "edited second" },
    ];
    const { chunks } = await run(url, { messages });
    const created = fake.requests.find((r) => r.url === "/v1/runs")!.body;
    expect(created.session_id).not.toBe("moka-old");
    expect(created.conversation_history).toEqual([
      { role: "user", content: "hello" },
      { role: "assistant", content: "You said: hello" },
    ]);
    expect(finishMeta(chunks)).toMatchObject({ history: true, sessionId: created.session_id });

    // Continuing the same session doesn't branch.
    const same = [{ role: "user", content: "hello" }, { role: "assistant", content: [{ type: "text", text: "x" }], providerOptions: { moka: { sessionId: "moka-old", lastMessageId: 4 } } }, { role: "user", content: "third" }];
    fake.requests.length = 0;
    await run(url, { messages: same });
    expect(fake.requests.find((r) => r.url === "/v1/runs")!.body).toEqual({ input: "third", session_id: "moka-old" });
  });

  it("steers a running run and shows it in the chat", async () => {
    const fake = fakeHermes({
      features: { run_steer: true },
      script: async (send, { posted }) => {
        send({ event: "message.delta", delta: "Counting: one, " });
        await posted;
        send({ event: "run.steered", accepted: true, seq: 4 });
        send({ event: "message.delta", delta: "two." });
        send({ event: "message.delta", delta: "Hi!" });
        send({ event: "run.completed", output: "Hi!" });
      },
    });
    const url = await start(fake);
    const { chunks, text } = await run(url, {
      runId: "r-steer",
      during: async (runId) => {
        await new Promise((r) => setTimeout(r, 150));
        expect(canSteer(runId)).toBe(true);
        expect(await steerAgentRun(runId, "also say hi")).toBe(true);
      },
    });
    expect(fake.requests.find((r) => r.url.endsWith("/steer"))!.body).toEqual({ input: "also say hi" });
    expect(chunks.find((c) => c.type === "interrupt")).toMatchObject({ kind: "steer", title: "also say hi" });
    expect(text).toBe("Counting: one, two.\n\nHi!");
    expect(canSteer("r-steer")).toBe(false);
  });
});

describe("Hermes 0.19 (legacy API server)", () => {
  it("pairs tool results without call ids, drops the reply echoed as reasoning, and shows subagents that ran in the turn", async () => {
    const fake = fakeHermes({
      script: async (send, { posted, addRow }) => {
        send({ event: "tool.started", tool: "terminal", preview: "rm -rf ./build" });
        send({ event: "approval.request", command: "rm -rf ./build", description: "recursive delete", choices: ["once", "deny", "session", "always"] });
        await posted;
        send({ event: "tool.completed", tool: "terminal", duration: 0.14, error: false });
        send({ event: "tool.started", tool: "delegate_task", preview: "Summarise the folder" });
        send({ event: "tool.completed", tool: "delegate_task", duration: 0.5, error: false });
        addRow({ role: "assistant", tool_calls: [{ id: "call_7", function: { name: "terminal", arguments: '{"command":"rm -rf ./build"}' } }] });
        addRow({ role: "tool", tool_call_id: "call_7", tool_name: "terminal", content: '{"exit_code": 0}' });
        addRow({ role: "assistant", tool_calls: [{ id: "call_8", function: { name: "delegate_task", arguments: '{"goal":"Summarise the folder"}' } }] });
        addRow({ role: "tool", tool_call_id: "call_8", tool_name: "delegate_task", content: '{"results": [{"task_index": 0, "status": "completed", "summary": "README and src"}]}' });
        send({ event: "reasoning.available", text: "Removed build. The folder has a README and src." });
        send({ event: "run.completed", output: "Removed build. The folder has a README and src." });
      },
    });
    const url = await start(fake);
    const { chunks, text } = await run(url, { ask: async () => ({ approved: true }) });
    expect(fake.requests.find((r) => r.url.endsWith("/approval"))!.body).toEqual({ choice: "once" });
    const calls = chunks.filter((c) => c.type === "tool-call") as any[];
    expect(calls.map((c) => c.id)).toEqual(["terminal_1", "delegate_task_2"]);
    const results = chunks.filter((c) => c.type === "tool-result") as any[];
    expect(results.map((r) => r.id)).toEqual(["terminal_1", "delegate_task_2", "terminal_1", "delegate_task_2"]);
    expect(results[2]).toMatchObject({ output: '{"exit_code": 0}', input: { command: "rm -rf ./build" } });
    expect(chunks.some((c) => c.type === "reasoning")).toBe(false);
    expect(text).toBe("Removed build. The folder has a README and src.");
    expect(chunks.filter((c) => c.type === "agent-step").map((s: any) => [s.phase, s.name])).toEqual([
      ["start", "Summarise the folder"],
      ["end", "Summarise the folder"],
    ]);
    expect(canSteer("r1")).toBe(false);
  });
});

describe("parseDelegationReport", () => {
  it("splits a batch report into its tasks", () => {
    const text = "[ASYNC DELEGATION BATCH COMPLETE — deleg_1]\nintro\n\n--- ✓ TASK 1/2: Read the docs  (status=completed, api_calls=1, 0.1s) ---\nDocs are fine.\nFull live transcript (complete tool/assistant trace): /x/0.log\n\n--- ✗ TASK 2/2: Run the tests  (status=failed, api_calls=2, 3.0s) ---\nTests failed: 2.\n";
    expect(parseDelegationReport(text)).toEqual([
      { index: 1, goal: "Read the docs", status: "completed", report: "Docs are fine." },
      { index: 2, goal: "Run the tests", status: "failed", report: "Tests failed: 2." },
    ]);
  });
});
