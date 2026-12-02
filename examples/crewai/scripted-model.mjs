// A scripted OpenAI-compatible model for the CrewAI example, so it runs without an API key.
//   Flight researcher → calls search_flights, then reports the best flight
//   Trip writer       → writes a one-line plan
//   Human feedback    → "approved", unless your answer says no
//   Crew chat         → calls the crew with your message, then reports its plan
// Run: node scripted-model.mjs   (http://127.0.0.1:4721/v1)
import { createServer } from "node:http";

const port = Number(process.env.PORT ?? 4721);
const delay = Number(process.env.DEMO_DELAY ?? 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p.text ?? "").join("") : JSON.stringify(c ?? ""));

function plan(body) {
  const msgs = body.messages ?? [];
  const sys = text(msgs[0]?.content);
  const all = msgs.map((m) => text(m.content)).join("\n");
  const last = msgs.at(-1);
  const tools = (body.tools ?? []).map((t) => t.function?.name);
  if (tools.includes("TripCrew")) {
    if (last?.role === "tool") return { text: /Crew exited/.test(text(last.content)) ? "Glad I could help. Have a good trip!" : `The crew's plan: ${text(last.content)}` };
    const said = text(msgs.filter((m) => m.role === "user").at(-1)?.content);
    if (/thanks|that's all|bye/i.test(said)) return { tool: { name: "crew_exit", args: {} } };
    return { tool: { name: "TripCrew", args: { request: said } } };
  }
  if (/approved/.test(all) && /rejected/.test(all) && !/You are (Flight researcher|Trip writer)/.test(sys)) {
    const feedback = (all.match(/[Ff]eedback[^\n]*\n+([\s\S]*?)(\n\n|$)/)?.[1] ?? all).toLowerCase();
    const outcome = /\b(no|reject|rejected|don't|do not|cancel)\b/.test(feedback) ? "rejected" : "approved";
    return body.response_format ? { text: JSON.stringify({ outcome }) } : { text: outcome };
  }
  if (/concise description|action-orie/i.test(sys)) return { text: /action/i.test(sys) ? "Plans a trip: finds the best flight and writes a short plan." : "The trip to plan, e.g. 'SFO to JFK on Dec 4'." };
  if (/You are Flight researcher/.test(sys)) {
    if (last?.role === "tool") return { text: "Best flight: B6 416, departs 09:30, $259." };
    return { tool: { name: "search_flights", args: { route: "SFO-JFK" } } };
  }
  if (/You are Trip writer/.test(sys)) return { text: "Fly B6 416 SFO→JFK on Dec 4 at 09:30 for $259, then a taxi to Midtown." };
  return { text: "OK." };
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
