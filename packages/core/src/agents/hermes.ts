import { randomUUID } from "node:crypto";
import type { ModelMessage } from "ai";
import type { ChatChunk, Usage } from "../agent.js";
import type { AgentConfig } from "../config.js";
import { agentUrl, askInterrupt, contentText, headersFor, httpError, lastUser, previousMeta, readSse, StepTracker, withMeta, type AgentMeta, type RunRemoteAgentOptions } from "./common.js";

/**
 * Hermes Agent's API server (`hermes gateway`, port 8642), through its runs
 * API: `POST /v1/runs` starts a turn in the chat's session, and
 * `GET /v1/runs/{id}/events` streams it: text, tool calls, approvals,
 * clarifying questions, subagents. Approvals go through Moka's approval bar
 * and back to `POST /v1/runs/{id}/approval`. Stop stops the run on the
 * server, and a message sent while the run is going steers it.
 *
 * One Moka chat is one Hermes session, so the server keeps the history,
 * tool results included. When the chat goes back in time (a retry, an edited
 * message), the session has moved on, so Moka starts a new session for that
 * branch and sends the chat's history with each of its turns.
 *
 * Works with the API server's legacy mode (Hermes 0.19) and its canonical
 * session authority (later versions), which wants approvals answered with
 * their exact `prompt_id` and `execution_generation`.
 */

interface LiveRun {
  agent: AgentConfig;
  env: NodeJS.ProcessEnv;
  hermesRunId: string;
  fetcher: typeof fetch;
  steer: boolean;
  /** Steer messages sent, waiting for Hermes to confirm them. */
  steered: string[];
}

/** Hermes runs in progress, by Moka run id: for Steer and Stop. */
const live = new Map<string, LiveRun>();

/** How long a turn waits for background subagents to report (Stop ends the wait). */
const SUBAGENT_WAIT_MS = Number(process.env.MOKA_HERMES_SUBAGENT_WAIT_MS ?? 10 * 60_000);
const POLL_MS = 1_000;

/** What Hermes's tool preview shows, by tool: the argument to label it with until the full arguments arrive. */
const PREVIEW_ARG: Record<string, string> = {
  terminal: "command",
  execute_code: "code",
  delegate_task: "goal",
  clarify: "question",
  read_file: "path",
  write_file: "path",
  patch: "path",
  search_files: "pattern",
  web_search: "query",
  web_extract: "url",
  browser_exec: "action",
  skill_view: "name",
  memory: "content",
};

/** Send a message into a Hermes run that's still going. */
export async function steerAgentRun(runId: string, text: string): Promise<boolean> {
  const run = live.get(runId);
  if (!run?.steer) return false;
  const res = await run.fetcher(agentUrl(run.agent, run.env, `/v1/runs/${encodeURIComponent(run.hermesRunId)}/steer`), {
    method: "POST",
    headers: headersFor(run.agent, run.env),
    body: JSON.stringify({ input: text }),
  });
  if (res.ok) run.steered.push(text);
  return res.ok;
}

export function canSteer(runId: string): boolean {
  return Boolean(live.get(runId)?.steer);
}

interface HermesMeta extends AgentMeta {
  sessionId?: string;
  /** The session's last transcript row after this reply. */
  lastMessageId?: number;
  /** A branch: the session doesn't have the history, so each turn sends it. */
  history?: boolean;
}

interface SessionRow {
  id: number;
  role: string;
  content?: string | null;
  tool_call_id?: string | null;
  tool_calls?: unknown;
  tool_name?: string | null;
  display_kind?: string | null;
}

async function sessionRows(options: RunRemoteAgentOptions, sessionId: string, limit = 100): Promise<SessionRow[] | undefined> {
  const env = options.env ?? process.env;
  const fetcher = options.fetcher ?? fetch;
  try {
    const res = await fetcher(agentUrl(options.agent, env, `/api/sessions/${encodeURIComponent(sessionId)}/messages?order=latest&limit=${limit}`), {
      headers: headersFor(options.agent, env, { accept: "application/json" }),
      signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(options.signal ? [options.signal] : [])]),
    });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { data?: SessionRow[] } | SessionRow[];
    const rows = Array.isArray(body) ? body : body.data;
    return Array.isArray(rows) ? [...rows].sort((a, b) => Number(a.id) - Number(b.id)) : undefined;
  } catch {
    return undefined;
  }
}

/** A turn row: something the conversation said, not a note Hermes added on its own (a subagent report). */
const isTurnRow = (r: SessionRow) => (r.role === "user" || r.role === "assistant" || r.role === "tool") && r.display_kind !== "async_delegation_complete";

/** The chat so far, as Hermes's `conversation_history` (text only). */
function historyOf(messages: ModelMessage[]): Array<{ role: "user" | "assistant"; content: string }> {
  const out: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (const m of messages.slice(0, -1)) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    const text = contentText(m.content).trim();
    if (text) out.push({ role: m.role, content: text });
  }
  return out;
}

async function capabilities(options: RunRemoteAgentOptions): Promise<Record<string, unknown>> {
  const env = options.env ?? process.env;
  const fetcher = options.fetcher ?? fetch;
  try {
    const res = await fetcher(agentUrl(options.agent, env, "/v1/capabilities"), { headers: headersFor(options.agent, env, { accept: "application/json" }), signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return {};
    const body = (await res.json()) as { features?: Record<string, unknown> };
    return body.features ?? {};
  } catch {
    return {};
  }
}

/** Parse Hermes's "ASYNC DELEGATION BATCH COMPLETE" note into one report per task. */
export function parseDelegationReport(text: string): Array<{ index: number; goal: string; status: string; report: string }> {
  const out: Array<{ index: number; goal: string; status: string; report: string }> = [];
  const re = /^--- \S* ?TASK (\d+)\/\d+: (.*?)\s+\(status=([a-z_]+)[^)]*\) ---$/gm;
  const heads = [...text.matchAll(re)];
  heads.forEach((m, i) => {
    const start = (m.index ?? 0) + m[0].length;
    const end = heads[i + 1]?.index ?? text.length;
    const report = text
      .slice(start, end)
      .split("\n")
      .filter((line) => !/^Full live transcript/.test(line))
      .join("\n")
      .trim();
    out.push({ index: Number(m[1]), goal: m[2]!, status: m[3]!, report });
  });
  return out;
}

export async function* runHermes(options: RunRemoteAgentOptions): AsyncGenerator<ChatChunk> {
  const { agent, bus, runId, signal } = options;
  const env = options.env ?? process.env;
  const fetcher = options.fetcher ?? fetch;
  const meta = previousMeta(options.messages) as HermesMeta;
  const text = contentText(lastUser(options.messages)?.content);

  // Same session, a branch that brings its own history, or a new branch.
  let sessionId = meta.sessionId ?? `moka-${randomUUID()}`;
  let history = Boolean(meta.history);
  if (meta.sessionId && !history && typeof meta.lastMessageId === "number") {
    const rows = await sessionRows(options, meta.sessionId, 50);
    const moved = rows?.some((r) => Number(r.id) > meta.lastMessageId! && isTurnRow(r));
    if (moved) {
      bus.emit({ kind: "agent.event", runId, title: `Hermes · new branch (session ${meta.sessionId} has moved on)`, data: { from: meta.sessionId, lastMessageId: meta.lastMessageId } });
      sessionId = `moka-${randomUUID()}`;
      history = true;
    }
  }
  const conversation = history ? historyOf(options.messages) : [];
  const features = await capabilities(options);

  const body = { input: text, session_id: sessionId, ...(conversation.length ? { conversation_history: conversation } : {}), ...(agent.model ? { model: agent.model } : {}) };
  bus.emit({ kind: "agent.request", runId, title: `→ ${agent.name} · Hermes run`, data: { url: agentUrl(agent, env, "/v1/runs"), body } });
  const created = await fetcher(agentUrl(agent, env, "/v1/runs"), {
    method: "POST",
    headers: headersFor(agent, env, { accept: "application/json", "idempotency-key": `moka-${runId}` }, options.traceparent),
    body: JSON.stringify(body),
    signal,
  });
  if (!created.ok) throw await httpError(created, "Hermes");
  const { run_id: hermesRunId } = (await created.json()) as { run_id: string; status: string };
  live.set(runId, { agent, env, hermesRunId, fetcher, steer: features.run_steer === true, steered: [] });
  const runUrl = (path = "") => agentUrl(agent, env, `/v1/runs/${encodeURIComponent(hermesRunId)}${path}`);
  const stop = () => {
    void fetcher(runUrl("/stop"), { method: "POST", headers: headersFor(agent, env), body: "{}" }).catch(() => undefined);
  };
  signal?.addEventListener("abort", stop, { once: true });

  const steps = new StepTracker(bus, runId, agent.name);
  const usage: Usage = {};
  const tools = new Map<string, { tool: string; preview?: string; result?: string; durationMs?: number; isError: boolean }>();
  /** Calls in the order they started; open ones by tool name, for servers that don't send call ids. */
  const order: string[] = [];
  const openByTool = new Map<string, string[]>();
  let answer = "";
  let finished = false;
  let cancelled = false;
  // Older servers report the reply itself as `reasoning.available`: hold reasoning
  // back until the next event, and drop it when it's just the reply.
  let heldReasoning: ChatChunk | undefined;
  let afterSteer = false;

  const say = (t: string, stepId?: string): ChatChunk => {
    answer += t;
    return { type: "text", text: t, ...(stepId ? { stepId } : {}) };
  };

  /** Answer an approval or a clarifying question, in the form this server takes. */
  const respond = async (path: "/approval" | "/clarify", e: any, field: "choice" | "answer", value: string) => {
    const id = e.prompt_id ?? e.request_id;
    const canonical = typeof e.execution_generation === "number" && id;
    const exact = canonical ? { request_id: id, execution_generation: e.execution_generation, [field]: value } : { [field]: value, ...(id ? { request_id: id } : {}) };
    let res = await fetcher(runUrl(path), { method: "POST", headers: headersFor(agent, env), body: JSON.stringify(exact) });
    if (res.status === 400 && canonical) res = await fetcher(runUrl(path), { method: "POST", headers: headersFor(agent, env), body: JSON.stringify({ [field]: value }) });
    bus.emit({ kind: "agent.event", runId, level: res.ok ? undefined : "warn", title: `Hermes ${path.slice(1)} · ${value}${res.ok ? "" : ` (HTTP ${res.status})`}`, data: { [field]: value, status: res.status, response: await res.text().catch(() => "") } });
  };

  try {
    const events = await fetcher(runUrl("/events"), { headers: headersFor(agent, env, { accept: "text/event-stream" }), signal });
    if (!events.ok || !events.body) throw await httpError(events, "Hermes events");
    for await (const sse of readSse(events.body, signal)) {
      let e: any;
      try {
        e = JSON.parse(sse.data);
      } catch {
        continue;
      }
      const name = String(e.event ?? sse.event ?? "");
      const stepId = steps.current();
      if (heldReasoning && name !== "reasoning.available") {
        const held = (heldReasoning as { text: string }).text.trim();
        const reply = String(name === "run.completed" ? (e.output ?? "") : "").trim();
        if (!reply || (held !== reply && !reply.startsWith(held) && held !== answer.trim())) yield heldReasoning;
        heldReasoning = undefined;
      }
      if (name !== "message.delta") bus.emit({ kind: "agent.event", runId, level: name === "run.failed" ? "error" : undefined, title: `Hermes ${name}${e.tool ? ` · ${e.tool}` : ""}`, parentId: steps.eventFor(), data: e });
      switch (name) {
        case "message.delta":
          if (typeof e.delta === "string" && e.delta) {
            // After a steer, the model starts a new reply: don't run it into the previous sentence.
            if (afterSteer && /[.!?:]$/.test(answer) && /^\S/.test(e.delta)) {
              yield say("\n\n", stepId);
              afterSteer = false;
            }
            yield say(e.delta, stepId);
          }
          break;
        case "message.interim":
          if (!e.already_streamed && typeof e.text === "string" && e.text) yield say(e.text, stepId);
          break;
        case "reasoning.available":
          if (typeof e.text === "string" && e.text) {
            if (heldReasoning) yield heldReasoning;
            heldReasoning = { type: "reasoning", text: e.text, ...(stepId ? { stepId } : {}) };
          }
          break;
        case "tool.started": {
          const id = String(e.tool_call_id ?? `${e.tool}_${order.length + 1}`);
          tools.set(id, { tool: String(e.tool), preview: e.preview, isError: false });
          order.push(id);
          openByTool.set(String(e.tool), [...(openByTool.get(String(e.tool)) ?? []), id]);
          yield { type: "tool-call", id, name: e.tool, tool: e.tool, source: agent.name, input: e.preview ? { [PREVIEW_ARG[String(e.tool)] ?? "preview"]: e.preview } : {}, ...(stepId ? { stepId } : {}) };
          break;
        }
        case "tool.completed":
        case "tool.failed": {
          const open = openByTool.get(String(e.tool)) ?? [];
          const id = e.tool_call_id ? String(e.tool_call_id) : (open[0] ?? `${e.tool}_${order.length}`);
          openByTool.set(String(e.tool), open.filter((x) => x !== id));
          const durationMs = typeof e.duration === "number" ? Math.round(e.duration * 1000) : undefined;
          const isError = name === "tool.failed" || Boolean(e.error);
          const known = tools.get(id);
          if (known) Object.assign(known, { durationMs, isError, result: typeof e.preview === "string" ? e.preview : "" });
          yield { type: "tool-result", id, output: e.preview ?? "", isError, ...(durationMs !== undefined ? { durationMs } : {}) };
          break;
        }
        case "subagent.start":
          yield steps.start({ id: String(e.subagent_id ?? e.child_session_id ?? randomUUID()), name: String(e.goal ?? e.preview ?? "subagent").slice(0, 80), kind: "subagent", ...(e.parent_id ? { parentId: String(e.parent_id) } : {}), data: e });
          break;
        case "subagent.complete": {
          const id = String(e.subagent_id ?? e.child_session_id ?? steps.current() ?? "");
          const chunk = steps.end(id, { data: e, ...(e.status && e.status !== "completed" ? { error: String(e.status) } : {}) });
          if (chunk) yield chunk;
          break;
        }
        case "clarify.request": {
          // A question from Hermes's clarify tool (on when `clarify` is in the API server's toolsets).
          const question = String(e.question ?? e.description ?? "Hermes has a question").replace(/\nReply "skip" to skip this question\.?$/, "").trim();
          const choices: string[] = Array.isArray(e.choices) ? e.choices.map(String) : [];
          const schema =
            choices.length && !e.multi_select
              ? { type: "object", properties: { answer: { type: "string", title: "Answer", enum: choices } }, required: ["answer"] }
              : { type: "object", properties: { answer: { type: "string", title: "Answer", ...(choices.length ? { description: `Choices: ${choices.join(", ")}` } : {}) } }, required: ["answer"] };
          const id = String(e.prompt_id ?? e.request_id ?? e.timestamp);
          const reply = await askInterrupt(options, { id, title: question, value: e.multi_select ? "Pick one or more, separated by commas." : "", schema });
          const picked = reply.status === "answered" ? (reply.answer && typeof reply.answer === "object" ? (reply.answer as { answer?: unknown }).answer : reply.answer) : undefined;
          const value = picked === undefined || picked === "" ? "skip" : String(picked);
          await respond("/clarify", e, "answer", value);
          yield { type: "interrupt", id, title: question, value: { question, choices }, status: value === "skip" ? "cancelled" : "answered", ...(value !== "skip" ? { answer: value } : {}), ...(stepId ? { stepId } : {}) };
          break;
        }
        case "approval.request": {
          const choices: string[] = Array.isArray(e.choices) ? e.choices : ["once", "deny"];
          let choice = "deny";
          if (options.ask) {
            const reply = await options.ask(
              {
                kind: "tool-approval",
                runId,
                // The tool call that's waiting, so the approval shows on its card.
                toolCallId: [...order].reverse().find((id) => tools.get(id)!.result === undefined) ?? String(e.prompt_id ?? e.request_id ?? `approval_${e.timestamp}`),
                serverId: `agent:${agent.id}`,
                serverName: agent.name,
                tool: String(e.tool ?? [...tools.values()].at(-1)?.tool ?? "command"),
                input: { ...(e.command ? { command: e.command } : {}), ...(e.description ? { description: e.description } : {}) },
              },
              signal,
            );
            choice = !reply.approved ? "deny" : reply.remember === "always" && choices.includes("always") ? "always" : reply.remember === "session" && choices.includes("session") ? "session" : "once";
          }
          await respond("/approval", e, "choice", choice);
          yield { type: "interrupt", id: String(e.prompt_id ?? e.request_id ?? e.timestamp), title: String(e.description ? `Run \`${e.command ?? "this"}\`? (${e.description})` : (e.command ?? "Approval")), value: { command: e.command, description: e.description }, status: choice === "deny" ? "cancelled" : "answered", answer: choice, ...(stepId ? { stepId } : {}) };
          break;
        }
        case "run.steered": {
          const steered = live.get(runId)?.steered.shift();
          afterSteer = true;
          if (e.accepted !== false && steered) yield { type: "interrupt", kind: "steer", id: `steer_${e.seq ?? e.timestamp}`, title: steered, value: steered, status: "answered", ...(stepId ? { stepId } : {}) };
          break;
        }
        case "run.completed":
          if (!answer && typeof e.output === "string" && e.output) yield say(e.output);
          if (e.usage) {
            usage.inputTokens = e.usage.input_tokens;
            usage.outputTokens = e.usage.output_tokens;
            usage.totalTokens = e.usage.total_tokens;
          }
          if (e.partial || e.completed === false) yield say(`\n\n_Hermes stopped before it finished${e.turn_exit_reason ? ` (${String(e.turn_exit_reason).replace(/_/g, " ")})` : ""}._`);
          if (typeof e.pending_steer === "string" && e.pending_steer) yield say(`\n\n_Your steer message arrived after the run had finished, so Hermes didn't see it: “${e.pending_steer}”_`);
          finished = true;
          break;
        case "run.failed":
          throw new Error(String(e.error ?? e.turn_exit_reason ?? "The Hermes run failed"));
        case "run.cancelled":
        case "run.interrupted":
          if (typeof e.pending_steer === "string" && e.pending_steer) yield say(`\n\n_Not delivered: “${e.pending_steer}”_`);
          cancelled = true;
          finished = true;
          break;
      }
      if (finished) break;
    }
  } finally {
    signal?.removeEventListener("abort", stop);
    live.delete(runId);
  }
  if (heldReasoning && !cancelled) yield heldReasoning;
  yield* steps.endAll();

  // What the stream leaves out, from the session's transcript: tool results
  // (the stream only previews them) and background subagents' reports.
  let lastMessageId = meta.lastMessageId;
  {
    const rows = cancelled ? undefined : await sessionRows(options, sessionId);
    if (rows?.length) {
      lastMessageId = Math.max(...rows.map((r) => Number(r.id)));
      // This run's calls in the transcript, in order; matched to ours by id, or by tool and order.
      const since = meta.sessionId === sessionId ? meta.lastMessageId : undefined;
      const recent = rows.filter((r) => since === undefined || Number(r.id) > since);
      const transcript: Array<{ id: string; name: string; input: unknown; row?: SessionRow }> = [];
      for (const r of recent) {
        const calls = typeof r.tool_calls === "string" ? safeParse(r.tool_calls) : r.tool_calls;
        if (r.role === "assistant" && Array.isArray(calls)) for (const c of calls) if (c?.id) transcript.push({ id: String(c.id), name: String(c.function?.name ?? ""), input: safeParse(c.function?.arguments) ?? c.function?.arguments });
        if (r.role === "tool" && r.tool_call_id) {
          const call = transcript.find((t) => t.id === r.tool_call_id);
          if (call) call.row = r;
        }
      }
      const used = new Set<string>();
      const dispatched: Array<{ delegationId: string; goals: string[] }> = [];
      for (const id of order) {
        const call = tools.get(id)!;
        const match = transcript.find((t) => t.id === id) ?? transcript.find((t) => !used.has(t.id) && t.name === call.tool && !tools.has(t.id));
        if (!match?.row) continue;
        used.add(match.id);
        const content = match.row.content ?? "";
        if (content.length > (call.result?.length ?? 0)) {
          yield { type: "tool-result", id, output: content, isError: call.isError, ...(call.durationMs !== undefined ? { durationMs: call.durationMs } : {}), ...(match.input !== undefined ? { input: match.input } : {}) };
        }
        if (call.tool === "delegate_task") {
          const out = safeParse(content) as { status?: string; delegation_id?: string; goals?: string[]; results?: Array<{ task_index?: number; status?: string; summary?: string; goal?: string; duration_seconds?: number }> } | undefined;
          if (out?.status === "dispatched" && out.delegation_id) dispatched.push({ delegationId: out.delegation_id, goals: out.goals ?? [] });
          // Subagents that ran while the turn waited (no live events for them): one step each.
          const goals = Array.isArray((match.input as { tasks?: unknown[] })?.tasks) ? ((match.input as { tasks: Array<{ goal?: string }> }).tasks.map((t) => t.goal ?? "")) : [String((match.input as { goal?: string })?.goal ?? "")];
          for (const [i, r] of (Array.isArray(out?.results) ? out.results : []).entries()) {
            const stepId = `${id}:${(r.task_index ?? i) + 1}`;
            yield steps.start({ id: stepId, name: (r.goal ?? goals[r.task_index ?? i] ?? "subagent").slice(0, 80) || "subagent", kind: "subagent", data: r });
            const chunk = steps.end(stepId, { data: r, ...(r.status && r.status !== "completed" ? { error: r.status } : {}) });
            if (chunk) yield chunk;
          }
        }
      }
      if (dispatched.length) yield* waitForSubagents(options, sessionId, dispatched, lastMessageId, steps, (t, id) => say(t, id));
      const after = dispatched.length ? await sessionRows(options, sessionId, 20) : undefined;
      if (after?.length) lastMessageId = Math.max(lastMessageId, ...after.map((r) => Number(r.id)));
    }
  }

  const next: HermesMeta = { sessionId, ...(typeof lastMessageId === "number" ? { lastMessageId } : {}), ...(history ? { history: true } : {}) };
  const assistant: ModelMessage = withMeta({ role: "assistant", content: [{ type: "text", text: answer }] }, next);
  yield { type: "finish", usage, durationMs: 0, messages: [assistant] };
}

/**
 * Subagents Hermes ran in the background report into the session once they
 * finish. Keep the turn open (as running subagent steps) until they do, then
 * show each report under its subagent. Stop ends the wait, not the subagents.
 */
async function* waitForSubagents(
  options: RunRemoteAgentOptions,
  sessionId: string,
  dispatched: Array<{ delegationId: string; goals: string[] }>,
  afterId: number,
  steps: StepTracker,
  say: (text: string, stepId?: string) => ChatChunk,
): AsyncGenerator<ChatChunk> {
  const { bus, runId, signal } = options;
  const pending = new Map<string, string[]>();
  for (const d of dispatched) {
    const ids = (d.goals.length ? d.goals : ["subagent"]).map((goal, i) => {
      const id = `${d.delegationId}:${i + 1}`;
      return { id, goal };
    });
    for (const { id, goal } of ids) yield steps.start({ id, name: goal.slice(0, 80), kind: "subagent", data: { delegation_id: d.delegationId, goal, mode: "background" } });
    pending.set(d.delegationId, ids.map((x) => x.id));
  }
  const deadline = Date.now() + SUBAGENT_WAIT_MS;
  let seen = afterId;
  while (pending.size && Date.now() < deadline && !signal?.aborted) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    const rows = await sessionRows(options, sessionId, 20);
    for (const r of rows ?? []) {
      if (Number(r.id) <= seen) continue;
      seen = Math.max(seen, Number(r.id));
      if (r.display_kind !== "async_delegation_complete" || !r.content) continue;
      const delegationId = [...pending.keys()].find((id) => r.content!.includes(id));
      if (!delegationId) continue;
      bus.emit({ kind: "agent.event", runId, title: `Hermes subagents reported · ${delegationId}`, data: { delegation_id: delegationId, content: r.content } });
      const stepIds = pending.get(delegationId)!;
      for (const task of parseDelegationReport(r.content)) {
        const stepId = stepIds[task.index - 1];
        if (!stepId || !steps.isOpen(stepId)) continue;
        if (task.report) yield say(`\n\n${task.report}`, stepId);
        const chunk = steps.end(stepId, { data: task, ...(task.status !== "completed" ? { error: task.status } : {}) });
        if (chunk) yield chunk;
      }
      for (const stepId of stepIds) {
        const chunk = steps.isOpen(stepId) ? steps.end(stepId, { data: { content: r.content } }) : undefined;
        if (chunk) yield chunk;
      }
      pending.delete(delegationId);
    }
  }
  for (const stepIds of pending.values()) {
    for (const stepId of stepIds) {
      const chunk = steps.end(stepId, { error: signal?.aborted ? "stopped waiting (it may still finish in Hermes)" : "no report yet" });
      if (chunk) yield chunk;
    }
  }
}

function safeParse(text: unknown): any {
  if (typeof text !== "string") return text;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export async function testHermes(agent: AgentConfig, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; latencyMs: number; text?: string; info?: unknown; error?: string }> {
  const started = Date.now();
  try {
    const res = await fetch(agentUrl(agent, env, "/v1/capabilities"), { headers: headersFor(agent, env, { accept: "application/json" }), signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw await httpError(res, "Hermes");
    const info = (await res.json()) as { features?: Record<string, unknown>; model?: string };
    const f = info.features ?? {};
    if (f.run_submission === false || f.run_events_sse === false) throw new Error("This Hermes API server doesn't offer the runs API. Update Hermes (`hermes update`).");
    const extras = [f.run_steer ? "steer" : "", f.run_approval_response ? "approvals" : "", f.session_fork ? "sessions" : ""].filter(Boolean);
    return { ok: true, latencyMs: Date.now() - started, info, text: `Hermes Agent API server${info.model ? ` · ${info.model}` : ""}${extras.length ? ` · ${extras.join(", ")}` : ""}` };
  } catch (error) {
    return { ok: false, latencyMs: Date.now() - started, error: error instanceof Error ? error.message : String(error) };
  }
}
