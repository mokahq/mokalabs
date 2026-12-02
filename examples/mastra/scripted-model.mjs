// A scripted OpenAI-compatible model for the Mastra example, so it runs without an API key.
//   "book a flight" → search_flights, then book_flight (Mastra asks you to approve it)
//   "hotel"         → the hotel sub-agent (agent-hotelAgent), which calls find_hotels
// Run: node scripted-model.mjs   (http://127.0.0.1:4723/v1)
import { createServer } from "node:http";

const port = Number(process.env.PORT ?? 4723);
const delay = Number(process.env.DEMO_DELAY ?? 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p.text ?? "").join("") : JSON.stringify(c ?? ""));

function plan(body) {
  const msgs = body.messages ?? [];
  const sys = text(msgs[0]?.content);
  const last = msgs.at(-1);
  const tools = (body.tools ?? []).map((t) => t.function?.name);
  const said = text(msgs.filter((m) => m.role === "user").at(-1)?.content).toLowerCase();
  const lastCall = [...msgs].reverse().find((m) => m.role === "assistant" && m.tool_calls?.length)?.tool_calls?.at(-1)?.function?.name;
  if (/You find hotels/.test(sys)) {
    if (last?.role === "tool") return { text: "Hotels near Midtown: The Jane ($189) or Arlo SoHo ($229)." };
    return { tool: { name: "find_hotels", args: { city: "New York" } } };
  }
  if (last?.role === "tool") {
    const out = text(last.content);
    if (lastCall === "search_flights") return { text: "B6 416 at 09:30 is the cheapest ($259). Booking it.", tool: { name: "book_flight", args: { flight: "B6 416" } } };
    if (lastCall === "book_flight") return { text: /booked/i.test(out) && !/rejected|error/i.test(out) ? "Booked B6 416. Confirmation MKA7Q2." : "OK, I didn't book it." };
    if (lastCall === "agent-hotelAgent") return { text: `The hotel agent suggests: ${out.match(/The Jane[^"]*/)?.[0] ?? out.slice(0, 80)}` };
    return { text: "" };
  }
  if (/hotel/.test(said) && tools.includes("agent-hotelAgent")) return { tool: { name: "agent-hotelAgent", args: { prompt: "Find hotels in New York" } } };
  if (/hotel/.test(said) && tools.includes("transfer_to_agent")) return { tool: { name: "transfer_to_agent", args: { agent_name: "hotel_agent" } } };
  if (/flight|trip|book/.test(said)) return { tool: { name: "search_flights", args: { route: "SFO-JFK" } } };
  return { text: `You said: ${said}` };
}

createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  if (req.url.endsWith("/models")) {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ object: "list", data: [{ id: "scripted" }] }));
  }
  const body = raw ? JSON.parse(raw) : {};
  if (!Array.isArray(body.messages)) return (res.statusCode = 404), res.end("{}");
  const p = plan(body);
  await sleep(delay * 700);
  const id = `c${Date.now()}`;
  const call = p.tool && { id: `call_${Date.now()}`, type: "function", function: { name: p.tool.name, arguments: JSON.stringify(p.tool.args) } };
  const usage = { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230 };
  if (body.stream) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta, finish = null) => res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: "scripted", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    chunk({ role: "assistant" });
    for (const w of (p.text ?? "").split(/(?<= )/).filter(Boolean)) {
      chunk({ content: w });
      await sleep(delay * 40);
    }
    if (call) chunk({ tool_calls: [{ index: 0, ...call }] });
    res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: "scripted", choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }], usage })}\n\n`);
    return res.end("data: [DONE]\n\n");
  }
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ id, object: "chat.completion", model: "scripted", choices: [{ index: 0, message: { role: "assistant", content: p.text ?? null, ...(call ? { tool_calls: [call] } : {}) }, finish_reason: call ? "tool_calls" : "stop" }], usage }));
}).listen(port, "127.0.0.1", () => console.log(`Scripted model on http://127.0.0.1:${port}/v1`));
