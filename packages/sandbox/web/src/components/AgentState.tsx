import { GitFork, History, Pencil } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api";
import { useStore } from "../store";
import { useAgentTurn } from "./AgentGraph";
import { Badge, Button, JsonView, Spinner, Textarea } from "./ui";

/** Top-level keys whose value changed from one state to the next. */
function changed(before: unknown, after: unknown): string[] {
  if (!after || typeof after !== "object") return [];
  const a = (before && typeof before === "object" ? before : {}) as Record<string, unknown>;
  return Object.keys(after as object).filter((k) => JSON.stringify(a[k]) !== JSON.stringify((after as any)[k]));
}

/**
 * The agent's state after each step of the last turn, with what changed. The
 * latest one can be edited: LangGraph writes it to the thread (the next
 * message continues from it); AG-UI agents get it with the next message.
 */
export function AgentState() {
  const { agent, message, threadId } = useAgentTurn();
  const toast = useStore((s) => s.toast);
  const setAgentState = useStore((s) => s.setAgentState);
  const [editing, setEditing] = useState<string>();
  const states = message?.meta?.agentStates ?? [];
  const steps = message?.meta?.agentSteps ?? [];
  const name = (id?: string) => (id ? steps.find((s) => s.id === id)?.name : undefined);
  const latest = states.at(-1)?.values;
  const editable = agent?.protocol === "langgraph" ? Boolean(threadId) : agent?.protocol === "ag-ui";

  if (!agent) return <p className="px-4 py-6 text-[13px] text-muted">State shows an agent's state after each step. Pick an agent in the model menu to see it.</p>;
  if (!states.length) return <p className="px-4 py-6 text-[13px] text-muted">No state yet. LangGraph graphs and AG-UI agents that share state show it here after a turn.</p>;

  const save = async () => {
    let values: unknown;
    try {
      values = JSON.parse(editing ?? "{}");
    } catch (e: any) {
      toast(`Not valid JSON: ${e?.message}`, "error");
      return;
    }
    try {
      if (agent.protocol === "langgraph") {
        await api(`/api/agents/${encodeURIComponent(agent.id)}/state`, { body: { threadId, values } });
        toast("State saved to the thread. Your next message continues from it.", "success");
      } else {
        setAgentState(values);
        toast("State updated. The agent gets it with your next message.", "success");
      }
      setEditing(undefined);
    } catch (e: any) {
      toast(e?.message ?? "Couldn't save the state", "error");
    }
  };

  // For LangGraph, lists like `messages` are appended by the graph's reducers: leave them out of the edit.
  const editableValues = () => {
    if (!latest || typeof latest !== "object") return latest;
    const { messages: _m, ...rest } = latest as Record<string, unknown>;
    return agent.protocol === "langgraph" ? rest : latest;
  };

  return (
    <div className="space-y-3 p-3">
      {editable && !editing && (
        <Button size="xs" variant="outline" icon={<Pencil className="h-3 w-3" />} onClick={() => setEditing(JSON.stringify(editableValues(), null, 2))}>
          Edit state
        </Button>
      )}
      {editing !== undefined && (
        <div className="space-y-2 rounded-lg border border-accent/40 p-2">
          <p className="text-[12px] text-muted">
            {agent.protocol === "langgraph" ? "Only the keys you keep are updated. Lists such as messages go through the graph's reducers, so they're left out." : "The agent receives this state with your next message."}
          </p>
          <Textarea mono rows={10} value={editing} onChange={(e) => setEditing(e.target.value)} />
          <div className="flex justify-end gap-1.5">
            <Button size="xs" variant="ghost" onClick={() => setEditing(undefined)}>
              Cancel
            </Button>
            <Button size="xs" variant="primary" onClick={() => void save()}>
              Save state
            </Button>
          </div>
        </div>
      )}
      {[...states].reverse().map((s, i, all) => {
        // Entries from a step are that step's update (its keys), unless the agent sends its whole state
        // each time (AG-UI snapshots); whole states show what changed since the one before.
        const partial = Boolean(s.stepId) && !s.full;
        const before = all.slice(i + 1).find((x) => !x.stepId || x.full)?.values;
        const keys = partial ? Object.keys((s.values ?? {}) as object) : changed(before, s.values);
        return (
          <div key={states.length - i} className="rounded-lg border border-line">
            <div className="flex flex-wrap items-center gap-1.5 border-b border-line px-2.5 py-1.5 text-[12px]">
              <span className="font-medium">{partial ? `Update from ${name(s.stepId) ?? "a step"}` : i === 0 ? "State now" : s.stepId ? `State after ${name(s.stepId) ?? "a step"}` : "State"}</span>
              <span className="flex-1" />
              {keys.slice(0, 4).map((k) => (
                <Badge key={k} tone="accent">
                  {k}
                </Badge>
              ))}
              {keys.length > 4 && <span className="text-[11px] text-subtle">+{keys.length - 4}</span>}
            </div>
            <JsonView value={s.values} maxHeight="16rem" />
          </div>
        );
      })}
    </div>
  );
}

interface Checkpoint {
  values: unknown;
  next: string[];
  checkpoint?: { checkpoint_id?: string };
  metadata?: { step?: number; source?: string; writes?: Record<string, unknown> | null };
  created_at?: string | null;
}

const withoutMessages = (values: unknown) => {
  if (!values || typeof values !== "object") return values;
  const { messages: _m, ...rest } = values as Record<string, unknown>;
  return rest;
};

/**
 * LangGraph time-travel: the thread's checkpoints, newest first. "Fork here"
 * runs the graph on from that checkpoint; "Edit & fork" changes its state
 * first. Either way the reply lands in this chat as a new turn, and the
 * thread continues from the fork.
 */
export function AgentCheckpoints() {
  const { agent, threadId, live } = useAgentTurn();
  const send = useStore((s) => s.send);
  const toast = useStore((s) => s.toast);
  const [history, setHistory] = useState<Checkpoint[]>();
  const [error, setError] = useState<string>();
  const [editing, setEditing] = useState<{ id: string; step?: number; text: string }>();
  const turns = useStore((s) => s.session.messages.length);

  useEffect(() => {
    if (agent?.protocol !== "langgraph" || !threadId || live) return;
    setError(undefined);
    api<Checkpoint[]>(`/api/agents/${encodeURIComponent(agent.id)}/history?threadId=${encodeURIComponent(threadId)}`)
      .then(setHistory)
      .catch((e) => setError(e?.message ?? String(e)));
  }, [agent?.id, agent?.protocol, threadId, live, turns]);

  if (agent?.protocol !== "langgraph" || !threadId) return null;
  const label = (c: Checkpoint) => `step ${c.metadata?.step ?? "?"}${c.next?.length ? `, before ${c.next.join(", ")}` : ", at the end"}`;
  const fork = (checkpointId: string, text: string) => void send(text, { agentCheckpoint: checkpointId, via: "checkpoint" });
  const editAndFork = async () => {
    if (!editing) return;
    let values: unknown;
    try {
      values = JSON.parse(editing.text);
    } catch (e: any) {
      toast(`Not valid JSON: ${e?.message}`, "error");
      return;
    }
    try {
      const out = await api<{ checkpoint: { checkpoint_id: string } }>(`/api/agents/${encodeURIComponent(agent.id)}/state`, { body: { threadId, values, checkpointId: editing.id } });
      setEditing(undefined);
      fork(out.checkpoint.checkpoint_id, `↩ Forked from step ${editing.step ?? "?"} with edited state`);
    } catch (e: any) {
      toast(e?.message ?? "Couldn't change the state", "error");
    }
  };

  return (
    <div className="border-t border-line p-3">
      <div className="mb-2 flex items-center gap-1.5 text-[11px] font-medium tracking-wide text-subtle uppercase">
        <History className="h-3.5 w-3.5" /> Checkpoints · go back and fork
      </div>
      {error && <p className="text-[12.5px] text-err">{error}</p>}
      {!history && !error && <Spinner className="text-accent" />}
      <div className="space-y-1">
        {history?.map((c, i) => {
          const id = c.checkpoint?.checkpoint_id;
          if (!id) return null;
          return (
            <div key={id} className="rounded-lg border border-line px-2.5 py-1.5">
              <div className="flex items-center gap-1.5 text-[12.5px]">
                <span className="font-medium">{i === 0 ? "Now" : `Step ${c.metadata?.step ?? "?"}`}</span>
                <span className="truncate text-muted">{c.next?.length ? `before ${c.next.join(", ")}` : "end of the turn"}</span>
                <span className="flex-1" />
                {i > 0 && (
                  <>
                    <Button size="xs" variant="ghost" icon={<GitFork className="h-3 w-3" />} disabled={live} onClick={() => fork(id, `↩ Forked from ${label(c)}`)}>
                      Fork here
                    </Button>
                    <Button size="xs" variant="ghost" icon={<Pencil className="h-3 w-3" />} disabled={live} onClick={() => setEditing({ id, step: c.metadata?.step, text: JSON.stringify(withoutMessages(c.values), null, 2) })}>
                      Edit & fork
                    </Button>
                  </>
                )}
              </div>
              {editing?.id === id && (
                <div className="mt-2 space-y-2">
                  <p className="text-[12px] text-muted">The state at {label(c)}. Change what you want, then the graph runs on from there.</p>
                  <Textarea mono rows={8} value={editing.text} onChange={(e) => setEditing({ ...editing, text: e.target.value })} />
                  <div className="flex justify-end gap-1.5">
                    <Button size="xs" variant="ghost" onClick={() => setEditing(undefined)}>
                      Cancel
                    </Button>
                    <Button size="xs" variant="primary" onClick={() => void editAndFork()}>
                      Fork with this state
                    </Button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
