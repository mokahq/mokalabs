// A scripted OpenAI-compatible model, so Hermes runs without an API key.
// It picks its move from your last message:
//   "clean the build folder" → lists the folder, then `rm -rf ./build` (Hermes asks you first)
//   "delegate" / "research"  → hands a task to a subagent
//   "ask me"                 → asks a clarifying question (needs `clarify` in the API server's toolsets)
//   "slow"                   → a slow answer, to try Steer and Stop
//   anything else            → echoes you
// Run: node scripted-model.mjs   (http://127.0.0.1:4720/v1, model "scripted")
import { createServer } from "node:http";

const port = Number(process.env.PORT ?? 4720);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p.text ?? "").join("") : "");

function plan(messages) {
  const last = messages.at(-1);
  const users = messages.filter((m) => m.role === "user");
  // Hermes adds notes to the user's turn (a background subagent's report); go by the newest paragraph.
  const said = text(users.at(-1)?.content).trim().split(/\n\s*\n/).at(-1).toLowerCase();
  const subagent = messages.some((m) => m.role === "system" && /you are a (focused )?sub/i.test(text(m.content)));
  const toolsThisTurn = [];
  for (let i = messages.length - 1; i >= 0 && messages[i].role !== "user"; i--) if (messages[i].role === "tool") toolsThisTurn.unshift(messages[i]);

  if (last.role === "tool") {
    const out = text(last.content);
    if (/"dispatched"/.test(out)) return { wait: 2500, text: "I've handed that to a subagent; its report will follow." };
    if (said.includes("clean") && toolsThisTurn.length === 1) return { tool: { name: "terminal", args: { command: "rm -rf ./build" } } };
    if (/BLOCKED|denied/i.test(out)) return { text: "I didn't delete anything: the command was denied." };
    if (/user_response/.test(out)) return { text: `Planning for ${JSON.parse(out).responses?.[0]?.user_response ?? "you"}.` };
    return { text: `Done. ${toolsThisTurn.length} tool call${toolsThisTurn.length === 1 ? "" : "s"}.` };
  }
  if (subagent) return { text: "Subagent report: the folder has a README and a src folder." };
  if (said.includes("clean")) return { reasoning: "Look at what is there first.", tool: { name: "terminal", args: { command: "ls -la" } } };
  if (said.includes("delegate") || said.includes("research")) return { tool: { name: "delegate_task", args: { goal: "Summarise what is in the current folder", context: "Look at the files and report back" } } };
  if (said.includes("ask me")) return { tool: { name: "clarify", args: { questions: [{ question: "Which city should I plan for?", choices: ["Paris", "Tokyo"] }] } } };
  if (said.includes("slow")) return { slow: true, text: "Counting slowly: one, two, three, four, five, six, seven, eight, nine, ten." };
  return { text: `You said: ${said.slice(0, 80)}` };
}

createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  if (req.url.endsWith("/models")) {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ object: "list", data: [{ id: "scripted", object: "model", owned_by: "moka", context_length: 128000 }] }));
  }
  const body = raw ? JSON.parse(raw) : {};
  if (!Array.isArray(body.messages)) return (res.statusCode = 404), res.end("{}");
  const p = plan(body.messages);
  const id = `chatcmpl-${Date.now()}`;
  const usage = { prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 };
  const call = p.tool && { id: `call_${Date.now()}`, type: "function", function: { name: p.tool.name, arguments: JSON.stringify(p.tool.args) } };
  if (!body.stream) {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ id, object: "chat.completion", model: "scripted", choices: [{ index: 0, message: { role: "assistant", content: p.text ?? "", ...(call ? { tool_calls: [call] } : {}) }, finish_reason: call ? "tool_calls" : "stop" }], usage }));
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const chunk = (delta, finish = null) => res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: "scripted", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
  chunk({ role: "assistant" });
  if (p.wait) await sleep(p.wait);
  if (p.reasoning) chunk({ reasoning_content: p.reasoning });
  for (const w of (p.text ?? "").split(/(?<= )/).filter(Boolean)) {
    chunk({ content: w });
    await sleep(p.slow ? 600 : 30);
  }
  if (call) chunk({ tool_calls: [{ index: 0, ...call }] });
  res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: "scripted", choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }], usage })}\n\n`);
  res.end("data: [DONE]\n\n");
}).listen(port, "127.0.0.1", () => console.log(`Scripted model on http://127.0.0.1:${port}/v1`));
