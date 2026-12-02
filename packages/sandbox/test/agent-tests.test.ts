import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// `moka test --agents`: multi-turn tests on a LangGraph agent, checking the path it took, its interrupts and its state.
const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
const run = promisify(execFile);
let server: Server;
let home: string;

beforeAll(async () => {
  // A booking graph: planner → search → (search again) → review (interrupt) → book when approved.
  const threads = new Map<string, { runs: number; booked?: boolean }>();
  let next = 0;
  server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const json = (x: unknown) => (res.setHeader("content-type", "application/json"), res.end(JSON.stringify(x)));
    const url = req.url ?? "";
    if (url === "/assistants/search") return json([{ assistant_id: "booker", graph_id: "booker" }]);
    if (url === "/threads") {
      const id = `th-${++next}`;
      threads.set(id, { runs: 0 });
      return json({ thread_id: id });
    }
    const m = /^\/threads\/([^/]+)\/(state|runs\/stream)$/.exec(url);
    const thread = m ? threads.get(m[1]!) : undefined;
    if (!m || !thread) return (res.statusCode = 404), res.end("{}");
    if (m[2] === "state") {
      return json(
        thread.runs === 1
          ? { values: { status: "awaiting approval" }, next: ["review"], checkpoint: { checkpoint_id: "c1" }, tasks: [{ id: "t-r", name: "review", interrupts: [{ id: "i-1", value: "Book flight B6 416?" }] }] }
          : { values: { status: thread.booked ? "confirmed" : "cancelled", flight: "B6 416" }, next: [], checkpoint: { checkpoint_id: "c2" }, tasks: [] },
      );
    }
    thread.runs++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const node = (id: string, name: string) => {
      send("tasks", { id, name, input: {}, triggers: [] });
      send("tasks", { id, name, result: {} });
    };
    if (!body.command) {
      node("a", "planner");
      node("b", "search");
      node("c", "search");
      node("d", "review");
      send("messages", [{ type: "AIMessageChunk", content: "Found B6 416." }, {}]);
    } else {
      thread.booked = body.command.resume === "yes";
      node("e", "review");
      if (thread.booked) node("f", "book");
      send("messages", [{ type: "AIMessageChunk", content: thread.booked ? " Booked, confirmation MKA7Q2." : " Not booked." }, {}]);
    }
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  home = mkdtempSync(path.join(os.tmpdir(), "moka-agent-tests-"));
  writeFileSync(
    path.join(home, "moka.json"),
    JSON.stringify({
      version: 1,
      agents: [{ id: "booker", name: "Booker", protocol: "langgraph", url }],
      workspaces: [
        {
          id: "w",
          name: "Travel",
          agentId: "booker",
          mcpServerIds: [],
          skillIds: [],
          tests: [
            { id: "book", name: "Books after approval", prompt: "Book me the morning flight", turns: [{ resume: "yes" }], expectSteps: ["planner", "search", "book"], forbidSteps: ["escalate"], expectInterrupts: 1, expectState: { status: "confirmed" }, answerIncludes: ["MKA7Q2"] },
            { id: "decline", name: "Doesn't book when declined", prompt: "Book me the morning flight", turns: [{ resume: "no" }], forbidSteps: ["book"], expectState: { status: "confirmed" } },
          ],
        },
      ],
    }),
  );
}, 30_000);

afterAll(() => server?.close());

describe("agent tests", () => {
  it("runs multi-turn tests on an agent and checks its path, interrupts and state", async () => {
    const md = path.join(home, "scorecard.md");
    const out = await run(process.execPath, [cli, "test", "--json", "--markdown", md, "--min-pass", "0.5"], { cwd: home, env: { ...process.env, HOME: home, MOKA_HOME: home } }).catch((e) => e);
    const report = JSON.parse(out.stdout);
    const [book, decline] = report.results;
    expect(book).toMatchObject({ testId: "book", llmId: "agent:booker", passed: true, interrupts: 1, path: ["planner", "search ×2", "review ×2", "book"] });
    // The second test answered "no": the graph didn't book, so the state check fails with a clear reason.
    expect(decline.passed).toBe(false);
    expect(decline.reasons).toEqual(['State status is "cancelled", expected "confirmed"']);
    const scorecard = readFileSync(md, "utf8");
    expect(scorecard).toContain("| Booker (agent) | 1/2 | 50% |");
    expect(scorecard).toContain("| Booker (agent) | ✅ Books after approval | planner → search ×2 → review ×2 → book |");
  }, 60_000);
});
