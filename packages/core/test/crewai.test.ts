import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { EventBus, runRemoteAgent, type AgentConfig, type ChatChunk } from "../src/index.js";

// CrewAI over AG-UI, replayed from event streams recorded from a real
// `ag-ui-crewai` 1.0 server (crewai 1.15): a Flow that runs a two-agent crew
// and pauses on @human_feedback, and the crew chat endpoint.

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "crewai");
const replay = (name: string) => readFileSync(path.join(fixtures, name), "utf8");

let servers: Server[] = [];
afterEach(() => {
  for (const s of servers) s.close();
  servers = [];
});

async function serve(pick: (body: any) => string): Promise<{ url: string; bodies: any[] }> {
  const bodies: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    bodies.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(replay(pick(body)));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, bodies };
}

async function run(url: string, ask?: (req: any) => Promise<any>) {
  const agent: AgentConfig = { id: "crew", name: "Trip crew", protocol: "ag-ui", url };
  const chunks: ChatChunk[] = [];
  for await (const c of runRemoteAgent({
    runId: "r1",
    agent,
    workspace: { id: "w", name: "W", mcpServerIds: [], skillIds: [], agentId: "crew" } as any,
    messages: [{ role: "user", content: "Plan a trip SFO to JFK on Dec 4" }],
    servers: [],
    catalogs: [],
    mcp: {} as any,
    bus: new EventBus(),
    ...(ask ? { ask } : {}),
  }))
    chunks.push(c);
  const text = chunks.filter((c) => c.type === "text").map((c: any) => c.text).join("");
  return { chunks, text };
}

describe("CrewAI Flow (ag-ui-crewai)", () => {
  it("shows the crew's steps, asks for the human feedback with what to review, and resumes", async () => {
    const { url, bodies } = await serve((body) => (body.resume ? "flow-resume-approved.sse" : "flow-run.sse"));
    const asked: any[] = [];
    const { chunks, text } = await run(url, async (req) => (asked.push(req), { action: "accept", content: { answer: "approved" } }));

    // Steps nested as the bridge attributes them: flow method › crew › agent.
    const started = chunks.filter((c): c is Extract<ChatChunk, { type: "agent-step" }> => c.type === "agent-step" && c.phase === "start");
    expect(started.slice(0, 4).map((s) => [s.name, s.kind])).toEqual([
      ["plan_trip", "node"],
      ["crew", "flow"],
      ["Flight researcher", "agent"],
      ["Trip writer", "agent"],
    ]);
    const researcher = started.find((s) => s.name === "Flight researcher")!;
    expect(chunks.find((c) => c.type === "tool-call")).toMatchObject({ name: "search_flights", input: { route: "SFO-JFK" }, stepId: researcher.id });

    // The question, the plan to review, and the outcomes as choices.
    expect(asked[0].message).toMatch(/^Book this trip\?\n\nFly B6 416/);
    expect(asked[0].requestedSchema.properties.answer).toMatchObject({ type: "string", enum: ["approved", "rejected"] });
    expect(bodies[1].resume).toEqual([{ interruptId: "fx1", status: "resolved", payload: "approved" }]);
    expect(chunks.find((c) => c.type === "interrupt")).toMatchObject({ title: "Book this trip?", status: "answered", answer: "approved" });

    // The flow's replies arrive as messages in its state, each shown once.
    expect(text).toBe("Here's the plan: Fly B6 416 SFO→JFK on Dec 4 at 09:30 for $259, then a taxi to Midtown.\n\nBooked B6 416. Confirmation MKA7Q2.");
    expect(started.map((s) => s.name)).toContain("book");

    // The State tab gets the flow's own fields, not the chat the bridge keeps in state.
    const states = chunks.filter((c): c is Extract<ChatChunk, { type: "agent-state" }> => c.type === "agent-state");
    expect(states.at(-1)!.values).toMatchObject({ status: "booked", plan: expect.stringContaining("B6 416") });
    expect(states.every((s) => !("messages" in (s.values as object)) && !("copilotkit" in (s.values as object)))).toBe(true);
  });
});

describe("CrewAI crew chat (ag-ui-crewai)", () => {
  it("shows the crew run under the chat, closes the crew call with its output, and doesn't repeat the reply", async () => {
    const { url } = await serve(() => "crew-chat.sse");
    const { chunks, text } = await run(url);
    const steps = chunks.filter((c): c is Extract<ChatChunk, { type: "agent-step" }> => c.type === "agent-step" && c.phase === "start");
    expect(steps.map((s) => s.name)).toEqual(["chat", "TripCrew", "Flight researcher", "Trip writer"]);
    const results = chunks.filter((c): c is Extract<ChatChunk, { type: "tool-result" }> => c.type === "tool-result");
    const crewCall = chunks.find((c) => c.type === "tool-call" && c.name === "TripCrew") as any;
    expect(results.find((r) => r.id === crewCall.id)).toMatchObject({ output: "Fly B6 416 SFO→JFK on Dec 4 at 09:30 for $259, then a taxi to Midtown.", isError: false });
    // Streamed once as text, then repeated under another id in MESSAGES_SNAPSHOT: shown once.
    expect(text).toBe("The crew's plan: Fly B6 416 SFO→JFK on Dec 4 at 09:30 for $259, then a taxi to Midtown.");
  });
});
