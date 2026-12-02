import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { EventBus, runRemoteAgent, type AgentConfig, type ChatChunk } from "../src/index.js";

// Mastra (@mastra/core 1.86, `mastra dev`), replayed from exchanges recorded
// between Moka and a real agent: a travel agent with a tool that needs approval
// (requireApproval) and a hotel sub-agent, over Mastra's built-in A2A and over
// AG-UI (@ag-ui/mastra in a Mastra API route).

interface Exchange {
  method: string;
  url: string;
  contentType: string;
  response: string;
}
const fixture = (name: string): Exchange[] => JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "mastra", name), "utf8"));

let servers: Server[] = [];
afterEach(() => {
  for (const s of servers) s.close();
  servers = [];
});

/** Answers each request with the next recorded response; `recordedAt` in responses becomes this server. */
async function replay(exchanges: Exchange[], recordedAt?: string): Promise<{ url: string; requests: any[] }> {
  const posts = exchanges.filter((x) => x.method === "POST");
  const card = exchanges.find((x) => x.method === "GET");
  const requests: any[] = [];
  let url = "";
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const next = req.method === "GET" ? card : posts.shift();
    if (req.method !== "GET") requests.push(JSON.parse(raw));
    if (!next) return void ((res.statusCode = 404), res.end());
    res.writeHead(200, { "content-type": next.contentType });
    res.end(recordedAt ? next.response.split(recordedAt).join(url) : next.response);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, requests };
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

describe("Mastra over AG-UI (@ag-ui/mastra)", () => {
  it("asks for requireApproval on the tool's card and resumes with { approved }", async () => {
    const { url, requests } = await replay(fixture("agui.json").slice(0, 2));
    const asked: any[] = [];
    const { chunks, text } = await run({ id: "m", name: "Mastra", protocol: "ag-ui", url: `${url}/agui/travelAgent` }, "Book me a flight SFO to JFK", async (req) => (asked.push(req), { approved: true }));
    const book = of(chunks, "tool-call").find((c) => c.name === "book_flight")!;
    expect(asked).toEqual([expect.objectContaining({ kind: "tool-approval", toolCallId: book.id, tool: "book_flight", input: { flight: "B6 416" } })]);
    expect(requests[1].resume).toEqual([{ interruptId: expect.stringContaining(book.id), status: "resolved", payload: { approved: true } }]);
    expect(of(chunks, "tool-result").find((r) => r.id === book.id)).toMatchObject({ output: expect.stringContaining("MKA7Q2") });
    expect(text).toBe("B6 416 at 09:30 is the cheapest ($259). Booking it.\n\nBooked B6 416. Confirmation MKA7Q2.");
  });

  it("closes the card of a call you denied", async () => {
    const { url } = await replay(fixture("agui.json").slice(0, 1));
    const { chunks } = await run({ id: "m", name: "Mastra", protocol: "ag-ui", url: `${url}/agui/travelAgent` }, "Book me a flight SFO to JFK", async () => ({ approved: false }));
    const book = of(chunks, "tool-call").find((c) => c.name === "book_flight")!;
    expect(of(chunks, "tool-result").find((r) => r.id === book.id)).toMatchObject({ output: "Denied.", isError: true });
  });

  it("shows a sub-agent's own tool calls under it", async () => {
    const { url } = await replay(fixture("agui.json").slice(2));
    const { chunks } = await run({ id: "m", name: "Mastra", protocol: "ag-ui", url: `${url}/agui/travelAgent` }, "Find me a hotel in New York");
    const step = of(chunks, "agent-step").find((s) => s.phase === "start")!;
    expect(step).toMatchObject({ name: "hotelAgent", kind: "subagent" });
    expect(of(chunks, "tool-call").find((c) => c.name === "find_hotels")).toMatchObject({ input: { city: "New York" }, stepId: step.id });
    expect(of(chunks, "tool-result").find((r) => (r.output as any)?.hotels)).toBeTruthy();
  });
});

describe("Mastra over A2A (built in)", () => {
  it("asks for requireApproval on a card, answers { approved } in the task, and leaves out Mastra's placeholders", async () => {
    const { url, requests } = await replay(fixture("a2a.json"), "http://127.0.0.1:8042");
    const asked: any[] = [];
    const { chunks, text } = await run({ id: "m", name: "Mastra", protocol: "a2a", url: `${url}/api/.well-known/travelAgent/agent-card.json` }, "Book me a flight SFO to JFK", async (req) => (asked.push(req), { approved: true }));
    const book = of(chunks, "tool-call").find((c) => c.name === "book_flight")!;
    expect(book.input).toEqual({ flight: "B6 416" });
    expect(asked).toEqual([expect.objectContaining({ kind: "tool-approval", toolCallId: book.id, tool: "book_flight" })]);
    expect(requests[1].params.message).toMatchObject({ taskId: expect.any(String), parts: [{ kind: "data", data: { approved: true } }] });
    expect(text).toBe("B6 416 at 09:30 is the cheapest ($259). Booking it.\n\nBooked B6 416. Confirmation MKA7Q2.");
    expect(text).not.toContain("Generating response");
  });
});
