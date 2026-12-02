import {
  AlertTriangle,
  ArrowUp,
  AtSign,
  Database,
  FileText,
  Paperclip,
  Play,
  Slash,
  X,
  Brain,
  ChevronRight,
  Clock,
  Gauge,
  Hammer,
  RotateCcw,
  Settings2,
  Sparkles,
  Square,
  Star,
  Wrench,
  Zap,
  Globe,
  CornerDownRight,
} from "lucide-react";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { uid } from "../runner";
import { useStore } from "../store";
import type { Attachment, Part, UiMessage } from "../types";
import { DOCX, documentText } from "../extract";
import { REPO_URL } from "../links";
import { AUDIO_ACCEPT, ReasoningPicker, RecordButton, isAudioFile } from "./ModelControls";
import { SearchControl } from "./SearchControl";
import { InterruptCard, StepChip } from "./AgentParts";
import { previewKind } from "../preview";
import { MokaPortrait, useMokaBranding } from "./Moka";
import { ApprovalBar, usePendingApproval } from "./Interactions";
import { Markdown } from "./Markdown";
import { BudgetBadge } from "./Budget";
import { BranchBar, ForkDivider, ForkMenu } from "./Fork";
import { PausedBar, ToolBreakDot } from "./Breakpoints";
import { ToolFiles } from "./Preview";
import { ToolUi } from "./ToolUi";
import { Badge, Button, CopyButton, IconButton, JsonView, Kbd, Spinner, cn, formatMs, formatNumber } from "./ui";

/** The default starter prompt about Moka (see the sandbox's default workspace). */
const MOKA_STARTER = "What is Moka and how do I add my own MCP server?";

export function ChatView() {
  const session = useStore((s) => s.session);
  const streaming = useStore((s) => s.streaming);
  const presenter = useStore((s) => s.presenter);
  const replaying = useStore((s) => s.replaying);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [session.messages]);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {replaying && (
        <div className="pointer-events-none absolute top-3 left-1/2 z-10 -translate-x-1/2">
          <span className="pointer-events-auto inline-flex items-center gap-2 rounded-full border border-accent/30 bg-panel px-3 py-1 text-[12px] text-accent shadow-soft">
            <Play className="h-3 w-3" /> Replaying a saved chat (no model calls)
          </span>
        </div>
      )}
      <div
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        {session.messages.length === 0 ? (
          <EmptyChat />
        ) : (
          <div className={cn("mx-auto w-full px-5 pt-6 pb-10", presenter ? "max-w-4xl" : "max-w-3xl")}>
            {session.messages.map((m, i) => (
              <MessageView key={m.id} message={m} live={streaming && i === session.messages.length - 1} last={i === session.messages.length - 1} />
            ))}
          </div>
        )}
      </div>
      <div className="px-5">
        <PausedBar />
      </div>
      <Composer />
    </div>
  );
}

function EmptyChat() {
  const workspace = useStore((s) => s.workspace());
  const presenter = useStore((s) => s.presenter);
  const config = useStore((s) => s.config);
  const saveConfig = useStore((s) => s.saveConfig);
  const mcp = useStore((s) => s.mcp);
  const skills = useStore((s) => s.skills);
  const send = useStore((s) => s.send);
  const openSettings = useStore((s) => s.openSettings);
  const agent = config.agents.find((a) => a.id === workspace.agentId);
  const llm = agent ? { name: agent.name, model: agent.protocol === "a2a" ? "A2A agent" : "AG-UI agent" } : (config.llms.find((l) => l.id === workspace.llmId) ?? config.llms[0]);
  const toolCount = workspace.mcpServerIds.reduce((n, id) => n + (mcp[id]?.tools.length ?? 0), 0);
  const wsSkills = skills.filter((s) => workspace.skillIds.includes(s.id));
  const branded = useMokaBranding();
  // With branding off, leave out the default prompt that asks about Moka itself.
  const starters = (workspace.starterPrompts ?? []).filter((p) => branded || p !== MOKA_STARTER);

  return (
    <div className="relative flex min-h-full flex-col items-center justify-center px-6 py-16">
      <div className="glow pointer-events-none absolute inset-x-0 top-0 h-80" />
      <div className="relative w-full max-w-2xl text-center">
        {branded && <MokaPortrait className="mx-auto mb-4" />}
        <h1 className="text-2xl font-semibold tracking-tight">{workspace.name !== "Default" ? workspace.name : branded ? "What are we brewing?" : "What can I help with?"}</h1>
        <div className="mt-3 flex flex-wrap items-center justify-center gap-1.5 text-[13px] text-muted">
          {llm ? (
            <Badge tone="accent">
              <Zap className="h-3 w-3" /> {llm.name} · {llm.model}
            </Badge>
          ) : (
            <button onClick={() => openSettings("models")}>
              <Badge tone="warn">
                <AlertTriangle className="h-3 w-3" /> No model — add one
              </Badge>
            </button>
          )}
          <BudgetBadge toolCount={toolCount} servers={workspace.mcpServerIds.length} />
          <button onClick={() => openSettings("skills")}>
            <Badge tone="violet">
              <Sparkles className="h-3 w-3" /> {wsSkills.length} skills
            </Badge>
          </button>
        </div>

        {!llm && (
          <div className="mx-auto mt-8 max-w-md rounded-xl border border-line bg-panel p-5 text-left shadow-soft">
            <p className="text-sm font-medium">Connect a model to start</p>
            <p className="mt-1 text-[13px] text-muted">
              Set <code className="font-mono text-accent">OPENAI_API_KEY</code>, <code className="font-mono text-accent">ANTHROPIC_API_KEY</code> or run Ollama and restart — or add any provider in a few clicks.
            </p>
            <Button className="mt-4" variant="primary" icon={<Settings2 className="h-4 w-4" />} onClick={() => openSettings("models")}>
              Add a model
            </Button>
          </div>
        )}

        {llm && starters.length > 0 && (
          <div className="mt-8 grid gap-2 sm:grid-cols-2">
            {starters.map((prompt) => (
              <button
                key={prompt}
                onClick={() => send(prompt)}
                className="group rounded-xl border border-line bg-panel px-4 py-3 text-left text-[13px] text-muted shadow-sm transition-all hover:-translate-y-px hover:border-accent/40 hover:text-fg"
              >
                <span className="line-clamp-2">{prompt}</span>
              </button>
            ))}
          </div>
        )}
        {!presenter && branded && config.ui?.starLink !== false && (
          <div className="mt-10 inline-flex items-center gap-2 text-[12px] text-subtle">
            <a href={REPO_URL} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 transition-colors hover:text-accent">
              <Star className="h-3.5 w-3.5" />
              Enjoying Moka? Star it on GitHub
            </a>
            <span aria-hidden>·</span>
            <button
              title="Hide this line (turn it back on in Settings → Config file)"
              className="transition-colors hover:text-fg"
              onClick={() => saveConfig({ ...config, ui: { ...config.ui, starLink: false } }, "Star link hidden. Turn it back on in Settings → Config file.")}
            >
              Hide
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** "just now", "5 min ago", "3 h ago", "yesterday", or the date. */
function timeAgo(at: number, now: number): string {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  if (hours < 48) return "yesterday";
  return new Date(at).toLocaleDateString();
}

function MessageView({ message, live, last }: { message: UiMessage; live: boolean; last: boolean }) {
  const retry = useStore((s) => s.retry);
  const rerun = useStore((s) => s.rerun);
  const streaming = useStore((s) => s.streaming);
  // Refreshed on hover, so "2 min ago" is current when it's shown.
  const [now, setNow] = useState(() => Date.now());
  const laterMessages = useStore((s) => s.session.messages.length - 1 - s.session.messages.findIndex((m) => m.id === message.id));
  const openSettings = useStore((s) => s.openSettings);
  const set = useStore((s) => s.set);
  const events = useStore((s) => s.events);
  const toast = useStore((s) => s.toast);
  const openPreview = useStore((s) => s.openPreview);
  const hasEvents = Boolean(message.meta?.runId && events.some((e) => e.runId === message.meta!.runId));

  if (message.role === "user") {
    const text = message.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
    if (message.meta?.via) {
      return (
        <div className="animate-in mb-6 flex justify-end">
          <div className="inline-flex max-w-[85%] items-center gap-2 rounded-full border border-accent/30 bg-accent-soft/60 px-3.5 py-1.5 text-[13px] text-accent">
            <Sparkles className="h-3.5 w-3.5" />
            <span className="truncate">{message.meta.via === "a2ui" ? text : `From app: ${text}`}</span>
          </div>
        </div>
      );
    }
    const files = message.parts.filter((p): p is Extract<Part, { type: "attachment" }> => p.type === "attachment");
    return (
      <div className="animate-in group/user mb-6 flex flex-col items-end gap-1.5" onMouseEnter={() => setNow(Date.now())}>
        {files.length > 0 && (
          <div className="flex max-w-[85%] flex-wrap justify-end gap-1.5">
            {files.map((f) =>
              f.attachment.kind === "image" && f.attachment.dataUrl ? (
                <button key={f.attachment.id} onClick={() => openPreview(f.attachment.id)} title={`Open ${f.attachment.name}`}>
                  <img src={f.attachment.dataUrl} alt={f.attachment.name} className="max-h-48 max-w-64 rounded-xl border border-line object-cover hover:border-accent/50" />
                </button>
              ) : (
                <AttachmentChip key={f.attachment.id} attachment={f.attachment} onOpen={() => openPreview(f.attachment.id)} />
              ),
            )}
          </div>
        )}
        {text && (
          // Leaves room on the left for the hover actions.
          <div className="relative max-w-[min(85%,calc(100%-10rem))]">
            <div className="rounded-2xl rounded-br-md bg-accent-soft px-4 py-2.5 text-[15px] leading-relaxed whitespace-pre-wrap text-fg">{text}</div>
            {!streaming && (
              // To the left of the bubble, shown on hover: takes no space and covers nothing.
              <div className="absolute right-full bottom-0.5 mr-1.5 flex items-center gap-0.5 whitespace-nowrap text-subtle opacity-0 transition-opacity touch-show group-hover/user:opacity-100 focus-within:opacity-100">
                {message.meta?.sentAt && (
                  <span className="mr-1 text-[11px]" title={new Date(message.meta.sentAt).toLocaleString()}>
                    {timeAgo(message.meta.sentAt, now)}
                  </span>
                )}
                <CopyButton text={text} className="h-6 w-6" />
                <IconButton
                  label={laterMessages > 1 ? "Run again from here (replaces the replies after it)" : "Run again"}
                  className="h-6 w-6"
                  onClick={() => void rerun(message.id)}
                >
                  <RotateCcw className="h-3 w-3" />
                </IconButton>
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  const meta = message.meta ?? {};
  const text = message.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
  const empty = message.parts.length === 0;
  const toolParts = message.parts.filter((p) => p.type === "tool").length;
  const inherited = message.meta?.inherited ?? 0;

  return (
    <div className="animate-in group mb-8">
      <div className="space-y-3 text-[15px]">
        {empty && live && (
          <div className="flex items-center gap-2 text-sm">
            <Spinner className="text-accent" />
            <span className="shimmer font-medium">Thinking…</span>
          </div>
        )}
        {message.parts.map((part, i) => (
          <Fragment key={i}>
            {i === inherited && inherited > 0 && <ForkDivider message={message} />}
            {/* Remote agents: which node or agent wrote what follows. */}
            {"step" in part && part.step && part.step.id !== (message.parts[i - 1] as { step?: { id: string } } | undefined)?.step?.id && <StepChip step={part.step} />}
            {/* Parts shared with the branch this one was forked from are dimmed. */}
            <div className={cn("group/part relative", i < inherited && "opacity-60 transition-opacity hover:opacity-100")}>
              {!streaming && part.type !== "attachment" && (
                <div className="absolute top-0.5 -left-10 hidden opacity-0 transition-opacity group-hover/part:opacity-100 focus-within:opacity-100 md:block">
                  <ForkMenu message={message} partIndex={i} />
                </div>
              )}
              {/* The breakpoint gutter: pause before this tool next time. */}
              {part.type === "tool" && part.serverId && (
                <div className="absolute top-[11px] -left-[15px] hidden md:block">
                  <ToolBreakDot tool={part.tool} />
                </div>
              )}
              <PartView part={part} messageId={message.id} live={live && i === message.parts.length - 1} />
            </div>
          </Fragment>
        ))}
        {message.fork && (inherited === 0 || inherited >= message.parts.length) && <ForkDivider message={message} />}
        {meta.error && (
          <div className="flex items-start gap-3 rounded-xl border border-err/25 bg-err/5 px-4 py-3 text-sm">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-err" />
            <div className="min-w-0 flex-1">
              <p className="font-medium text-err">{meta.error === "Stopped" ? "Stopped" : "Something went wrong"}</p>
              {meta.error !== "Stopped" && <p className="mt-0.5 break-words text-muted">{meta.error}</p>}
              {last && (
                <div className="mt-2 flex gap-2">
                  <Button size="xs" variant="outline" icon={<RotateCcw className="h-3 w-3" />} onClick={() => retry()}>
                    Retry
                  </Button>
                  {meta.errorKind === "context-overflow" && (
                    <Button size="xs" variant="outline" icon={<Gauge className="h-3 w-3" />} onClick={() => set({ budgetOpen: true })}>
                      See what fills the context
                    </Button>
                  )}
                  {meta.error !== "Stopped" && (
                    <Button size="xs" variant="ghost" onClick={() => openSettings("models")}>
                      Check model settings
                    </Button>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
      {!live && !empty && (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-subtle opacity-70 transition-opacity group-hover:opacity-100">
          <BranchBar message={message} />
          {meta.model && <span className="font-medium">{meta.model}</span>}
          {meta.durationMs !== undefined && (
            <span className="inline-flex items-center gap-1">
              <Clock className="h-3 w-3" />
              {formatMs(meta.durationMs)}
            </span>
          )}
          {meta.firstTokenMs !== undefined && <span>TTFT {formatMs(meta.firstTokenMs)}</span>}
          {tokensPerSecond(meta, toolParts) && <span title="Output tokens per second, after the first token">{tokensPerSecond(meta, toolParts)} tok/s</span>}
          {meta.usage?.totalTokens !== undefined && (
            <span>
              {formatNumber(meta.usage.inputTokens)} in · {formatNumber(meta.usage.outputTokens)} out
            </span>
          )}
          {toolParts > 0 && (
            <span className="inline-flex items-center gap-1">
              <Hammer className="h-3 w-3" />
              {toolParts} tool {toolParts === 1 ? "call" : "calls"}
            </span>
          )}
          {meta.steps ? <span>{meta.steps === 1 ? "1 step" : `${meta.steps} steps`}</span> : null}
          <span className="flex-1" />
          {meta.runId && (
            <button
              className="hover:text-fg"
              title={hasEvents ? "Show this run in the inspector" : "This run's events are no longer in the inspector"}
              onClick={() => {
                const first = events.find((e) => e.runId === meta.runId);
                if (!first) {
                  toast("This run's events aren't in the inspector anymore. Events are kept in memory, so they're cleared when Moka restarts or you press Clear.");
                  return;
                }
                useStore.getState().inspect(first.id);
              }}
            >
              Inspect run →
            </button>
          )}
          {text && <CopyButton text={text} className="h-6 w-6" />}
        </div>
      )}
    </div>
  );
}

/** Generation speed of a reply without tool calls (tool time would skew it): output tokens over the time after the first token. */
export function tokensPerSecond(meta: NonNullable<UiMessage["meta"]>, toolParts: number): number | undefined {
  const out = meta.usage?.outputTokens;
  if (toolParts > 0 || !out || out < 8 || meta.durationMs === undefined || meta.firstTokenMs === undefined) return undefined;
  const seconds = (meta.durationMs - meta.firstTokenMs) / 1000;
  return seconds >= 0.2 ? Math.round(out / seconds) : undefined;
}

function PartView({ part, messageId, live }: { part: Part; messageId: string; live: boolean }) {
  if (part.type === "attachment") return <AttachmentChip attachment={part.attachment} />;
  if (part.type === "text") {
    // A reply that is a whole HTML page without a code fence: show it like one.
    const text = !live && /^\s*(<!doctype html|<html[\s>])/i.test(part.text) ? `\`\`\`\`html\n${part.text.trim()}\n\`\`\`\`` : part.text;
    const body = <Markdown text={text} className={live ? "caret" : undefined} messageId={live ? undefined : messageId} />;
    return part.edited ? (
      <div>
        <Badge tone="violet">✎ edited by you</Badge>
        <div className="mt-1.5">{body}</div>
      </div>
    ) : (
      body
    );
  }
  if (part.type === "reasoning") return <Reasoning text={part.text} live={live} ms={part.ms} />;
  if (part.type === "interrupt") return <InterruptCard part={part} />;
  return (
    <div className="space-y-2">
      <ToolCard part={part} />
      {part.ui && <ToolUi part={part} />}
      {part.status === "done" && <ToolFiles part={part} messageId={messageId} />}
    </div>
  );
}

/**
 * The model's thinking, like Copilot or Claude Code show it: open and
 * streaming while the model thinks ("Thinking… 4s"), then folded to
 * "Thought for 6s". Click to read it again.
 */
function Reasoning({ text, live, ms }: { text: string; live: boolean; ms?: number }) {
  const [open, setOpen] = useState<boolean>();
  const shown = open ?? live;
  const elapsed = useElapsed(live);
  const body = useRef<HTMLDivElement>(null);
  // Follow the newest thoughts while they stream in.
  useLayoutEffect(() => {
    if (live && shown && body.current) body.current.scrollTop = body.current.scrollHeight;
  }, [text, live, shown]);
  const seconds = ms !== undefined ? Math.max(1, Math.round(ms / 1000)) : undefined;
  return (
    <div className="group/think">
      <button
        className="flex items-center gap-1.5 rounded-md py-1 text-[13px] text-muted hover:text-fg"
        onClick={() => setOpen(!shown)}
        aria-expanded={shown}
      >
        <Brain className={cn("h-3.5 w-3.5", live && "text-accent")} />
        {live ? (
          <span className="shimmer font-medium">Thinking…</span>
        ) : (
          <span className="font-medium">{seconds ? `Thought for ${seconds}s` : "Thought"}</span>
        )}
        {live && elapsed > 0 && <span className="font-mono text-[11.5px] text-subtle">{elapsed}s</span>}
        <ChevronRight className={cn("h-3.5 w-3.5 transition-transform", shown && "rotate-90")} />
      </button>
      {shown && (
        <div
          ref={body}
          className={cn("mt-1 ml-[7px] border-l-2 border-line pl-4 text-[13px] leading-relaxed text-muted [&_p]:my-1.5", live && "max-h-56 overflow-y-auto")}
        >
          <Markdown text={text} className={cn("text-[13px] text-muted", live && "caret")} />
        </div>
      )}
    </div>
  );
}

/** Latest `notifications/progress` for a tool call, from the inspector stream. */
function useToolProgress(id: string, running: boolean) {
  const events = useStore((s) => s.events);
  return useMemo(() => {
    if (!running) return undefined;
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]!;
      if (e.kind === "tool.progress" && (e.data as any)?.id === id) return e.data as { progress: number; total?: number; message?: string };
    }
    return undefined;
  }, [events, id, running]);
}

/** Seconds since a tool call started, ticking while it runs. */
function useElapsed(running: boolean) {
  const [started] = useState(() => Date.now());
  const [now, setNow] = useState(started);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return Math.floor((now - started) / 1000);
}

function ToolProgress({ progress, elapsed }: { progress?: { progress: number; total?: number; message?: string }; elapsed: number }) {
  const percent = progress?.total ? Math.min(100, (progress.progress / progress.total) * 100) : undefined;
  const clock = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")}`;
  return (
    <div className="px-3 pb-2.5">
      <div className="relative h-1.5 overflow-hidden rounded-full bg-panel-2">
        <div
          className={cn("absolute inset-y-0 left-0 rounded-full bg-accent transition-[width] duration-700", percent === undefined && "w-1/3 animate-pulse")}
          style={percent !== undefined ? { width: `${percent}%` } : undefined}
        />
      </div>
      <div className="mt-1.5 flex items-center gap-2 font-mono text-[11px] text-subtle">
        <span className="min-w-0 flex-1 truncate">{progress?.message ?? (progress ? `${progress.progress}${progress.total ? ` / ${progress.total}` : ""}` : "Working…")}</span>
        {percent !== undefined && <span>{Math.round(percent)}%</span>}
        <span>{clock}</span>
      </div>
    </div>
  );
}

/** Retries of the same call: which attempt this is, and whether a write may have happened zero, one or two times. */
function AttemptBadge({ part }: { part: Extract<Part, { type: "tool" }> }) {
  const attempt = part.lineage?.attempt ?? 1;
  const badge = (tone: "warn" | "neutral", label: string, title: string) => (
    <span title={title}>
      <Badge tone={tone}>{label}</Badge>
    </span>
  );
  if (part.outcomeUnknown) {
    return badge(
      "warn",
      "outcome unknown",
      `The call failed (${part.errorClass}) before the server answered, so it's unknown whether the tool did its work. Check before retrying.`,
    );
  }
  if (part.errorClass === "unknown-tool") return badge("warn", "unknown tool", "The model called a tool that doesn't exist (a made-up or misspelled name), so nothing was sent. Moka fixes names that match exactly one tool; this one didn't.");
  if (part.errorClass === "input") return badge("warn", "invalid arguments", "The model's arguments weren't valid JSON or didn't match the tool's schema, so nothing was sent. The inspector shows the raw arguments.");
  if (part.possibleDoubleWrite) return badge("warn", "may have run twice", "An earlier attempt of this exact call has an unknown outcome, and this one succeeded: the write may have happened twice.");
  if (part.duplicateOf) return badge("warn", "same call again", "The model already made this exact call in this turn. If the tool writes something, it may have happened twice.");
  if (attempt > 1) return badge("neutral", `attempt ${attempt}`, `The model made this exact call ${attempt} times in this turn.`);
  return null;
}

export function ToolCard({ part }: { part: Extract<Part, { type: "tool" }> }) {
  const approval = usePendingApproval(part.id);
  const [open, setOpen] = useState(false);
  const running = part.status === "running";
  const progress = useToolProgress(part.id, running);
  const elapsed = useElapsed(running);
  const inputPreview = useMemo(() => {
    const s = JSON.stringify(part.input ?? {});
    return s === "{}" ? "" : s.length > 80 ? `${s.slice(0, 80)}…` : s;
  }, [part.input]);
  return (
    <div
      id={`tool-${part.id}`}
      className={cn(
        "overflow-hidden rounded-xl border bg-panel transition-colors",
        approval ? "border-warn/50" : part.status === "error" ? "border-err/30" : running ? "border-accent/40" : "border-line",
      )}
    >
      <button className="flex w-full items-center gap-2.5 px-3 py-2 text-left" onClick={() => setOpen(!open)}>
        <div
          className={cn(
            "flex h-6 w-6 shrink-0 items-center justify-center rounded-md",
            part.status === "error" ? "bg-err/10 text-err" : running ? "text-accent" : "bg-ok/10 text-ok",
          )}
        >
          {running ? <Spinner /> : part.source === "skills" ? <Sparkles className="h-3.5 w-3.5" /> : <Wrench className="h-3.5 w-3.5" />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[13px]">
            <span className="font-mono font-medium">{part.tool}</span>
            <span className="truncate text-subtle">{part.source}</span>
          </div>
          {!open && inputPreview && <div className="truncate font-mono text-[11px] text-subtle">{inputPreview}</div>}
        </div>
        {approval && <Badge tone="warn">waiting for you</Badge>}
        {part.edited && <Badge tone="violet">✎ edited {part.edited}</Badge>}
        <AttemptBadge part={part} />
        {part.durationMs !== undefined && <span className="font-mono text-[11px] text-subtle">{formatMs(part.durationMs)}</span>}
        <ChevronRight className={cn("h-3.5 w-3.5 text-subtle transition-transform", open && "rotate-90")} />
      </button>
      {(open || approval) && (
        <div className="space-y-2 border-t border-line bg-panel-2/40 p-3">
          <div>
            <div className="mb-1 text-[11px] font-medium tracking-wide text-subtle uppercase">Input</div>
            <JsonView value={part.input ?? {}} maxHeight="14rem" />
          </div>
          {part.output !== undefined && (
            <div>
              <div className={cn("mb-1 text-[11px] font-medium tracking-wide uppercase", part.isError ? "text-err" : "text-subtle")}>
                {part.isError ? "Error" : "Output"}
              </div>
              <JsonView value={part.output} maxHeight="18rem" />
            </div>
          )}
        </div>
      )}
      {running && !approval && (progress || elapsed >= 3) && <ToolProgress progress={progress} elapsed={elapsed} />}
      {approval && <ApprovalBar approval={approval} />}
    </div>
  );
}

const MAX_ATTACHMENT = 10 * 1024 * 1024;
const TEXT_EXT = /\.(txt|md|mdx|csv|tsv|json|jsonl|ya?ml|toml|xml|html?|css|js|jsx|ts|tsx|py|rb|go|rs|java|kt|swift|c|h|cpp|cs|php|sh|sql|log|ini|env)$/i;

function readAs(file: File, as: "text" | "dataUrl"): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    if (as === "text") reader.readAsText(file);
    else reader.readAsDataURL(file);
  });
}

/** Speech-to-text servers take files up to 25 MB (OpenAI's limit). */
const MAX_AUDIO = 25 * 1024 * 1024;
const AUDIO_TYPES: Record<string, string> = { wav: "audio/wav", mp3: "audio/mpeg", m4a: "audio/mp4", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", flac: "audio/flac", webm: "audio/webm", aac: "audio/aac", mpga: "audio/mpeg", mpeg: "audio/mpeg", mp4: "audio/mp4" };

async function toAttachment(file: File): Promise<Attachment> {
  if (isAudioFile(file)) {
    if (file.size > MAX_AUDIO) throw new Error(`${file.name} is larger than 25 MB, the most speech-to-text servers take. Cut it into shorter parts.`);
    const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
    const mediaType = file.type.startsWith("audio/") ? file.type : (AUDIO_TYPES[ext] ?? "audio/wav");
    return { id: uid("f"), name: file.name || "audio.wav", mediaType, size: file.size, kind: "file", dataUrl: await readAs(file, "dataUrl") };
  }
  if (file.size > MAX_ATTACHMENT) throw new Error(`${file.name} is larger than 10 MB`);
  const kind = previewKind(file.type, file.name);
  const mediaType = file.type || (kind === "pdf" ? "application/pdf" : kind === "docx" ? DOCX : "application/octet-stream");
  const base = { id: uid("f"), name: file.name || "pasted", mediaType, size: file.size };
  if (mediaType.startsWith("image/")) return { ...base, kind: "image", dataUrl: await readAs(file, "dataUrl") };
  if (mediaType.startsWith("text/") || mediaType.includes("json") || TEXT_EXT.test(file.name)) return { ...base, kind: "text", text: await readAs(file, "text") };
  const dataUrl = await readAs(file, "dataUrl");
  // PDFs and Word files: read the text now, for models that can't take the file itself.
  const text = await documentText(base.name, mediaType, dataUrl).catch(() => undefined);
  return { ...base, kind: "file", dataUrl, ...(text ? { text } : {}) };
}

function AttachmentChip({ attachment, onRemove, onOpen }: { attachment: Pick<Attachment, "name" | "kind" | "dataUrl" | "size" | "uri">; onRemove?: () => void; onOpen?: () => void }) {
  return (
    <span
      className={cn("group inline-flex max-w-56 items-center gap-1.5 rounded-lg border border-line bg-panel-2/70 py-1 pr-1.5 pl-1 text-[12px]", onOpen && "cursor-pointer hover:border-accent/50")}
      onClick={onOpen}
      title={onOpen ? `Open ${attachment.name}` : undefined}
    >
      {attachment.kind === "image" && attachment.dataUrl ? (
        <img src={attachment.dataUrl} alt="" className="h-7 w-7 rounded object-cover" />
      ) : attachment.kind === "resource" ? (
        <Database className="ml-1 h-3.5 w-3.5 text-info" />
      ) : (
        <FileText className="ml-1 h-3.5 w-3.5 text-muted" />
      )}
      <span className="truncate" title={attachment.uri ?? attachment.name}>
        {attachment.name}
      </span>
      {onRemove && (
        <button type="button" aria-label={`Remove ${attachment.name}`} onClick={onRemove} className="text-subtle hover:text-err">
          <X className="h-3 w-3" />
        </button>
      )}
    </span>
  );
}

export { AttachmentChip };

type PromptInfo = { serverId: string; serverName: string; name: string; description?: string; arguments?: Array<{ name: string; description?: string; required?: boolean }> };

/**
 * A run waiting on you (a tool to approve) can sit out of sight: scrolled up in a long
 * chat. Say so above the box, with a way to get to it.
 */
function WaitingForYou() {
  const approval = useStore((s) => Object.values(s.interactions).find((i) => i.kind === "tool-approval"));
  // Is there a tool card for it? Agents' approvals (a LangChain human-in-the-loop request) may have none.
  const [hasCard, setHasCard] = useState(true);
  const cardId = approval?.kind === "tool-approval" ? `tool-${approval.toolCallId}` : "";
  useEffect(() => {
    if (!cardId) return;
    const check = () => setHasCard(Boolean(document.getElementById(cardId)));
    check();
    const timer = setTimeout(check, 300);
    return () => clearTimeout(timer);
  }, [cardId]);
  if (!approval || approval.kind !== "tool-approval") return null;
  if (!hasCard) {
    // Nothing to scroll to: ask here, above the box, rather than in a panel over it.
    return (
      <div className="absolute right-0 bottom-full left-0 z-10 mb-2 overflow-hidden rounded-xl border border-warn/40 bg-elev shadow-soft">
        <div className="flex items-center gap-2 px-3 pt-2 text-[12.5px] text-muted">
          <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-warn" />
          Waiting for your OK
        </div>
        <div className="px-3 pt-1 pb-2">
          <JsonView value={approval.input ?? {}} maxHeight="7rem" />
        </div>
        <ApprovalBar approval={approval} />
      </div>
    );
  }
  return (
    <div className="absolute right-0 bottom-full left-0 z-10 mb-2 flex items-center gap-2 rounded-xl border border-warn/40 bg-elev px-3 py-2 text-[13px] shadow-soft">
      <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-warn" />
      <span className="min-w-0 flex-1 truncate">
        Waiting for your OK to run <span className="font-mono text-[12.5px]">{approval.tool}</span> on {approval.serverName}
      </span>
      <Button size="xs" variant="outline" onClick={() => document.getElementById(`tool-${approval.toolCallId}`)?.scrollIntoView({ behavior: "smooth", block: "center" })}>
        Show
      </Button>
    </div>
  );
}

export function Composer({
  onSend,
  onStop,
  busy,
  disabledReason,
  placeholder,
  compact,
}: {
  onSend?: (text: string) => void;
  onStop?: () => void;
  busy?: boolean;
  disabledReason?: string;
  placeholder?: string;
  compact?: boolean;
}) {
  const send = useStore((s) => s.send);
  const storeStop = useStore((s) => s.stop);
  const storeStreaming = useStore((s) => s.streaming);
  const toast = useStore((s) => s.toast);
  const workspace = useStore((s) => s.workspace());
  const mcp = useStore((s) => s.mcp);
  const streaming = busy ?? storeStreaming;
  const stop = onStop ?? storeStop;
  const presenter = useStore((s) => s.presenter);
  const hasModel = useStore((s) => s.config.llms.length > 0 || Boolean(s.workspace()?.agentId && s.config.agents.some((a) => a.id === s.workspace()?.agentId)));
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [menu, setMenu] = useState<"resources" | undefined>();
  const [prompt, setPrompt] = useState<PromptInfo>();
  const [promptArgs, setPromptArgs] = useState<Record<string, string>>({});
  const [dragging, setDragging] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const rich = !onSend; // attachments, resources and prompts only in the main chat
  // Hermes runs take messages while they work: Steer sends one into the running run.
  const steerable = useStore((s) => rich && s.config.agents.find((a) => a.id === s.workspace()?.agentId)?.protocol === "hermes");
  const liveRunId = useStore((s) => [...s.session.messages].reverse().find((m) => m.role === "assistant")?.meta?.runId);
  const steer = async () => {
    if (!text.trim() || !liveRunId) return;
    try {
      await api("/api/agents/steer", { body: { runId: liveRunId, text } });
      toast("Sent to the running agent", "success");
      setText("");
    } catch (e: any) {
      toast(e?.message ?? "Couldn't steer the run", "error");
    }
  };
  // The main chat's model: what it's for (chat or speech-to-text) and how its thinking can be set.
  const llm = useStore((s) => (rich && !s.workspace()?.agentId ? (s.config.llms.find((l) => l.id === s.workspace().llmId) ?? s.config.llms[0]) : undefined));
  const capabilities = useStore((s) => (llm ? s.models[llm.id] : undefined));
  const learnedThinker = useStore((s) => Boolean(llm && s.thinkers.includes(llm.id)));
  const transcribing = capabilities?.kind === "transcription";
  const thinking = llm && !transcribing ? (capabilities?.reasoning ?? (learnedThinker ? "toggle" : undefined)) : undefined;
  const [searchMenu, setSearchMenu] = useState(false);
  // The last search was blocked by DuckDuckGo: offer another provider.
  const searchBlocked = useStore((s) => {
    const last = [...s.session.messages].reverse().find((m) => m.role === "assistant");
    return Boolean(last?.parts.some((p) => p.type === "tool" && p.tool === "web_search" && p.isError && /DuckDuckGo didn't return results/.test(String(p.output))));
  });
  const who = useMokaBranding() ? "Message Moka…" : "Send a message…";

  const servers = workspace.mcpServerIds.map((id) => mcp[id]).filter((s): s is NonNullable<typeof s> => s?.status === "connected");
  const resources = servers.flatMap((s) => s.resources.map((r) => ({ ...r, serverId: s.id, serverName: s.name })));
  const prompts: PromptInfo[] = servers.flatMap((s) => s.prompts.map((p) => ({ ...p, serverId: s.id, serverName: s.name })));
  const slash = rich && !transcribing && /^\/[\w.-]*$/.test(text) ? text.slice(1).toLowerCase() : undefined;
  // Typing "@" (at the start or after a space) opens the resource picker, filtered by what follows.
  const mention = rich && !transcribing ? /(^|\s)@([^\s@]*)$/.exec(text) : null;
  const resourceQuery = mention?.[2]?.toLowerCase() ?? "";
  const resourceMenuOpen = menu === "resources" || mention !== null;
  const shownResources = resourceQuery
    ? resources.filter((r) => `${r.title ?? ""} ${r.name ?? ""} ${r.uri}`.toLowerCase().includes(resourceQuery))
    : resources;
  const promptMatches = slash !== undefined ? prompts.filter((p) => p.name.toLowerCase().includes(slash)) : [];

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "0px";
    // A scrollbar only once the text is taller than the box can grow; otherwise fractional
    // line heights show one permanently when the OS is set to always show scrollbars.
    el.style.height = `${Math.min(Math.ceil(el.scrollHeight) + 1, 240)}px`;
    el.style.overflowY = el.scrollHeight > 240 ? "auto" : "hidden";
  }, [text]);

  useEffect(() => {
    setMenu(undefined);
    setPrompt(undefined);
  }, [workspace.id]);

  useEffect(() => {
    const focus = (e: KeyboardEvent) => {
      if (e.key === "/" && document.activeElement === document.body) {
        e.preventDefault();
        ref.current?.focus();
      }
    };
    window.addEventListener("keydown", focus);
    return () => window.removeEventListener("keydown", focus);
  }, []);

  const addFiles = async (files: FileList | File[]) => {
    for (const file of Array.from(files)) {
      if (transcribing && !isAudioFile(file)) {
        toast(`${file.name} isn't audio. ${llm?.name ?? "This model"} turns speech into text: attach WAV, MP3, M4A, OGG, FLAC or WebM, or record.`, "error");
        continue;
      }
      try {
        const attachment = await toAttachment(file);
        setAttachments((a) => [...a, attachment]);
      } catch (e: any) {
        toast(e?.message ?? `Could not read ${file.name}`, "error");
      }
    }
  };

  const attachResource = async (r: (typeof resources)[number]) => {
    setMenu(undefined);
    if (mention) setText(text.slice(0, mention.index + mention[1]!.length));
    try {
      const { result } = await api<{ result: any }>(`/api/mcp/${encodeURIComponent(r.serverId)}/resource`, { body: { uri: r.uri } });
      const content = (result?.contents ?? []).map((c: any) => c.text ?? (c.blob ? `[binary ${c.mimeType ?? ""}]` : "")).join("\n");
      setAttachments((a) => [...a, { id: uid("r"), name: r.title ?? r.name ?? r.uri, mediaType: r.mimeType ?? "text/plain", size: content.length, kind: "resource", text: content, uri: r.uri, serverId: r.serverId }]);
    } catch (e: any) {
      toast(e?.message ?? "Could not read resource", "error");
    }
  };

  const usePrompt = async (p: PromptInfo, args: Record<string, string>) => {
    try {
      const { result } = await api<{ result: any }>(`/api/mcp/${encodeURIComponent(p.serverId)}/prompt`, { body: { name: p.name, args } });
      const body = (result?.messages ?? [])
        .map((m: any) => {
          const blocks = Array.isArray(m.content) ? m.content : [m.content];
          const t = blocks.map((b: any) => b?.text ?? (b?.resource?.text ? `<resource uri="${b.resource.uri}">\n${b.resource.text}\n</resource>` : "")).join("\n");
          return result.messages.length > 1 && m.role === "assistant" ? `Assistant: ${t}` : t;
        })
        .join("\n\n");
      setText(body);
      setPrompt(undefined);
      setPromptArgs({});
      ref.current?.focus();
    } catch (e: any) {
      toast(e?.message ?? "Could not load prompt", "error");
    }
  };

  const pickPrompt = (p: PromptInfo) => {
    if (p.arguments?.length) {
      setPrompt(p);
      setText("");
    } else void usePrompt(p, {});
  };

  const submit = () => {
    if (streaming && steerable && text.trim()) return void steer();
    if ((!text.trim() && attachments.length === 0) || streaming || !hasModel) return;
    if (slash !== undefined && promptMatches.length) {
      pickPrompt(promptMatches[0]!);
      return;
    }
    if (mention && shownResources.length) {
      void attachResource(shownResources[0]!);
      return;
    }
    if (onSend) onSend(text);
    else void send(text, { attachments });
    setText("");
    setAttachments([]);
    setMenu(undefined);
  };

  return (
    <div className={cn("shrink-0 px-5 pb-5", compact ? "pt-2" : "pt-1")}>
      <div className={cn("relative mx-auto w-full", presenter ? "max-w-4xl" : "max-w-3xl")}>
        {slash === undefined && !menu && !prompt && <WaitingForYou />}
        {searchBlocked && !searchMenu && !streaming && (
          <div className="mb-2 flex items-center gap-2 rounded-xl border border-warn/30 bg-warn/5 px-3 py-2 text-[12.5px]">
            <Globe className="h-3.5 w-3.5 shrink-0 text-warn" />
            <span className="flex-1">DuckDuckGo is blocking searches from this machine. Pick a provider that works reliably.</span>
            <Button size="xs" variant="outline" onClick={() => setSearchMenu(true)}>
              Choose provider
            </Button>
          </div>
        )}
        {slash !== undefined && promptMatches.length > 0 && (
          <div className="absolute right-0 bottom-full left-0 z-20 mb-2 max-h-64 overflow-y-auto rounded-xl border border-line bg-elev p-1 shadow-soft">
            <div className="px-2.5 pt-1 pb-1 text-[11px] font-medium text-subtle uppercase">MCP prompts</div>
            {promptMatches.map((p) => (
              <button key={`${p.serverId}/${p.name}`} onClick={() => pickPrompt(p)} className="flex w-full items-start gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-panel-2">
                <Slash className="mt-0.5 h-3.5 w-3.5 text-accent" />
                <span className="min-w-0 flex-1">
                  <span className="block font-mono text-[12.5px]">{p.name}</span>
                  {p.description && <span className="block truncate text-[11.5px] text-muted">{p.description}</span>}
                </span>
                <span className="text-[11px] text-subtle">{p.serverName}</span>
              </button>
            ))}
          </div>
        )}
        {prompt && (
          <form
            className="absolute right-0 bottom-full left-0 z-20 mb-2 space-y-2 rounded-xl border border-line bg-elev p-3 shadow-soft"
            onSubmit={(e) => {
              e.preventDefault();
              void usePrompt(prompt, promptArgs);
            }}
          >
            <div className="flex items-center gap-2 text-[13px]">
              <Slash className="h-3.5 w-3.5 text-accent" />
              <span className="font-mono font-medium">{prompt.name}</span>
              <span className="text-subtle">· {prompt.serverName}</span>
              <span className="flex-1" />
              <button type="button" onClick={() => setPrompt(undefined)} className="text-subtle hover:text-fg" aria-label="Close">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            {prompt.arguments!.map((arg, i) => (
              <input
                key={arg.name}
                autoFocus={i === 0}
                value={promptArgs[arg.name] ?? ""}
                onChange={(e) => setPromptArgs((a) => ({ ...a, [arg.name]: e.target.value }))}
                placeholder={`${arg.name}${arg.required ? " *" : ""}${arg.description ? ` · ${arg.description}` : ""}`}
                className="h-8 w-full rounded-lg border border-line bg-panel px-2.5 text-[13px] focus:border-accent/60 focus:outline-none"
              />
            ))}
            <Button size="xs" variant="primary" type="submit" disabled={prompt.arguments!.some((a) => a.required && !promptArgs[a.name])}>
              Insert prompt
            </Button>
          </form>
        )}
        {resourceMenuOpen && (
          <div className="absolute right-0 bottom-full left-0 z-20 mb-2 max-h-72 overflow-y-auto rounded-xl border border-line bg-elev p-1 shadow-soft">
            <div className="px-2.5 pt-1 pb-1 text-[11px] font-medium text-subtle uppercase">
              Attach an MCP resource{resourceQuery ? ` · “${resourceQuery}”` : ""}
            </div>
            {resources.length === 0 ? (
              <p className="px-2.5 py-2 text-[12.5px] text-muted">
                {servers.length === 0
                  ? "No connected MCP servers in this workspace. Add or connect one in Settings → MCP servers."
                  : "The servers in this workspace don't expose any resources."}
              </p>
            ) : shownResources.length === 0 ? (
              <p className="px-2.5 py-2 text-[12.5px] text-muted">No resources match “{resourceQuery}”.</p>
            ) : null}
            {shownResources.map((r) => (
              <button key={`${r.serverId}/${r.uri}`} onClick={() => attachResource(r)} className="flex w-full items-start gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-panel-2">
                <Database className="mt-0.5 h-3.5 w-3.5 text-info" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12.5px]">{r.title ?? r.name ?? r.uri}</span>
                  <span className="block truncate font-mono text-[11px] text-subtle">{r.uri}</span>
                </span>
                <span className="text-[11px] text-subtle">{r.serverName}</span>
              </button>
            ))}
          </div>
        )}
        <div
          onDragOver={(e) => {
            if (!rich || !e.dataTransfer.types.includes("Files")) return;
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            if (!rich) return;
            e.preventDefault();
            setDragging(false);
            void addFiles(e.dataTransfer.files);
          }}
          className={cn("rounded-2xl border bg-panel shadow-soft transition-colors focus-within:border-accent/50", dragging ? "border-accent border-dashed" : "border-line")}
        >
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-1.5 px-3 pt-3">
              {attachments.map((a) => (
                <AttachmentChip key={a.id} attachment={a} onRemove={() => setAttachments((list) => list.filter((x) => x.id !== a.id))} />
              ))}
            </div>
          )}
          <textarea
            ref={ref}
            rows={1}
            value={text}
            disabled={!hasModel}
            onChange={(e) => setText(e.target.value)}
            onPaste={(e) => {
              if (!rich) return;
              const files = Array.from(e.clipboardData.files);
              if (files.length) {
                e.preventDefault();
                void addFiles(files);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setMenu(undefined);
                setPrompt(undefined);
                if (mention) setText(text.slice(0, mention.index + mention[1]!.length));
              }
              // ↑ in an empty box brings back your last message, like a terminal.
              if (e.key === "ArrowUp" && rich && !text) {
                const last = [...useStore.getState().session.messages].reverse().find((m) => m.role === "user" && !m.meta?.via);
                const previous = last?.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
                if (previous) {
                  e.preventDefault();
                  setText(previous);
                }
              }
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
            placeholder={
              disabledReason ??
              (hasModel
                ? transcribing
                  ? `Attach or record audio for ${llm?.name ?? "the model"} to transcribe. Text you type is a hint (names, spelling)`
                  : (placeholder ?? (rich ? `${who} (@ for resources${prompts.length ? ", / for prompts" : ""})` : who))
                : "Add a model in Settings to start chatting")
            }
            className="block w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-[15px] leading-relaxed placeholder:text-subtle focus:outline-none"
          />
          <div className="flex items-center gap-1 px-3 pb-2.5">
            {rich && (
              <>
                <input ref={fileInput} type="file" multiple hidden accept={transcribing ? AUDIO_ACCEPT : undefined} onChange={(e) => e.target.files && void addFiles(e.target.files).then(() => (e.target.value = ""))} />
                <IconButton label={transcribing ? "Attach audio files" : "Attach files or images"} className="h-7 w-7" disabled={!hasModel} onClick={() => fileInput.current?.click()}>
                  <Paperclip className="h-3.5 w-3.5" />
                </IconButton>
                {transcribing ? (
                  <RecordButton disabled={!hasModel || streaming} onRecorded={(a) => setAttachments((list) => [...list, a])} />
                ) : (
                  <IconButton label="Attach an MCP resource (or type @)" className="h-7 w-7" active={resourceMenuOpen} onClick={() => setMenu(menu ? undefined : "resources")}>
                    <AtSign className="h-3.5 w-3.5" />
                  </IconButton>
                )}
              </>
            )}
            {llm && thinking && <ReasoningPicker llm={llm} control={thinking} />}
            {!workspace.agentId && !transcribing && <SearchControl open={searchMenu} setOpen={setSearchMenu} disabled={!hasModel} />}
            <span className="ml-1 hidden text-[11px] text-subtle sm:inline">
              <Kbd>Enter</Kbd> send · <Kbd>Shift</Kbd>+<Kbd>Enter</Kbd> newline
            </span>
            <span className="flex-1" />
            {streaming ? (
              <span className="flex items-center gap-1.5">
                {steerable && text.trim() && (
                  <Button size="sm" variant="primary" icon={<CornerDownRight className="h-3 w-3" />} onClick={() => void steer()} title="Send this into the run while it works">
                    Steer
                  </Button>
                )}
                <Button size="sm" variant="secondary" icon={<Square className="h-3 w-3 fill-current" />} onClick={stop}>
                  Stop
                </Button>
              </span>
            ) : (
              <button
                aria-label="Send"
                disabled={(!text.trim() && attachments.length === 0) || !hasModel}
                onClick={submit}
                className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent text-accent-fg transition-all hover:brightness-110 disabled:opacity-30"
              >
                <ArrowUp className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
