import { CheckCircle2, Plus, Radar, Trash2, Workflow, XCircle } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api, getToken } from "../api";
import { CopyButton } from "../components/ui";
import { Badge, Button, Empty, Field, Input, KeyValueEditor, Switch, Tabs, cn, formatMs } from "../components/ui";
import { useStore } from "../store";
import type { AgentConfig, AgentProtocol } from "../types";
import { FormFooter, ListItem, MasterDetail, Section } from "./Settings";

interface TestResult {
  ok: boolean;
  latencyMs: number;
  error?: string;
  text?: string;
  events?: string[];
  assistants?: Array<{ assistant_id: string; graph_id: string; name?: string }>;
  card?: {
    name?: string;
    description?: string;
    url?: string;
    version?: string;
    capabilities?: { streaming?: boolean; extensions?: Array<{ uri: string }> };
    skills?: Array<{ id?: string; name?: string; description?: string; examples?: string[] }>;
  };
}

const PRESETS: Array<{ label: string; hint: string; agent: Omit<AgentConfig, "id"> }> = [
  { label: "LangGraph", hint: "`langgraph dev` (port 2024). Graph, interrupts, state and checkpoints, no adapter", agent: { name: "LangGraph agent", protocol: "langgraph", url: "http://127.0.0.1:2024" } },
  { label: "Hermes Agent", hint: "`hermes gateway` with API_SERVER_ENABLED=true and an API_SERVER_KEY (16+ characters)", agent: { name: "Hermes", protocol: "hermes", url: "http://127.0.0.1:8642", apiKey: "env:HERMES_API_KEY" } },
  { label: "CrewAI", hint: "A flow or crew served with ag-ui-crewai", agent: { name: "CrewAI flow", protocol: "ag-ui", url: "http://127.0.0.1:8000/flow" } },
  { label: "Google ADK", hint: "An ADK agent served with to_a2a (A2A); ag-ui-adk works too, as AG-UI", agent: { name: "ADK agent", protocol: "a2a", url: "http://127.0.0.1:8001/.well-known/agent-card.json" } },
  { label: "Mastra", hint: "`mastra dev` (port 4111): put your agent id in the URL, or paste http://localhost:4111 in Connect by URL", agent: { name: "Mastra agent", protocol: "a2a", url: "http://127.0.0.1:4111/api/.well-known/<agentId>/agent-card.json" } },
  { label: "Any AG-UI agent", hint: "Pydantic AI, Agno, CopilotKit runtime, ag-ui-adk, @ag-ui/mastra…", agent: { name: "AG-UI agent", protocol: "ag-ui", url: "http://127.0.0.1:8000/agent", shareTools: true } },
  { label: "Any A2A agent", hint: "Paste its agent card URL", agent: { name: "A2A agent", protocol: "a2a", url: "https://example.com/.well-known/agent-card.json" } },
  { label: "OpenAI-compatible agent", hint: "An agent server with /chat/completions", agent: { name: "Agent", protocol: "openai-agent", url: "http://127.0.0.1:8000/v1" } },
  { label: "Moka demo agent · A2A", hint: "Run `npx @mokalabs/sandbox demo-agent` first", agent: { name: "Demo agent (A2A)", protocol: "a2a", url: "http://localhost:4100/.well-known/agent-card.json" } },
  { label: "Moka demo agent · AG-UI", hint: "Same demo agent, AG-UI endpoint", agent: { name: "Demo agent (AG-UI)", protocol: "ag-ui", url: "http://localhost:4100/agui", shareTools: true } },
];

export const PROTOCOL_LABEL: Record<AgentProtocol, string> = { a2a: "A2A", "ag-ui": "AG-UI", langgraph: "LangGraph", hermes: "Hermes", "openai-agent": "OpenAI-compatible" };

const PROTOCOL_INFO: Record<AgentProtocol, { description: string; url: string; hint: string }> = {
  a2a: { description: "Agent2Agent (JSON-RPC over HTTP, streaming with SSE)", url: "Agent card or endpoint URL", hint: "e.g. https://agent.example.com/.well-known/agent-card.json (Moka reads the card to find the endpoint)" },
  "ag-ui": { description: "AG-UI (event stream over SSE): CrewAI, Mastra, Pydantic AI, ADK, LangGraph via ag-ui-langgraph…", url: "Run endpoint URL", hint: "The URL you POST RunAgentInput to, e.g. http://localhost:8000/agent" },
  langgraph: { description: "LangGraph Agent Server: threads, the graph, interrupts, state and checkpoints", url: "Server URL", hint: "Where `langgraph dev` (or LangGraph Platform) serves, e.g. http://127.0.0.1:2024" },
  hermes: { description: "Hermes Agent's API server: runs with tools, subagents and approvals, steerable", url: "API server URL", hint: "e.g. http://127.0.0.1:8642. In ~/.hermes/.env: API_SERVER_ENABLED=true and an API_SERVER_KEY of 16+ characters, then `hermes gateway`" },
  "openai-agent": { description: "An agent behind an OpenAI-style /chat/completions endpoint", url: "Base URL", hint: "The URL before /chat/completions, e.g. http://127.0.0.1:8000/v1" },
};

export function AgentSettings() {
  const config = useStore((s) => s.config);
  const saveConfig = useStore((s) => s.saveConfig);
  const [selected, setSelected] = useState<string | "new">(config.agents[0]?.id ?? "new");
  useEffect(() => {
    if (selected !== "new" && !config.agents.some((a) => a.id === selected)) setSelected(config.agents[0]?.id ?? "new");
  }, [config.agents, selected]);

  const add = async (preset: Omit<AgentConfig, "id">) => {
    const taken = new Set(config.agents.map((a) => a.id));
    const baseId = preset.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "agent";
    let id = baseId;
    for (let i = 2; taken.has(id); i++) id = `${baseId}-${i}`;
    if (await saveConfig({ ...config, agents: [...config.agents, { ...preset, id }] }, "Agent added")) setSelected(id);
  };

  const current = config.agents.find((a) => a.id === selected);
  return (
    <MasterDetail
      list={
        <>
          <div className="p-3">
            <Button className="w-full" variant="primary" size="sm" icon={<Plus className="h-4 w-4" />} onClick={() => setSelected("new")}>
              Connect an agent
            </Button>
          </div>
          <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-3">
            {config.agents.map((a) => (
              <ListItem
                key={a.id}
                active={selected === a.id}
                onClick={() => setSelected(a.id)}
                left={
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-line bg-panel-2 text-violet">
                    <Workflow className="h-3.5 w-3.5" />
                  </span>
                }
                title={a.name}
                subtitle={`${PROTOCOL_LABEL[a.protocol]} · ${a.url.replace(/^https?:\/\//, "")}`}
              />
            ))}
          </div>
        </>
      }
      detail={
        current ? (
          <AgentForm key={current.id} initial={current} />
        ) : (
          <div className="p-6">
            <h3 className="text-[15px] font-semibold">Connect a remote agent</h3>
            <p className="mt-1 mb-5 max-w-2xl text-[13px] text-muted">
              Chat with an agent you already built instead of a raw model. Moka gives it the chat UI, generative UI (A2UI) and the inspector. <b>A2A</b> agents keep their own conversation state. <b>AG-UI</b> agents (LangGraph,
              CopilotKit, Mastra…) can also call this workspace's MCP tools as frontend tools.
            </p>
            <ConnectByUrl onAdd={(agent) => void add(agent)} />
            <div className="mt-5 mb-2 text-[11px] font-medium tracking-wide text-subtle uppercase">Or start from a preset</div>
            <div className="grid gap-2 sm:grid-cols-2">
              {PRESETS.map((p) => (
                <button key={p.label} onClick={() => add(p.agent)} className="rounded-xl border border-line bg-panel px-4 py-3 text-left transition-colors hover:border-accent/40">
                  <div className="text-[13.5px] font-medium">{p.label}</div>
                  <div className="mt-0.5 text-[12px] text-muted">{p.hint}</div>
                </button>
              ))}
            </div>
            {config.agents.length === 0 && (
              <div className="mt-6">
                <Empty icon={<Workflow className="h-5 w-5" />} title="No agents yet">
                  Paste an agent's URL, or pick a preset and edit its URL.
                </Empty>
              </div>
            )}
            <TracesHelp />
          </div>
        )
      }
    />
  );
}

function AgentForm({ initial }: { initial: AgentConfig }) {
  const config = useStore((s) => s.config);
  const saveConfig = useStore((s) => s.saveConfig);
  const setWorkspaceModel = useStore((s) => s.setWorkspaceModel);
  const workspace = useStore((s) => s.workspace());
  const [draft, setDraft] = useState<AgentConfig>(initial);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<TestResult>();
  const built = useMemo(() => {
    const out: any = { ...draft };
    if (!out.headers || Object.keys(out.headers).length === 0) delete out.headers;
    if (out.protocol !== "ag-ui" || !out.shareTools) delete out.shareTools;
    for (const key of ["apiKey", "assistantId", "inputKey", "model"] as const) if (!out[key]?.trim?.()) delete out[key];
    if (out.protocol !== "langgraph") for (const key of ["assistantId", "inputKey", "config", "interruptBefore", "interruptAfter"]) delete out[key];
    if (out.protocol !== "hermes" && out.protocol !== "openai-agent") delete out.model;
    return out as AgentConfig;
  }, [draft]);
  const dirty = JSON.stringify(built) !== JSON.stringify(initial);
  const valid = draft.name.trim() && /^https?:\/\//.test(draft.url);
  const patch = (p: Partial<AgentConfig>) => setDraft((d) => ({ ...d, ...p }));
  const active = workspace.agentId === initial.id;

  const test = async () => {
    setTesting(true);
    setResult(undefined);
    try {
      setResult(await api<TestResult>("/api/agents/test", { body: { agent: built } }));
    } catch (e: any) {
      setResult({ ok: false, latencyMs: 0, error: e?.message });
    } finally {
      setTesting(false);
    }
  };

  const remove = async () => {
    if (!confirm(`Remove "${initial.name}"?`)) return;
    await saveConfig(
      {
        ...config,
        agents: config.agents.filter((a) => a.id !== initial.id),
        workspaces: config.workspaces.map((w) => {
          if (w.agentId !== initial.id) return w;
          const { agentId: _gone, ...rest } = w;
          return rest;
        }),
      },
      "Agent removed",
    );
  };

  const a2ui = result?.card?.capabilities?.extensions?.some((e) => e.uri.includes("a2ui"));
  return (
    <div className="flex min-h-full flex-col">
      <div className="flex-1">
        <Section
          title={initial.name}
          description={PROTOCOL_INFO[draft.protocol].description}
          right={
            active ? (
              <Badge tone="accent">Used by {workspace.name}</Badge>
            ) : (
              <Button size="xs" variant="outline" onClick={() => setWorkspaceModel(`agent:${initial.id}`)}>
                Use in {workspace.name}
              </Button>
            )
          }
        >
          <div className="grid gap-4 sm:grid-cols-2 [&>*]:min-w-0">
            <Field label="Name">
              <Input value={draft.name} onChange={(e) => patch({ name: e.target.value })} />
            </Field>
            {/* Five protocols: its own row, scrolling sideways rather than cut off on narrow screens. */}
            <Field label="Protocol" className="sm:col-span-2">
              <div className="max-w-full overflow-x-auto">
                <Tabs<AgentProtocol>
                  value={draft.protocol}
                  onChange={(protocol) => patch({ protocol })}
                  items={(["langgraph", "ag-ui", "a2a", "hermes", "openai-agent"] as const).map((value) => ({ value, label: value === "openai-agent" ? "OpenAI" : PROTOCOL_LABEL[value] }))}
                />
              </div>
            </Field>
            <Field label={PROTOCOL_INFO[draft.protocol].url} className="sm:col-span-2" hint={PROTOCOL_INFO[draft.protocol].hint}>
              <Input mono value={draft.url} onChange={(e) => patch({ url: e.target.value })} />
            </Field>
            {draft.protocol === "langgraph" && (
              <>
                <Field label="Graph" hint={result?.assistants?.length ? undefined : "Test to list the server's graphs. Empty: the first one."}>
                  {result?.assistants?.length ? (
                    <select className="h-9 w-full rounded-lg border border-line bg-panel px-3 text-sm" value={draft.assistantId ?? ""} onChange={(e) => patch({ assistantId: e.target.value || undefined })}>
                      <option value="">First graph ({result.assistants[0]!.graph_id})</option>
                      {result.assistants.map((a) => (
                        <option key={a.assistant_id} value={a.assistant_id}>
                          {a.name && a.name !== a.graph_id ? `${a.name} · ${a.graph_id}` : a.graph_id}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <Input mono value={draft.assistantId ?? ""} placeholder="agent" onChange={(e) => patch({ assistantId: e.target.value })} />
                  )}
                </Field>
                <Field label="Conversation key" hint="The state key that holds the messages.">
                  <Input mono value={draft.inputKey ?? ""} placeholder="messages" onChange={(e) => patch({ inputKey: e.target.value })} />
                </Field>
              </>
            )}
            {(draft.protocol === "hermes" || draft.protocol === "openai-agent") && (
              <Field label="Model (optional)" hint={draft.protocol === "hermes" ? "A model or route the gateway knows; empty: its default." : "The model name to send."}>
                <Input mono value={draft.model ?? ""} placeholder={draft.protocol === "hermes" ? "default" : "default"} onChange={(e) => patch({ model: e.target.value })} />
              </Field>
            )}
            {(draft.protocol === "langgraph" || draft.protocol === "hermes" || draft.protocol === "openai-agent") && (
              <Field label="API key (optional)" hint="Sent as Authorization: Bearer. Use env:NAME to read it from the environment.">
                <Input mono type="password" autoComplete="off" value={draft.apiKey ?? ""} placeholder={draft.protocol === "hermes" ? "env:HERMES_API_KEY" : draft.protocol === "langgraph" ? "env:LANGSMITH_API_KEY" : "env:AGENT_API_KEY"} onChange={(e) => patch({ apiKey: e.target.value })} />
              </Field>
            )}
            <Field label="Headers" className="sm:col-span-2" hint="e.g. Authorization: Bearer ${AGENT_TOKEN}. Values support env:NAME and ${NAME}.">
              <KeyValueEditor value={draft.headers} onChange={(headers) => patch({ headers })} keyPlaceholder="Header" />
            </Field>
            {draft.protocol === "ag-ui" && (
              <Field label="Share tools with the agent" className="sm:col-span-2" hint="Offer this workspace's MCP tools and the render tool as AG-UI frontend tools. Moka runs the calls (with approvals) and continues the run.">
                <Switch checked={Boolean(draft.shareTools)} onChange={(v) => patch({ shareTools: v })} />
              </Field>
            )}
          </div>
        </Section>
        {result && (
          <Section title="Test result">
            <div className={cn("rounded-xl border px-4 py-3 text-[13px]", result.ok ? "border-ok/30 bg-ok/5" : "border-err/30 bg-err/5")}>
              <div className="flex items-center gap-2 font-medium">
                {result.ok ? <CheckCircle2 className="h-4 w-4 text-ok" /> : <XCircle className="h-4 w-4 text-err" />}
                {result.ok ? "Reachable" : "Failed"} · {formatMs(result.latencyMs)}
              </div>
              {result.error && <p className="mt-1 text-muted">{result.error}</p>}
              {result.card && (
                <div className="mt-3 space-y-2">
                  <div>
                    <span className="font-medium">{result.card.name ?? "Agent"}</span>
                    {result.card.version && <span className="ml-1.5 text-subtle">v{result.card.version}</span>}
                    {result.card.description && <p className="text-muted">{result.card.description}</p>}
                  </div>
                  <div className="flex flex-wrap gap-1">
                    <Badge tone={result.card.capabilities?.streaming === false ? "neutral" : "ok"}>{result.card.capabilities?.streaming === false ? "no streaming" : "streaming"}</Badge>
                    {a2ui && <Badge tone="violet">A2UI extension</Badge>}
                    {result.card.url && <Badge className="font-mono">{result.card.url}</Badge>}
                  </div>
                  {(result.card.skills ?? []).length > 0 && (
                    <ul className="space-y-1">
                      {result.card.skills!.map((s, i) => (
                        <li key={s.id ?? i}>
                          <span className="font-medium">{s.name ?? s.id}</span>
                          {s.description && <span className="text-muted"> · {s.description}</span>}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
              {result.events && (
                <div className="mt-2 flex flex-wrap gap-1">
                  {result.events.map((e) => (
                    <Badge key={e} className="font-mono">
                      {e}
                    </Badge>
                  ))}
                </div>
              )}
              {result.text && <p className="mt-2 text-muted">“{result.text}”</p>}
            </div>
          </Section>
        )}
      </div>
      <FormFooter>
        <Button variant="danger" size="sm" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={remove}>
          Remove
        </Button>
        <span className="flex-1" />
        <Button variant="outline" size="sm" loading={testing} disabled={!valid} onClick={test}>
          Test
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={!dirty || !valid}
          onClick={() => saveConfig({ ...config, agents: config.agents.map((a) => (a.id === initial.id ? built : a)) }, "Agent saved")}
        >
          Save changes
        </Button>
      </FormFooter>
    </div>
  );
}

interface Detected {
  protocol: AgentProtocol;
  name: string;
  url: string;
  evidence: string;
  assistants?: Array<{ assistant_id: string; graph_id: string }>;
}

/** Paste a URL: Moka asks the server what it is and adds it with the right protocol. */
function ConnectByUrl({ onAdd }: { onAdd: (agent: Omit<AgentConfig, "id">) => void }) {
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const detect = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const found = await api<Detected>("/api/agents/detect", { body: { url } });
      onAdd({
        name: found.name,
        protocol: found.protocol,
        url: found.url,
        ...(found.protocol === "ag-ui" ? { shareTools: true } : {}),
        ...(found.protocol === "langgraph" && found.assistants?.[0] ? { assistantId: found.assistants[0].assistant_id } : {}),
      });
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="rounded-xl border border-accent/30 bg-accent-soft/30 p-3">
      <div className="mb-1.5 text-[13px] font-medium">Connect by URL</div>
      <div className="flex gap-2">
        <Input mono value={url} placeholder="http://127.0.0.1:2024" onChange={(e) => setUrl(e.target.value)} onKeyDown={(e) => e.key === "Enter" && url.trim() && void detect()} aria-label="Agent URL" />
        <Button variant="primary" size="sm" loading={busy} disabled={!url.trim()} icon={<Radar className="h-3.5 w-3.5" />} onClick={() => void detect()}>
          Connect
        </Button>
      </div>
      <p className={cn("mt-1.5 text-[12px]", error ? "text-err" : "text-muted")}>{error ?? "Moka works out whether it's LangGraph, Hermes, A2A, AG-UI or an OpenAI-style agent."}</p>
    </div>
  );
}

/** How to send an agent's OpenTelemetry traces to Moka. */
function TracesHelp() {
  const endpoint = `${window.location.origin}/api/otlp`;
  const token = getToken();
  const lines = [`OTEL_EXPORTER_OTLP_ENDPOINT=${endpoint}`, ...(token ? [`OTEL_EXPORTER_OTLP_HEADERS=x-moka-token=${token}`] : [])];
  return (
    <div className="mt-6 rounded-xl border border-line p-4">
      <div className="text-[13.5px] font-semibold">See any agent's traces</div>
      <p className="mt-0.5 text-[12.5px] text-muted">
        Agents that export OpenTelemetry (LangGraph, CrewAI, OpenAI Agents SDK, Pydantic AI, ADK… with OpenInference or OpenLLMetry) can send their runs here: model calls with messages and tokens, tool calls and steps, in the inspector. Runs Moka starts get their traces too.
      </p>
      <div className="mt-2 space-y-1">
        {lines.map((line) => (
          <div key={line} className="flex items-center gap-2 rounded-lg bg-panel-2 px-2.5 py-1.5 font-mono text-[12px]">
            <span className="min-w-0 flex-1 truncate">{line}</span>
            <CopyButton text={line} className="h-6 w-6" />
          </div>
        ))}
      </div>
      <p className="mt-2 text-[12px] text-subtle">e.g. <code className="font-mono">pip install openinference-instrumentation-crewai</code> (or -langchain, -openai-agents…) and the OTLP exporter.</p>
    </div>
  );
}
