import { Bot, CheckCircle2, ChevronRight, CircleSlash, CornerDownRight, Hand, ListTree, Users, Workflow } from "lucide-react";
import type { AgentStepKind, AgentStepRef, Part } from "../types";
import { cn } from "./ui";

const ICON: Record<AgentStepKind, typeof Bot> = { node: Workflow, agent: Bot, task: ListTree, flow: Users, subagent: Bot, step: Workflow };

/** Which graph node, crew agent or subagent wrote the parts below. */
export function StepChip({ step }: { step: AgentStepRef }) {
  const Icon = ICON[step.kind] ?? Workflow;
  const path = step.path && step.path.length > 1 ? step.path : [step.name];
  return (
    <div className="flex items-center gap-1 text-[11.5px] text-subtle" title={`${step.kind} · ${path.join(" › ")}`}>
      <Icon className="h-3 w-3 text-violet" />
      {path.map((name, i) => (
        <span key={i} className="inline-flex items-center gap-1">
          {i > 0 && <ChevronRight className="h-3 w-3 opacity-60" />}
          <span className={cn(i === path.length - 1 ? "font-medium text-muted" : "")}>{name}</span>
        </span>
      ))}
    </div>
  );
}

function show(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

/** An agent paused for the user (interrupt, approval, input-required), and what they answered. */
export function InterruptCard({ part }: { part: Extract<Part, { type: "interrupt" }> }) {
  if (part.kind === "steer")
    return (
      <div className="flex items-start gap-2 rounded-xl border border-line bg-panel-2/40 px-3.5 py-2 text-[13.5px]">
        <CornerDownRight className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
        <div className="min-w-0 flex-1">
          <div className="text-[11px] font-medium tracking-wide text-subtle uppercase">You steered the run</div>
          <div className="break-words whitespace-pre-wrap">{part.title}</div>
        </div>
      </div>
    );
  const Icon = part.status === "answered" ? CheckCircle2 : part.status === "cancelled" ? CircleSlash : Hand;
  return (
    <div className={cn("rounded-xl border px-3.5 py-2.5 text-[13.5px]", part.status === "pending" ? "border-warn/40 bg-warn/5" : "border-line bg-panel-2/40")}>
      <div className="flex items-start gap-2">
        <Icon className={cn("mt-0.5 h-4 w-4 shrink-0", part.status === "answered" ? "text-ok" : part.status === "cancelled" ? "text-subtle" : "text-warn")} />
        <div className="min-w-0 flex-1">
          <div className="text-[11px] font-medium tracking-wide text-subtle uppercase">
            {part.status === "pending" ? "Waiting for you" : part.status === "answered" ? "The agent asked you" : "You declined"}
          </div>
          <div className="break-words whitespace-pre-wrap">{part.title}</div>
          {part.status === "answered" && part.answer !== undefined && (
            <div className="mt-1 text-[12.5px] text-muted">
              You answered: <span className="font-mono text-fg">{show(part.answer).slice(0, 300)}</span>
            </div>
          )}
          {part.status === "pending" && <div className="mt-1 text-[12.5px] text-muted">Reply below to continue.</div>}
        </div>
      </div>
    </div>
  );
}
