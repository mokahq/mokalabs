import { Bot, ListTree, Pin, PinOff, RefreshCw, Users, Workflow } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { renderMermaid } from "../mermaid";
import { useStore } from "../store";
import type { AgentConfig, AgentStepRecord, UiMessage } from "../types";
import { IconButton, Spinner, cn, formatMs } from "./ui";

interface LangGraphGraph {
  nodes: Array<{ id: string | number; data?: any }>;
  edges: Array<{ source: string | number; target: string | number; conditional?: boolean }>;
}

/** The workspace's agent and its latest turn (the one shown in Graph and State). */
export function useAgentTurn(): { agent?: AgentConfig; message?: UiMessage; live: boolean; threadId?: string } {
  const agent = useStore((s) => s.config.agents.find((a) => a.id === s.workspace()?.agentId));
  const messages = useStore((s) => s.session.messages);
  const modelMessages = useStore((s) => s.session.modelMessages);
  const streaming = useStore((s) => s.streaming);
  const message = [...messages].reverse().find((m) => m.role === "assistant");
  const meta = [...(modelMessages as any[])].reverse().find((m) => m?.role === "assistant" && m.providerOptions?.moka)?.providerOptions?.moka;
  return { agent, message, live: streaming && message === messages.at(-1), threadId: meta?.threadId };
}

const ICON = { node: Workflow, agent: Bot, task: ListTree, flow: Users, subagent: Bot, step: Workflow } as const;

/** Visits per node name (top-level steps), and which nodes are running now. */
function visits(steps: AgentStepRecord[], live: boolean) {
  const counts = new Map<string, number>();
  const running = new Set<string>();
  for (const s of steps) {
    counts.set(s.name, (counts.get(s.name) ?? 0) + 1);
    if (live && s.durationMs === undefined) running.add(s.name);
  }
  return { counts, running };
}

const safe = (text: string) => text.replace(/["<>]/g, "'");

/** LangGraph's graph as a Mermaid flowchart: visited nodes filled, running ones outlined. */
export function graphToMermaid(graph: LangGraphGraph, counts: Map<string, number>, running: Set<string>): string {
  const ids = new Map(graph.nodes.map((n, i) => [String(n.id), `n${i}`]));
  const lines = ["flowchart TD"];
  for (const node of graph.nodes) {
    const id = String(node.id);
    const name = id === "__start__" ? "start" : id === "__end__" ? "end" : (node.data?.name ?? id).toString().split(":").at(-1)!;
    const count = counts.get(name) ?? counts.get(id) ?? 0;
    const label = safe(count > 1 ? `${name} ×${count}` : name);
    const shape = id === "__start__" || id === "__end__" ? `(["${label}"])` : `["${label}"]`;
    lines.push(`  ${ids.get(id)}${shape}`);
    if (running.has(name)) lines.push(`  class ${ids.get(id)} running`);
    else if (count > 0) lines.push(`  class ${ids.get(id)} visited`);
  }
  for (const edge of graph.edges) {
    const a = ids.get(String(edge.source));
    const b = ids.get(String(edge.target));
    if (a && b) lines.push(`  ${a} ${edge.conditional ? "-.->" : "-->"} ${b}`);
  }
  lines.push("  classDef visited fill:#f6e6d9,stroke:#b8622c,color:#5a2d10");
  lines.push("  classDef running fill:#fff4d6,stroke:#d08a00,stroke-width:3px,color:#5a3d00");
  return lines.join("\n");
}

/** The steps the agent ran, as a tree (CrewAI, AG-UI, Hermes subagents…). */
function StepTree({ steps, live }: { steps: AgentStepRecord[]; live: boolean }) {
  const children = useMemo(() => {
    const map = new Map<string | undefined, AgentStepRecord[]>();
    const ids = new Set(steps.map((s) => s.id));
    for (const s of steps) {
      const parent = s.parentId && ids.has(s.parentId) ? s.parentId : undefined;
      map.set(parent, [...(map.get(parent) ?? []), s]);
    }
    return map;
  }, [steps]);
  const render = (parent: string | undefined, depth: number): React.ReactNode =>
    (children.get(parent) ?? []).map((s) => {
      const Icon = ICON[s.kind] ?? Workflow;
      const running = live && s.durationMs === undefined;
      return (
        <div key={s.id}>
          <div className="flex items-center gap-1.5 py-0.5 text-[12.5px]" style={{ paddingLeft: depth * 14 }}>
            <Icon className={cn("h-3.5 w-3.5 shrink-0", running ? "animate-pulse text-warn" : s.error ? "text-err" : "text-violet")} />
            <span className={cn("truncate", running && "font-medium")}>{s.name}</span>
            <span className="text-[11px] text-subtle">{s.kind}</span>
            <span className="flex-1" />
            {s.error ? <span className="text-[11px] text-err">failed</span> : s.durationMs !== undefined ? <span className="font-mono text-[11px] text-subtle">{formatMs(s.durationMs)}</span> : running ? <Spinner className="h-3 w-3 text-warn" /> : null}
          </div>
          {render(s.id, depth + 1)}
        </div>
      );
    });
  return <div>{render(undefined, 0)}</div>;
}

export function AgentGraph({ pinned }: { pinned?: boolean }) {
  const { agent, message, live } = useAgentTurn();
  const dark = useStore((s) => s.theme === "dark");
  const graphPinned = useStore((s) => s.graphPinned);
  const set = useStore((s) => s.set);
  const [graph, setGraph] = useState<LangGraphGraph>();
  const [error, setError] = useState<string>();
  const [svg, setSvg] = useState<string>();
  const [reload, setReload] = useState(0);
  const steps = message?.meta?.agentSteps ?? [];
  const { counts, running } = useMemo(() => visits(steps.filter((s) => !s.parentId), live), [steps, live]);

  useEffect(() => {
    setGraph(undefined);
    setError(undefined);
    if (agent?.protocol !== "langgraph") return;
    api<{ kind: string; graph?: LangGraphGraph }>(`/api/agents/${encodeURIComponent(agent.id)}/graph`)
      .then((r) => setGraph(r.graph))
      .catch((e) => setError(e?.message ?? String(e)));
  }, [agent?.id, agent?.protocol, reload]);

  const code = graph ? graphToMermaid(graph, counts, running) : undefined;
  useEffect(() => {
    if (!code) return setSvg(undefined);
    let cancelled = false;
    renderMermaid(code, dark)
      .then((out) => !cancelled && setSvg(out))
      .catch((e) => !cancelled && setError(String(e?.message ?? e)));
    return () => {
      cancelled = true;
    };
  }, [code, dark]);

  if (!agent) return <p className="px-4 py-6 text-[13px] text-muted">The Graph shows an agent's nodes and steps. Pick an agent in the model menu to see it.</p>;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-1 border-b border-line px-3 py-1.5 text-[12px] text-muted">
        <span className="font-medium text-fg">{agent.name}</span>
        <span>· {agent.protocol === "langgraph" ? "LangGraph graph" : "steps of the last turn"}</span>
        <span className="flex-1" />
        {agent.protocol === "langgraph" && (
          <IconButton label="Reload the graph" className="h-6 w-6" onClick={() => setReload((n) => n + 1)}>
            <RefreshCw className="h-3 w-3" />
          </IconButton>
        )}
        <IconButton label={graphPinned ? "Unpin from the chat" : "Pin next to the chat"} className="h-6 w-6" onClick={() => set({ graphPinned: !graphPinned })}>
          {graphPinned || pinned ? <PinOff className="h-3 w-3" /> : <Pin className="h-3 w-3" />}
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-3">
        {error && <p className="mb-2 text-[12.5px] text-err">{error}</p>}
        {agent.protocol === "langgraph" && !svg && !error && <Spinner className="text-accent" />}
        {svg && <div className="[&_svg]:mx-auto [&_svg]:h-auto [&_svg]:max-w-full" dangerouslySetInnerHTML={{ __html: svg }} />}
        {steps.length > 0 ? (
          <div className={cn(svg && "mt-4 border-t border-line pt-3")}>
            <div className="mb-1 text-[11px] font-medium tracking-wide text-subtle uppercase">Last turn · {steps.length} steps</div>
            <StepTree steps={steps} live={live} />
          </div>
        ) : (
          !svg && <p className="text-[13px] text-muted">Send a message: the steps the agent runs appear here.</p>
        )}
      </div>
    </div>
  );
}
