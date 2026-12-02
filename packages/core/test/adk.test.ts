import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { EventBus, runRemoteAgent, type AgentConfig, type ChatChunk } from "../src/index.js";

// Google ADK (google-adk 2.15), replayed from exchanges recorded between Moka
// and a real agent: a travel agent with a tool that needs confirmation
// (require_confirmation) and a hotel sub-agent, served with `to_a2a` (A2A) and
// `ag-ui-adk` (AG-UI). Each file holds a booking (approved) and a hotel hand-off.

interface Exchange {
  method: string;
  url: string;
  contentType: string;
  response: string;
}
const fixture = (name: string): Exchange[] => JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "adk", name), "utf8"));

let servers: Server[] = [];
afterEach(() => {
  for (const s of servers) s.close();
  servers = [];
});

/** Answers each request with the next recorded response (the agent card whenever it's asked for). */
async function replay(exchanges: Exchange[]): Promise<{ url: string; requests: any[] }> {
  const posts = exchanges.filter((x) => x.method === "POST");
  const card = exchanges.find((x) => x.method === "GET");
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const next = req.method === "GET" ? card : posts.shift();
    if (req.method !== "GET") requests.push(JSON.parse(raw));
    if (!next) return void ((res.statusCode = 404), res.end());
    res.writeHead(200, { "content-type": next.contentType });
    res.end(next.response);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

async function run(agent: AgentConfig, prompt: string, ask?: (req: any) => Promise<any>) {
  const chunks: ChatChunk[] = [];
  for await (const c of runRemoteAgent({
    runId: "r1",
    agent,
    workspace: { id: "w", name: "W", mcpServerIds: [], skillIds: [], agentId: agent.id } as any,
    messages: [{ role: "user", content: prompt }],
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

const of = <T extends ChatChunk["type"]>(chunks: ChatChunk[], type: T) => chunks.filter((c): c is Extract<ChatChunk, { type: T }> => c.type === type);

describe("Google ADK over A2A (to_a2a)", () => {
  it("shows ADK's function calls as tool cards, asks for the tool confirmation on its card, and answers it in the task", async () => {
    const { url, requests } = await replay(fixture("a2a.json"));
    const agent: AgentConfig = { id: "adk", name: "ADK", protocol: "a2a", url: `${url}/.well-known/agent-card.json` };
    const asked: any[] = [];
    const { chunks, text } = await run(agent, "Book me a flight SFO to JFK", async (req) => (asked.push(req), { approved: true }));

    const calls = of(chunks, "tool-call");
    expect(calls.map((c) => [c.name, c.input])).toEqual([
      ["search_flights", { route: "SFO-JFK" }],
      ["book_flight", { flight: "B6 416" }],
    ]);
    const book = calls[1]!;
    // The approval is about book_flight, on its card.
    expect(asked).toEqual([expect.objectContaining({ kind: "tool-approval", toolCallId: book.id, tool: "book_flight", input: { flight: "B6 416" } })]);
    // ...and goes back as ADK's function_response for adk_request_confirmation, in the same task.
    const answer = requests[1].params.message;
    expect(answer.taskId).toBeTruthy();
    expect(answer.parts).toEqual([{ kind: "data", data: { id: expect.stringMatching(/^adk-/), name: "adk_request_confirmation", response: { confirmed: true } }, metadata: { adk_type: "function_response" } }]);
    expect(of(chunks, "tool-result").find((r) => r.id === book.id)).toMatchObject({ output: { status: "booked", confirmation: "MKA7Q2" }, isError: false });
    // The final answer once, not again from the task's artifact.
    expect(text).toBe("B6 416 at 09:30 is the cheapest ($259). Booking it.\n\nBooked B6 416. Confirmation MKA7Q2.");
    expect(of(chunks, "agent-step").filter((s) => s.phase === "start").map((s) => s.name)).toEqual(["travel_agent"]);
    expect((chunks.at(-1) as any).usage.totalTokens).toBeGreaterThan(0);
  });

  it("shows the hand-off to a sub-agent as a step per agent", async () => {
    const recorded = fixture("a2a.json");
    const { url } = await replay([recorded[0]!, recorded[3]!]);
    const { chunks, text } = await run({ id: "adk", name: "ADK", protocol: "a2a", url: `${url}/.well-known/agent-card.json` }, "Find me a hotel in New York");
    const steps = of(chunks, "agent-step").filter((s) => s.phase === "start");
    expect(steps.map((s) => s.name)).toEqual(["travel_agent", "hotel_agent"]);
    expect(of(chunks, "tool-call").find((c) => c.name === "find_hotels")).toMatchObject({ stepId: steps[1]!.id });
    expect(text).toBe("Hotels near Midtown: The Jane ($189) or Arlo SoHo ($229).");
  });
});

describe("Google ADK over AG-UI (ag-ui-adk)", () => {
  it("asks for the tool confirmation on the call's card and answers adk_request_confirmation", async () => {
    const { url, requests } = await replay(fixture("agui.json"));
    const asked: any[] = [];
    const { chunks, text } = await run({ id: "adk", name: "ADK", protocol: "ag-ui", url: `${url}/agui` }, "Book me a flight SFO to JFK", async (req) => (asked.push(req), { approved: true }));
    const calls = of(chunks, "tool-call");
    // The confirmation call itself isn't a card.
    expect(calls.map((c) => c.name)).toEqual(["search_flights", "book_flight"]);
    expect(asked).toEqual([expect.objectContaining({ kind: "tool-approval", toolCallId: calls[1]!.id, tool: "book_flight" })]);
    const toolMessage = requests[1].messages.find((m: any) => m.role === "tool" && /confirmed/.test(m.content));
    expect(JSON.parse(toolMessage.content)).toEqual({ confirmed: true });
    expect(toolMessage.toolCallId).toMatch(/^adk-/);
    expect(text).toContain("Booked B6 416. Confirmation MKA7Q2.");
    expect(of(chunks, "tool-result").map((r) => r.id)).not.toContain(toolMessage.toolCallId);
  });

  it("puts what a sub-agent does after transfer_to_agent under that agent, and hides the adapter's state keys", async () => {
    const recorded = fixture("agui.json");
    const { url } = await replay([recorded[2]!]);
    const { chunks, text } = await run({ id: "adk", name: "ADK", protocol: "ag-ui", url: `${url}/agui` }, "Find me a hotel in New York");
    const step = of(chunks, "agent-step").find((s) => s.phase === "start")!;
    expect(step).toMatchObject({ name: "hotel_agent", kind: "agent" });
    expect(of(chunks, "tool-call").find((c) => c.name === "find_hotels")).toMatchObject({ stepId: step.id });
    expect(text).toBe("Hotels near Midtown: The Jane ($189) or Arlo SoHo ($229).");
    for (const s of of(chunks, "agent-state")) expect(Object.keys(s.values as object).filter((k) => k.startsWith("_ag_ui_"))).toEqual([]);
  });
});
