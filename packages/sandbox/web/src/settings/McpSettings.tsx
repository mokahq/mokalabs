import { ClipboardPaste, Globe, KeyRound, LayoutGrid, LogOut, Play, Plug, Plus, RefreshCw, ShieldCheck, Terminal, Trash2, Unplug, Wrench, Sparkles } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { formatTokens, useBudget } from "../components/Budget";
import { SecuritySection } from "../components/Security";
import { Badge, Button, Empty, Field, Input, JsonView, KeyValueEditor, Modal, Select, StatusDot, Switch, Tabs, Textarea, cn, formatMs } from "../components/ui";
import { useStore } from "../store";
import type { HttpExchange, McpServerConfig, McpServerState } from "../types";
import { FormFooter, ListItem, MasterDetail, Section } from "./Settings";
import { TestingSection } from "./TestingSection";

interface GalleryItem {
  name: string;
  description: string;
  server: Omit<McpServerConfig, "id">;
  needs?: string;
}

const GALLERY: GalleryItem[] = [
  {
    name: "Moka demo tools",
    description: "Built into Moka: time, maths, dice, web pages, documents, plus elicitation (order_coffee), sampling (brainstorm), progress and a live resource.",
    server: { name: "Moka demo tools", transport: "stdio", command: "moka:demo", args: [] },
  },
  {
    name: "Everything (reference)",
    description: "Official test server exercising every MCP feature: tools, resources, prompts, sampling.",
    server: { name: "Everything", transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-everything"] },
  },
  {
    name: "Filesystem",
    description: "Read, write and search files inside an allowed folder.",
    server: { name: "Filesystem", transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "."] },
    needs: "Edit the last argument to the folder you want to expose.",
  },
  {
    name: "Memory",
    description: "Knowledge-graph memory the model can read and write.",
    server: { name: "Memory", transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] },
  },
  {
    name: "Sequential thinking",
    description: "Structured step-by-step reasoning tool.",
    server: { name: "Sequential thinking", transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-sequential-thinking"] },
  },
  {
    name: "Playwright browser",
    description: "Drive a real browser: navigate, click, fill forms, screenshot.",
    server: { name: "Playwright", transport: "stdio", command: "npx", args: ["-y", "@playwright/mcp@latest"] },
  },
  {
    name: "Fetch",
    description: "Fetch web pages as markdown (Python, runs via uvx).",
    server: { name: "Fetch", transport: "stdio", command: "uvx", args: ["mcp-server-fetch"] },
    needs: "Requires uv (https://docs.astral.sh/uv/).",
  },
  {
    name: "Git",
    description: "Inspect and operate on a local git repository (Python, via uvx).",
    server: { name: "Git", transport: "stdio", command: "uvx", args: ["mcp-server-git", "--repository", "."] },
    needs: "Requires uv.",
  },
  {
    name: "DeepWiki",
    description: "Ask questions about any public GitHub repository. Remote, no auth.",
    server: { name: "DeepWiki", transport: "http", url: "https://mcp.deepwiki.com/mcp" },
  },
  {
    name: "Context7",
    description: "Up-to-date library documentation for coding. Remote.",
    server: { name: "Context7", transport: "http", url: "https://mcp.context7.com/mcp" },
  },
  {
    name: "GitHub",
    description: "GitHub's official remote MCP server: repos, issues, PRs.",
    server: {
      name: "GitHub",
      transport: "http",
      url: "https://api.githubcopilot.com/mcp/",
      headers: { Authorization: "Bearer ${GITHUB_TOKEN}" },
    },
    needs: "Set GITHUB_TOKEN in your environment.",
  },
];

export function McpSettings() {
  const config = useStore((s) => s.config);
  const mcp = useStore((s) => s.mcp);
  const target = useStore((s) => s.settingsServerId);
  const [selected, setSelected] = useState<string | "new" | undefined>(target ?? config.mcpServers[0]?.id ?? "new");
  // Opened on a specific server (e.g. from a security warning in the sidebar).
  useEffect(() => {
    if (!target) return;
    setSelected(target);
    useStore.setState({ settingsServerId: undefined });
  }, [target]);

  useEffect(() => {
    if (selected && selected !== "new" && !config.mcpServers.some((s) => s.id === selected)) setSelected(config.mcpServers[0]?.id ?? "new");
  }, [config.mcpServers, selected]);

  const current = config.mcpServers.find((s) => s.id === selected);
  return (
    <MasterDetail
      list={
        <>
          <div className="p-3">
            <Button className="w-full" variant="primary" size="sm" icon={<Plus className="h-4 w-4" />} onClick={() => setSelected("new")}>
              Add server
            </Button>
          </div>
          <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-3">
            {config.mcpServers.map((s) => {
              const state = mcp[s.id];
              return (
                <ListItem
                  key={s.id}
                  active={selected === s.id}
                  onClick={() => setSelected(s.id)}
                  left={<StatusDot status={state?.status ?? "idle"} />}
                  title={s.name}
                  subtitle={s.transport === "stdio" ? [s.command, ...(s.args ?? [])].join(" ") : s.url}
                  right={state?.status === "connected" ? <span className="font-mono text-[11px] text-subtle">{state.tools.length}</span> : undefined}
                />
              );
            })}
          </div>
        </>
      }
      detail={
        selected === "new" ? (
          <NewServer onCreated={setSelected} />
        ) : current ? (
          <ServerForm key={current.id} initial={current} />
        ) : (
          <Empty icon={<Plug className="h-5 w-5" />} title="No server selected" />
        )
      }
    />
  );
}

function useAddServers() {
  const config = useStore((s) => s.config);
  const saveConfig = useStore((s) => s.saveConfig);
  const connectServer = useStore((s) => s.connectServer);
  return async (servers: Array<Omit<McpServerConfig, "id"> & { id?: string }>, addToWorkspace: boolean) => {
    const taken = new Set(config.mcpServers.map((s) => s.id));
    const created: McpServerConfig[] = servers.map((s) => {
      const base = (s.id ?? s.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "server";
      let id = base;
      for (let i = 2; taken.has(id); i++) id = `${base}-${i}`;
      taken.add(id);
      return { ...s, id } as McpServerConfig;
    });
    const activeId = config.activeWorkspaceId;
    const workspaces = addToWorkspace
      ? config.workspaces.map((w) => (w.id === activeId ? { ...w, mcpServerIds: [...w.mcpServerIds, ...created.map((c) => c.id)] } : w))
      : config.workspaces;
    const ok = await saveConfig(
      { ...config, mcpServers: [...config.mcpServers, ...created], workspaces },
      created.length === 1 ? `Added ${created[0]!.name}` : `Added ${created.length} servers`,
    );
    if (ok) for (const c of created) void connectServer(c.id);
    return ok ? created : [];
  };
}

function NewServer({ onCreated }: { onCreated: (id: string) => void }) {
  const [mode, setMode] = useState<"gallery" | "manual" | "import">("gallery");
  const [importOpen, setImportOpen] = useState(false);
  const add = useAddServers();
  const [transport, setTransport] = useState<McpServerConfig["transport"]>("stdio");
  // The demo server is offered again once it's been removed.
  const hasDemo = useStore((s) => s.config.mcpServers.some((m) => m.command === "moka:demo"));

  return (
    <div className="p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-[15px] font-semibold">Add an MCP server</h3>
          <p className="mt-1 text-[13px] text-muted">Local (stdio), Streamable HTTP, or SSE. New servers join the active workspace.</p>
        </div>
        <Tabs
          value={mode}
          onChange={(m) => (m === "import" ? setImportOpen(true) : setMode(m))}
          items={[
            { value: "gallery", label: "Gallery", icon: <LayoutGrid className="h-3.5 w-3.5" /> },
            { value: "manual", label: "Manual", icon: <Terminal className="h-3.5 w-3.5" /> },
            { value: "import", label: "Paste JSON", icon: <ClipboardPaste className="h-3.5 w-3.5" /> },
          ]}
        />
      </div>

      {mode === "gallery" ? (
        <div className="mt-5 grid gap-2.5 sm:grid-cols-2">
          {GALLERY.filter((g) => !(hasDemo && g.server.command === "moka:demo")).map((g) => (
            <button
              key={g.name}
              onClick={async () => {
                const [created] = await add([g.server], true);
                if (created) onCreated(created.id);
              }}
              className="group rounded-xl border border-line bg-panel p-3.5 text-left transition-all hover:-translate-y-px hover:border-accent/40 hover:shadow-soft"
            >
              <div className="flex items-center gap-2">
                {g.server.transport === "stdio" ? <Terminal className="h-3.5 w-3.5 text-muted" /> : <Globe className="h-3.5 w-3.5 text-muted" />}
                <span className="text-[13px] font-medium">{g.name}</span>
                <Badge className="ml-auto">{g.server.transport}</Badge>
              </div>
              <p className="mt-1.5 text-[12px] leading-relaxed text-muted">{g.description}</p>
              {g.needs && <p className="mt-1.5 text-[11px] text-warn">{g.needs}</p>}
            </button>
          ))}
        </div>
      ) : (
        <div className="mt-5">
          <Tabs
            value={transport}
            onChange={setTransport}
            items={[
              { value: "stdio", label: "stdio (local command)" },
              { value: "http", label: "Streamable HTTP" },
              { value: "sse", label: "SSE (legacy)" },
            ]}
          />
          <div className="mt-4">
            <ServerForm
              key={transport}
              initial={{ id: "", name: "", transport, args: [] }}
              isNew
              onCreated={onCreated}
            />
          </div>
        </div>
      )}
      <ImportDialog
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onImported={(ids) => {
          setImportOpen(false);
          if (ids[0]) onCreated(ids[0]);
        }}
      />
    </div>
  );
}

function ImportDialog({ open, onClose, onImported }: { open: boolean; onClose: () => void; onImported: (ids: string[]) => void }) {
  const [json, setJson] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const add = useAddServers();
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Import MCP servers"
      description="Paste the mcpServers JSON from Claude Desktop, Claude Code, Cursor, Windsurf — or VS Code's servers block."
      className="max-w-2xl"
    >
      <div className="p-5">
        <Textarea
          mono
          rows={14}
          value={json}
          onChange={(e) => {
            setJson(e.target.value);
            setError(undefined);
          }}
          placeholder={`{\n  "mcpServers": {\n    "filesystem": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/Users/me/projects"]\n    },\n    "remote": { "type": "http", "url": "https://example.com/mcp" }\n  }\n}`}
        />
        {error && <p className="mt-2 text-[12.5px] text-err">{error}</p>}
      </div>
      <div className="flex justify-end gap-2 border-t border-line px-5 py-3">
        <Button variant="ghost" size="sm" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="primary"
          size="sm"
          loading={busy}
          disabled={!json.trim()}
          onClick={async () => {
            setBusy(true);
            try {
              const { servers } = await api<{ servers: McpServerConfig[] }>("/api/mcp/import", { body: { json } });
              const created = await add(servers, true);
              setJson("");
              onImported(created.map((c) => c.id));
            } catch (e: any) {
              setError(e?.message);
            } finally {
              setBusy(false);
            }
          }}
        >
          Import
        </Button>
      </div>
    </Modal>
  );
}

function ServerForm({ initial, isNew, onCreated }: { initial: McpServerConfig; isNew?: boolean; onCreated?: (id: string) => void }) {
  const config = useStore((s) => s.config);
  const state = useStore((s) => s.mcp[initial.id]);
  const saveConfig = useStore((s) => s.saveConfig);
  const connectServer = useStore((s) => s.connectServer);
  const set = useStore((s) => s.set);
  const add = useAddServers();
  const [draft, setDraft] = useState<McpServerConfig>(initial);
  const [argsText, setArgsText] = useState((initial.args ?? []).join("\n"));
  const [testState, setTestState] = useState<McpServerState>();
  const [testing, setTesting] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(Boolean(initial.env || initial.cwd || initial.timeoutMs || typeof initial.oauth === "object" || initial.oauth === false || initial.protocol));
  // The per-tool switches below (asks/auto, on/off) save straight away. Keep the form in step with them,
  // so saving the form doesn't write back what they were when it opened.
  useEffect(() => {
    setDraft((d) => ({ ...d, approval: initial.approval?.tools || d.approval?.default ? { ...d.approval, tools: initial.approval?.tools } : undefined, disabledTools: initial.disabledTools }));
  }, [JSON.stringify(initial.approval?.tools ?? null), JSON.stringify(initial.disabledTools ?? null)]);

  const build = (): McpServerConfig => {
    const out: any = { ...draft, args: argsText.split("\n").map((a) => a.trim()).filter(Boolean) };
    if (out.transport === "stdio") {
      delete out.url;
      delete out.headers;
    } else {
      delete out.command;
      delete out.args;
      delete out.env;
      delete out.cwd;
    }
    for (const k of Object.keys(out)) {
      const v = out[k];
      if (v === "" || v === undefined || (typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0)) delete out[k];
      if (Array.isArray(v) && v.length === 0 && (k !== "args" || !initial.args)) delete out[k];
    }
    return out;
  };
  const built = build();
  const dirty = useMemo(() => JSON.stringify(built) !== JSON.stringify(initial), [built, initial]);
  const patch = (p: Partial<McpServerConfig>) => setDraft((d) => ({ ...d, ...p }));
  const valid = !!draft.name.trim() && (draft.transport === "stdio" ? !!draft.command?.trim() : /^https?:\/\//.test(draft.url ?? ""));
  const live = testState ?? state;

  const save = async () => {
    if (isNew) {
      const [created] = await add([{ ...built, id: undefined } as any], true);
      if (created) onCreated?.(created.id);
      return;
    }
    const ok = await saveConfig({ ...config, mcpServers: config.mcpServers.map((s) => (s.id === initial.id ? built : s)) }, "Server saved");
    if (ok) void connectServer(initial.id, true);
  };

  const test = async () => {
    setTesting(true);
    try {
      const { state } = await api<{ state: McpServerState }>("/api/mcp/test", { body: { server: { ...built, id: built.id || "__test__" } } });
      setTestState(state);
    } catch (e: any) {
      setTestState({ id: "", name: draft.name, status: "error", error: e?.message, tools: [], prompts: [], resources: [], stderr: [] });
    } finally {
      setTesting(false);
    }
  };

  const remove = async () => {
    if (!confirm(`Remove "${initial.name}"?`)) return;
    await api(`/api/mcp/${initial.id}/disconnect`, { body: {} }).catch(() => {});
    await saveConfig(
      {
        ...config,
        mcpServers: config.mcpServers.filter((s) => s.id !== initial.id),
        workspaces: config.workspaces.map((w) => ({ ...w, mcpServerIds: w.mcpServerIds.filter((id) => id !== initial.id) })),
      },
      "Server removed",
    );
  };

  const effectiveApproval = (t: { name: string; annotations?: Record<string, unknown> }): "auto" | "ask" =>
    initial.approval?.tools?.[t.name] ?? initial.approval?.default ?? (t.annotations?.destructiveHint === true && t.annotations?.readOnlyHint !== true ? "ask" : "auto");

  const setToolApproval = async (tool: string, mode: "auto" | "ask") => {
    const tools = { ...initial.approval?.tools, [tool]: mode };
    await saveConfig({
      ...config,
      mcpServers: config.mcpServers.map((s) => (s.id === initial.id ? { ...s, approval: { ...s.approval, tools } } : s)),
    });
  };

  const budget = useBudget();
  const toolTokens = new Map((budget?.items ?? []).filter((i) => i.kind === "tool" && i.serverId === initial.id).map((i) => [i.name, i.tokens]));

  const removeOverride = async (tool: string) => {
    const { [tool]: _gone, ...rest } = initial.toolOverrides ?? {};
    await saveConfig(
      { ...config, mcpServers: config.mcpServers.map((s) => (s.id === initial.id ? { ...s, toolOverrides: Object.keys(rest).length ? rest : undefined } : s)) },
      `Back to ${tool}'s own wording`,
    );
  };

  const toggleTool = async (tool: string, enabled: boolean) => {
    const disabled = new Set(initial.disabledTools ?? []);
    if (enabled) disabled.delete(tool);
    else disabled.add(tool);
    await saveConfig({
      ...config,
      mcpServers: config.mcpServers.map((s) => (s.id === initial.id ? { ...s, disabledTools: disabled.size ? [...disabled] : undefined } : s)),
    });
  };

  const fields = (
    <div className="grid gap-4 sm:grid-cols-2 [&>*]:min-w-0">
      <Field label="Name" className="sm:col-span-2">
        <Input value={draft.name} onChange={(e) => patch({ name: e.target.value })} placeholder="My server" />
      </Field>
      {draft.transport === "stdio" ? (
        <>
          <Field label="Command" className="sm:col-span-2" hint="npx, uvx, node, python, docker, or an absolute path.">
            <Input mono value={draft.command ?? ""} onChange={(e) => patch({ command: e.target.value })} placeholder="npx" />
          </Field>
          <Field label="Arguments" className="sm:col-span-2" hint="One per line. ${VAR} is expanded from the environment.">
            <Textarea mono rows={Math.max(3, argsText.split("\n").length)} value={argsText} onChange={(e) => setArgsText(e.target.value)} placeholder={"-y\n@modelcontextprotocol/server-everything"} />
          </Field>
        </>
      ) : (
        <>
          <Field label="URL" className="sm:col-span-2" hint={draft.transport === "sse" ? "Legacy HTTP+SSE endpoint (usually ends in /sse)." : "Streamable HTTP endpoint (usually ends in /mcp)."}>
            <Input mono value={draft.url ?? ""} onChange={(e) => patch({ url: e.target.value })} placeholder="https://example.com/mcp" />
          </Field>
          <Field label="Headers" className="sm:col-span-2" hint="e.g. Authorization: Bearer ${API_TOKEN}. Values support env:NAME and ${NAME}.">
            <KeyValueEditor value={draft.headers} onChange={(headers) => patch({ headers })} keyPlaceholder="Header" />
          </Field>
        </>
      )}
      <Field label="Tool approval" className="sm:col-span-2" hint="Ask: the model waits for your OK before each call. Tools marked destructive by the server always ask unless you allow them.">
        <Select
          value={draft.approval?.default ?? ""}
          onChange={(e) => patch({ approval: { ...draft.approval, default: (e.target.value || undefined) as any } })}
        >
          <option value="">Run automatically (ask for destructive tools)</option>
          <option value="ask">Always ask before running a tool</option>
          <option value="auto">Never ask</option>
        </Select>
      </Field>
      <Field
        label="Sampling"
        className="sm:col-span-2"
        hint="When a tool asks to borrow your model (MCP sampling), e.g. to summarise or brainstorm. It runs on this workspace's model; you see the prompt first."
      >
        <Select value={draft.sampling ?? ""} onChange={(e) => patch({ sampling: (e.target.value || undefined) as any })}>
          <option value="">Ask me each time</option>
          <option value="auto">Allow automatically</option>
          <option value="deny">Never (don't offer sampling)</option>
        </Select>
      </Field>
      <div className="flex items-center gap-2 sm:col-span-2">
        <Switch checked={showAdvanced} onChange={setShowAdvanced} label="Advanced" />
        <span className="text-[12.5px] text-muted">Advanced options</span>
      </div>
      {showAdvanced && (
        <>
          {draft.transport === "stdio" && (
            <>
              <Field label="Environment variables" className="sm:col-span-2" hint="Merged over a safe default environment (PATH, HOME…). Values support env:NAME.">
                <KeyValueEditor value={draft.env} onChange={(env) => patch({ env })} />
              </Field>
              <Field label="Working directory">
                <Input mono value={draft.cwd ?? ""} onChange={(e) => patch({ cwd: e.target.value })} placeholder="(current directory)" />
              </Field>
            </>
          )}
          {draft.transport !== "stdio" && (
            <>
              <Field label="OAuth sign-in" hint="When the server asks for it and no Authorization header is set, Moka signs you in in the browser.">
                <Switch checked={draft.oauth !== false} onChange={(v) => patch({ oauth: v ? undefined : false })} />
              </Field>
              <Field label="OAuth scopes" hint="Optional, space separated.">
                <Input
                  mono
                  disabled={draft.oauth === false}
                  value={typeof draft.oauth === "object" ? (draft.oauth.scopes ?? []).join(" ") : ""}
                  onChange={(e) => {
                    const scopes = e.target.value.split(/\s+/).filter(Boolean);
                    const base = typeof draft.oauth === "object" ? draft.oauth : {};
                    const next = { ...base, scopes: scopes.length ? scopes : undefined };
                    patch({ oauth: next.clientId || next.clientSecret || next.scopes ? next : undefined });
                  }}
                  placeholder="read write"
                />
              </Field>
              <Field label="OAuth client id" hint="Only if the server has no dynamic registration.">
                <Input
                  mono
                  disabled={draft.oauth === false}
                  value={typeof draft.oauth === "object" ? (draft.oauth.clientId ?? "") : ""}
                  onChange={(e) => {
                    const base = typeof draft.oauth === "object" ? draft.oauth : {};
                    const next = { ...base, clientId: e.target.value || undefined };
                    patch({ oauth: next.clientId || next.clientSecret || next.scopes ? next : undefined });
                  }}
                  placeholder="(registered automatically)"
                />
              </Field>
              <Field label="OAuth client secret" hint="Supports env:NAME.">
                <Input
                  mono
                  type="password"
                  disabled={draft.oauth === false}
                  value={typeof draft.oauth === "object" ? (draft.oauth.clientSecret ?? "") : ""}
                  onChange={(e) => {
                    const base = typeof draft.oauth === "object" ? draft.oauth : {};
                    const next = { ...base, clientSecret: e.target.value || undefined };
                    patch({ oauth: next.clientId || next.clientSecret || next.scopes ? next : undefined });
                  }}
                />
              </Field>
            </>
          )}
          <Field label="MCP version" hint="2026-07-28 has no handshake or sessions; servers ask for sampling and input inside the call. Automatic asks the server (server/discover) and falls back to 2025.">
            <Select value={draft.protocol ?? ""} onChange={(e) => patch({ protocol: (e.target.value || undefined) as any })}>
              <option value="">{draft.transport === "http" || draft.command === "moka:demo" ? "Default (automatic)" : "Default (2025-11-25)"}</option>
              <option value="auto">Automatic: 2026-07-28 if the server has it</option>
              <option value="2026">2026-07-28 only</option>
              <option value="2025">2025-11-25 and earlier</option>
            </Select>
          </Field>
          <Field label="Timeout (ms)" hint="For connecting, and for tool calls unless set below.">
            <Input type="number" value={draft.timeoutMs ?? ""} onChange={(e) => patch({ timeoutMs: e.target.value ? Number(e.target.value) : undefined })} placeholder="30000" />
          </Field>
          <ToolTimeoutFields draft={draft} patch={patch} />
        </>
      )}
    </div>
  );

  if (isNew) {
    return (
      <div className="space-y-4">
        {fields}
        <StatePanel state={testState} />
        <div className="flex gap-2">
          <Button variant="outline" size="sm" loading={testing} disabled={!valid} icon={<Plug className="h-3.5 w-3.5" />} onClick={test}>
            Test connection
          </Button>
          <Button variant="primary" size="sm" disabled={!valid} onClick={save}>
            Add server
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-full flex-col">
      <div className="flex-1">
        <Section
          title={initial.name}
          description={
            <span className="inline-flex items-center gap-2">
              <StatusDot status={state?.status ?? "idle"} />
              {state?.status ?? "not connected"}
              {state?.serverInfo?.name && ` · ${state.serverInfo.name} ${state.serverInfo.version ?? ""}`}
              {state?.status === "connected" && state.protocol?.version && (
                <span title={state.protocol.era === "modern" ? "Stateless MCP: server/discover, no sessions, sampling and input requests inside calls" : "Classic MCP: initialize handshake and a session"}>
                  <Badge tone={state.protocol.era === "modern" ? "accent" : "neutral"}>MCP {state.protocol.version}</Badge>
                </span>
              )}
            </span>
          }
          right={
            <div className="flex gap-1.5">
              {state?.status === "auth" && state.authUrl && (
                <Button size="xs" variant="primary" icon={<KeyRound className="h-3 w-3" />} onClick={() => window.open(state.authUrl, "_blank", "popup,width=520,height=720")}>
                  Sign in
                </Button>
              )}
              {state?.oauth?.signedIn && (
                <Button
                  size="xs"
                  variant="ghost"
                  icon={<LogOut className="h-3 w-3" />}
                  onClick={() => api(`/api/mcp/${initial.id}/signout`, { body: {} }).then(() => useStore.getState().refreshMcp())}
                >
                  Sign out
                </Button>
              )}
              {state?.status === "connected" ? (
                <Button size="xs" variant="outline" icon={<Unplug className="h-3 w-3" />} onClick={() => api(`/api/mcp/${initial.id}/disconnect`, { body: {} }).then(() => useStore.getState().refreshMcp())}>
                  Disconnect
                </Button>
              ) : null}
              <Button size="xs" variant="outline" icon={<RefreshCw className="h-3 w-3" />} onClick={() => connectServer(initial.id, true)}>
                {state?.status === "connected" ? "Reconnect" : "Connect"}
              </Button>
            </div>
          }
        >
          {fields}
        </Section>
        {live && live.status !== "connected" && (
          <div className="px-6 pt-5">
            <StatePanel state={live} />
          </div>
        )}
        {state?.status === "connected" && (
          <Section title="Security check" description="Tool poisoning, shadowing and changed tools, in what this server tells the model.">
            <SecuritySection serverId={initial.id} />
          </Section>
        )}
        {state?.status === "connected" && (
          <Section title={`Tools · ${state.tools.length}`} description="Toggle which tools the model can see. Hidden tools stay callable from the Tools view.">
            <div className="divide-y divide-line rounded-xl border border-line">
              {state.tools.length === 0 && <p className="px-4 py-3 text-[13px] text-muted">This server exposes no tools.</p>}
              {state.tools.map((t) => {
                const enabled = !(initial.disabledTools ?? []).includes(t.name);
                return (
                  <div key={t.name} className="flex items-start gap-3 px-4 py-2.5">
                    <Wrench className={cn("mt-0.5 h-3.5 w-3.5 shrink-0", enabled ? "text-accent" : "text-subtle")} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline gap-2">
                        <span className="font-mono text-[12.5px] font-medium">{t.name}</span>
                        {toolTokens.has(t.name) && (
                          <span className="font-mono text-[10.5px] text-subtle" title="Estimated tokens this tool's definition adds to every request">
                            ≈{formatTokens(toolTokens.get(t.name)!)} tok
                          </span>
                        )}
                      </div>
                      {initial.toolOverrides?.[t.name] ? (
                        <div className="mt-1 rounded-md border border-accent/30 bg-accent-soft/40 px-2 py-1.5 text-[12px]">
                          <div className="flex items-center gap-1.5 text-[11px] font-medium text-accent">
                            <Sparkles className="h-3 w-3" /> Moka's wording (the model sees this)
                            <button className="ml-auto text-subtle hover:text-fg" onClick={() => removeOverride(t.name)} title="Go back to the server's own description">
                              Undo
                            </button>
                          </div>
                          {initial.toolOverrides[t.name]!.description && <div className="mt-0.5 line-clamp-3 text-fg">{initial.toolOverrides[t.name]!.description}</div>}
                          {Object.keys(initial.toolOverrides[t.name]!.params ?? {}).length > 0 && (
                            <div className="mt-0.5 text-[11px] text-muted">Parameters: {Object.keys(initial.toolOverrides[t.name]!.params ?? {}).join(", ")}</div>
                          )}
                          {t.description && <div className="mt-1 line-clamp-1 text-[11px] text-subtle line-through decoration-subtle/40">{t.description}</div>}
                        </div>
                      ) : (
                        t.description && <div className="mt-0.5 line-clamp-2 text-[12px] text-muted">{t.description}</div>
                      )}
                    </div>
                    <button
                      title="Click to toggle: run automatically, or ask first"
                      onClick={() => setToolApproval(t.name, effectiveApproval(t) === "ask" ? "auto" : "ask")}
                      className={cn(
                        "inline-flex h-7 items-center gap-1 rounded-md border px-1.5 text-[11px] font-medium",
                        effectiveApproval(t) === "ask" ? "border-warn/40 bg-warn/10 text-warn" : "border-line text-subtle hover:text-fg",
                      )}
                    >
                      <ShieldCheck className="h-3 w-3" />
                      {effectiveApproval(t) === "ask" ? "asks" : "auto"}
                    </button>
                    <Button
                      size="xs"
                      variant="ghost"
                      icon={<Play className="h-3 w-3" />}
                      onClick={() => set({ settingsOpen: false, view: "tools", toolTarget: { serverId: initial.id, tool: t.name } })}
                    >
                      Try
                    </Button>
                    <Switch checked={enabled} onChange={(v) => toggleTool(t.name, v)} label={`Enable ${t.name}`} />
                  </div>
                );
              })}
            </div>
            {(state.resources.length > 0 || state.prompts.length > 0) && (
              <p className="mt-3 text-[12px] text-muted">
                Also exposes {state.resources.length} resources and {state.prompts.length} prompts — browse them in the Tools view.
              </p>
            )}
            {state.instructions && (
              <div className="mt-4">
                <div className="mb-1 text-[11px] font-medium tracking-wide text-subtle uppercase">Server instructions (sent to the model)</div>
                <JsonView value={state.instructions} maxHeight="10rem" />
              </div>
            )}
          </Section>
        )}
        {!isNew && (
          <Section title="Record & faults" description="Capture this server's traffic for replay, and break its tool calls on purpose.">
            <TestingSection server={initial} tools={state?.tools.map((t) => t.name) ?? []} />
          </Section>
        )}
        {state?.status === "connected" && state.http && (
          <Section title="HTTP" description="What the last request to this server actually carried. Secret values are masked.">
            <HttpPanel http={state.http} />
          </Section>
        )}
      </div>
      <FormFooter>
        <Button variant="danger" size="sm" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={remove}>
          Remove
        </Button>
        <span className="flex-1" />
        <Button variant="outline" size="sm" loading={testing} disabled={!valid} icon={<Plug className="h-3.5 w-3.5" />} onClick={test}>
          Test
        </Button>
        <Button variant="primary" size="sm" disabled={!dirty || !valid} onClick={save}>
          Save & reconnect
        </Button>
      </FormFooter>
    </div>
  );
}

function StatePanel({ state }: { state?: McpServerState }) {
  if (!state) return null;
  const ok = state.status === "connected";
  return (
    <div className={cn("rounded-xl border px-4 py-3 text-[13px]", ok ? "border-ok/30 bg-ok/5" : state.status === "connecting" ? "border-line" : state.status === "disconnected" ? "border-warn/30 bg-warn/5" : state.status === "auth" ? "border-info/30 bg-info/5" : "border-err/30 bg-err/5")}>
      {state.status === "auth" && (
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-info" />
          <span className="flex-1">This server needs you to sign in. Moka opens the provider's login page and stores the token in ~/.moka/oauth.json.</span>
          {state.authUrl && (
            <Button size="xs" variant="primary" onClick={() => window.open(state.authUrl, "_blank", "popup,width=520,height=720")}>
              Sign in
            </Button>
          )}
        </div>
      )}
      {state.status !== "auth" && <div className="flex items-center gap-2 font-medium">
        <StatusDot status={state.status} />
        {ok ? `Connected · ${state.tools.length} tools, ${state.resources.length} resources, ${state.prompts.length} prompts` : state.status === "connecting" ? "Connecting…" : state.status === "disconnected" ? "Disconnected" : "Could not connect"}
      </div>}
      {state.error && state.status !== "auth" && <p className="mt-1 break-words text-muted">{state.error}</p>}
      {ok && state.tools.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1">
          {state.tools.slice(0, 30).map((t) => (
            <Badge key={t.name} className="font-mono">
              {t.name}
            </Badge>
          ))}
        </div>
      )}
      {!ok && state.http && (
        <div className="mt-3">
          <HttpPanel http={state.http} />
        </div>
      )}
      {!ok && state.stderr.length > 0 && (
        <div className="mt-2">
          <div className="mb-1 text-[11px] font-medium text-subtle uppercase">stderr</div>
          <JsonView value={state.stderr.slice(-30).join("\n")} maxHeight="10rem" />
        </div>
      )}
    </div>
  );
}

/** The latest request/response with the server: every header that was sent, masked. */
export function HttpPanel({ http }: { http: HttpExchange }) {
  const request = Object.entries(http.requestHeaders).sort(([a], [b]) => a.localeCompare(b));
  const response = Object.entries(http.responseHeaders ?? {});
  const missing = http.configured.filter((name) => !(name in http.requestHeaders));
  const bad = Boolean(http.error) || (http.status ?? 0) >= 400;
  return (
    <div className="space-y-3 text-[12.5px]">
      <div className="flex flex-wrap items-center gap-2 font-mono text-[12px]">
        <Badge tone={bad ? "err" : "ok"}>{http.error ? "no response" : `HTTP ${http.status}`}</Badge>
        <span className="font-medium">{http.method}</span>
        <span className="min-w-0 truncate text-muted">{http.url}</span>
        {http.durationMs !== undefined && <span className="text-subtle">{formatMs(http.durationMs)}</span>}
      </div>
      {http.error && <p className="text-err">{http.error}</p>}
      <HeaderTable title={`Request headers · ${request.length}`} rows={request} configured={http.configured} />
      {missing.length > 0 && (
        <p className="text-warn">
          Configured but not sent: <span className="font-mono">{missing.join(", ")}</span>
        </p>
      )}
      {response.length > 0 && <HeaderTable title="Response headers" rows={response} />}
    </div>
  );
}

function HeaderTable({ title, rows, configured }: { title: string; rows: Array<[string, string]>; configured?: string[] }) {
  return (
    <div>
      <div className="mb-1 text-[11px] font-medium tracking-wide text-subtle uppercase">{title}</div>
      <div className="divide-y divide-line rounded-lg border border-line font-mono text-[12px]">
        {rows.map(([name, value]) => (
          <div key={name} className="flex items-start gap-3 px-3 py-1.5">
            <span className="w-44 shrink-0 break-all text-muted">{name}</span>
            <span className="min-w-0 flex-1 break-all">{value}</span>
            {configured && (
              <span className={cn("shrink-0 text-[10.5px]", configured.includes(name) ? "text-accent" : "text-subtle")}>
                {configured.includes(name) ? "your config" : "added by client"}
              </span>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

/** How long to wait for slow tools, with a preset that behaves like clients on the MCP SDK defaults. */
function ToolTimeoutFields({ draft, patch }: { draft: McpServerConfig; patch: (p: Partial<McpServerConfig>) => void }) {
  const preset =
    draft.toolTimeoutMs === undefined && draft.resetTimeoutOnProgress === undefined && draft.maxTotalTimeoutMs === undefined
      ? "default"
      : draft.toolTimeoutMs === 60_000 && draft.resetTimeoutOnProgress === false && draft.maxTotalTimeoutMs === undefined
        ? "sdk"
        : "custom";
  const [custom, setCustom] = useState(preset === "custom");
  const mode = custom ? "custom" : preset;
  const choose = (value: string) => {
    setCustom(value === "custom");
    if (value === "default") patch({ toolTimeoutMs: undefined, resetTimeoutOnProgress: undefined, maxTotalTimeoutMs: undefined });
    if (value === "sdk") patch({ toolTimeoutMs: 60_000, resetTimeoutOnProgress: false, maxTotalTimeoutMs: undefined });
  };
  return (
    <>
      <Field
        label="Slow tools"
        className="sm:col-span-2"
        hint="Test how your server behaves with impatient clients. Moka shows the exact moment it gave up, and any late reply, in the inspector."
      >
        <Select value={mode} onChange={(e) => choose(e.target.value)}>
          <option value="default">Wait up to 2 minutes; progress notifications restart the timer (Moka default)</option>
          <option value="sdk">Give up after 60 seconds, even if progress arrives (like clients on the MCP SDK defaults)</option>
          <option value="custom">Custom…</option>
        </Select>
      </Field>
      {mode === "custom" && (
        <>
          <Field label="Tool timeout (ms)">
            <Input
              type="number"
              value={draft.toolTimeoutMs ?? ""}
              onChange={(e) => patch({ toolTimeoutMs: e.target.value ? Number(e.target.value) : undefined })}
              placeholder={String(draft.timeoutMs ?? 120000)}
            />
          </Field>
          <Field label="Hard limit (ms)" hint="Give up even while progress keeps arriving. Empty = no limit.">
            <Input
              type="number"
              value={draft.maxTotalTimeoutMs ?? ""}
              onChange={(e) => patch({ maxTotalTimeoutMs: e.target.value ? Number(e.target.value) : undefined })}
            />
          </Field>
          <label className="flex items-center justify-between gap-3 text-[13px] sm:col-span-2">
            <span>Progress notifications restart the timer</span>
            <Switch checked={draft.resetTimeoutOnProgress ?? true} onChange={(on) => patch({ resetTimeoutOnProgress: on })} label="Progress restarts the timer" />
          </label>
        </>
      )}
    </>
  );
}
