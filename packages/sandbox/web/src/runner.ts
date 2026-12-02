import { streamChat } from "./api";
import type { AgentStepRef, ForkMeta, Part, UiMessage } from "./types";

export function uid(prefix = "m"): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export interface RunResult {
  message: UiMessage;
  responseMessages: unknown[];
  /** The first response message replaces the last model message sent (a fork's tool results). */
  replacesLast?: boolean;
  ok: boolean;
}

/**
 * Stream one assistant turn, folding chunks into a UiMessage. `onUpdate` is
 * called (throttled to animation frames) with a fresh copy of the message.
 */
export async function runTurn(options: {
  modelMessages: unknown[];
  workspaceId?: string;
  llmId?: string;
  /** Time-travel: this turn continues a fork. */
  forkOf?: ForkMeta;
  /** The Search button is on: the model gets web_search and web_fetch. */
  webSearch?: boolean;
  /** LangGraph time-travel: continue from this checkpoint. */
  agentCheckpoint?: string;
  signal: AbortSignal;
  onUpdate: (message: UiMessage) => void;
}): Promise<RunResult> {
  const started = performance.now();
  const message: UiMessage = { id: uid("a"), role: "assistant", parts: [], meta: { steps: 0 } };
  let responseMessages: unknown[] = [];
  let replacesLast = false;
  let ok = true;
  let frame = 0;
  const flush = () => {
    frame = 0;
    const meta = { ...message.meta };
    // Fresh copies, so views that memoize on them (the agent's graph and state) update.
    if (meta.agentSteps) meta.agentSteps = meta.agentSteps.map((st) => ({ ...st }));
    if (meta.agentStates) meta.agentStates = [...meta.agentStates];
    if (meta.checkpoints) meta.checkpoints = [...meta.checkpoints];
    options.onUpdate({ ...message, parts: message.parts.map((p) => ({ ...p })), meta });
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(flush);
  };
  const lastPart = () => message.parts[message.parts.length - 1];
  // Remote agents: the steps seen so far, so parts can say which node or agent wrote them.
  const steps = new Map<string, AgentStepRef>();
  const stepOf = (id?: string) => (id ? steps.get(id) : undefined);
  // The reasoning part being written, and when it started: its duration is set when the model moves on.
  let thinking: { part: Extract<Part, { type: "reasoning" }>; since: number } | undefined;
  const doneThinking = () => {
    if (thinking) thinking.part.ms = Math.round(performance.now() - thinking.since);
    thinking = undefined;
  };

  try {
    for await (const chunk of streamChat(
      {
        messages: options.modelMessages,
        workspaceId: options.workspaceId,
        // Compare lanes can target remote agents as "agent:<id>".
        ...(options.llmId?.startsWith("agent:") ? { agentId: options.llmId.slice(6) } : { llmId: options.llmId }),
        ...(options.forkOf ? { forkOf: options.forkOf } : {}),
        ...(options.webSearch ? { webSearch: true } : {}),
        ...(options.agentCheckpoint ? { agentCheckpoint: options.agentCheckpoint } : {}),
      },
      options.signal,
    )) {
      if (chunk.type !== "reasoning") doneThinking();
      switch (chunk.type) {
        case "start":
          message.meta = { ...message.meta, model: chunk.model, profileId: chunk.profileId, runId: chunk.runId };
          break;
        case "text":
        case "reasoning": {
          if (message.meta!.firstTokenMs === undefined) message.meta!.firstTokenMs = Math.round(performance.now() - started);
          const last = lastPart();
          const step = stepOf(chunk.stepId);
          if (last && last.type === chunk.type && last.step?.id === step?.id) last.text += chunk.text;
          else {
            message.parts.push({ type: chunk.type, text: chunk.text, ...(step ? { step } : {}) });
            if (chunk.type === "reasoning") thinking = { part: lastPart() as Extract<Part, { type: "reasoning" }>, since: performance.now() };
          }
          break;
        }
        case "tool-call":
          message.parts.push({
            type: "tool",
            id: chunk.id,
            name: chunk.name,
            tool: chunk.tool,
            source: chunk.source,
            ...(chunk.serverId ? { serverId: chunk.serverId } : {}),
            input: chunk.input,
            status: "running",
            ...(chunk.duplicateOf ? { duplicateOf: chunk.duplicateOf } : {}),
            ...(chunk.lineage ? { lineage: chunk.lineage } : {}),
            ...(stepOf(chunk.stepId) ? { step: stepOf(chunk.stepId) } : {}),
          });
          break;
        case "agent-step": {
          const all = (message.meta!.agentSteps ??= []);
          if (chunk.phase === "start") {
            const ref: AgentStepRef = { id: chunk.id, name: chunk.name, kind: chunk.kind, ...(chunk.path ? { path: chunk.path } : {}) };
            steps.set(chunk.id, ref);
            all.push({ ...ref, ...(chunk.parentId ? { parentId: chunk.parentId } : {}) });
          } else {
            const record = all.find((s) => s.id === chunk.id);
            if (record) Object.assign(record, { durationMs: chunk.durationMs, ...(chunk.error ? { error: chunk.error } : {}) });
          }
          break;
        }
        case "interrupt":
          message.parts.push({ type: "interrupt", id: chunk.id, title: chunk.title, value: chunk.value, status: chunk.status, ...(chunk.answer !== undefined ? { answer: chunk.answer } : {}), ...(chunk.kind ? { kind: chunk.kind } : {}), ...(stepOf(chunk.stepId) ? { step: stepOf(chunk.stepId) } : {}) });
          break;
        case "agent-state": {
          const states = (message.meta!.agentStates ??= []);
          states.push({ ...(chunk.stepId ? { stepId: chunk.stepId } : {}), ...(chunk.full ? { full: true } : {}), values: chunk.values });
          if (states.length > 40) states.splice(0, states.length - 40);
          break;
        }
        case "checkpoint":
          (message.meta!.checkpoints ??= []).push({ id: chunk.id, ...(chunk.parentId ? { parentId: chunk.parentId } : {}), ...(chunk.step !== undefined ? { step: chunk.step } : {}), ...(chunk.next ? { next: chunk.next } : {}) });
          break;
        case "tool-result": {
          const part = message.parts.find((p): p is Extract<Part, { type: "tool" }> => p.type === "tool" && p.id === chunk.id);
          if (part) {
            part.output = chunk.output;
            part.isError = chunk.isError;
            part.durationMs = chunk.durationMs;
            part.status = chunk.isError ? "error" : "done";
            part.ui = chunk.ui;
            part.raw = chunk.raw;
            if (chunk.errorClass) part.errorClass = chunk.errorClass;
            if (chunk.outcomeUnknown) part.outcomeUnknown = true;
            if (chunk.possibleDoubleWrite) part.possibleDoubleWrite = true;
            if (chunk.edited) part.edited = chunk.edited;
            if (chunk.input !== undefined) part.input = chunk.input;
          }
          break;
        }
        case "step":
          message.meta!.steps = (message.meta!.steps ?? 0) + 1;
          break;
        case "finish":
          message.meta = { ...message.meta, usage: chunk.usage, durationMs: chunk.durationMs };
          responseMessages = chunk.messages;
          replacesLast = chunk.replacesLast === true;
          break;
        case "error":
          ok = false;
          message.meta = { ...message.meta, error: chunk.message, ...(chunk.errorKind ? { errorKind: chunk.errorKind } : {}) };
          break;
      }
      schedule();
    }
  } catch (error: any) {
    ok = false;
    const aborted = options.signal.aborted || error?.name === "AbortError";
    message.meta = { ...message.meta, error: aborted ? "Stopped" : error?.message ?? String(error) };
  }
  if (frame) cancelAnimationFrame(frame);
  for (const part of message.parts) {
    if (part.type === "tool" && part.status === "running") part.status = "error";
  }
  if (message.meta!.durationMs === undefined) message.meta!.durationMs = Math.round(performance.now() - started);
  flush();
  return { message, responseMessages, replacesLast, ok };
}
