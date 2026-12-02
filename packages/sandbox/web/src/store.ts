import { create } from "zustand";
import { isPhone } from "./components/ui";
import { api, subscribeEvents } from "./api";
import { inspectorWindowOpen, showInInspectorWindow } from "./popout";
import { isDocument, isFullPage, previewKind, replyArtifacts, toolFiles } from "./preview";
import { runTurn, uid } from "./runner";
import { snapshot, switchBranch, turnRange, type ForkPlan } from "./timetravel";
import type {
  Attachment,
  TestResult,
  Bootstrap,
  Interaction,
  LoadedCatalog,
  LoadedSkill,
  McpServerState,
  MokaConfig,
  MokaEvent,
  ModelCapabilities,
  ProviderPreset,
  SessionSummary,
  ProxySession,
  UiMessage,
  Workspace,
  Branch,
} from "./types";

export type View = "chat" | "compare" | "tools" | "tests" | "studio" | "proxy";
export type SettingsTab = "models" | "agents" | "mcp" | "skills" | "genui" | "workspaces" | "config";

interface Toast {
  id: string;
  message: string;
  kind: "info" | "success" | "error";
}

interface Session {
  id: string;
  title: string;
  workspaceId?: string;
  createdAt: number;
  messages: UiMessage[];
  modelMessages: unknown[];
}

interface State {
  ready: boolean;
  authError: boolean;
  fatal?: string;
  version: string;
  configPath: string;
  config: MokaConfig;
  presets: ProviderPreset[];
  /** What each model is for and how its thinking can be set, by model id. */
  models: Record<string, ModelCapabilities>;
  /** Models that have sent their thinking, so the chat input offers Reasoning for them too. Remembered. */
  thinkers: string[];
  env: Record<string, boolean>;
  mcp: Record<string, McpServerState>;
  skills: LoadedSkill[];
  catalogs: LoadedCatalog[];
  /** Pending approvals / elicitation / sampling requests, by id. */
  interactions: Record<string, Interaction>;
  respond: (id: string, response: Record<string, unknown>) => Promise<void>;

  events: MokaEvent[];
  /** Sessions recorded by @mokalabs/proxy, and where they're read from. */
  proxy: { dir?: string; sessions: ProxySession[] };
  loadProxy: () => Promise<void>;
  eventIds: Set<string>;
  eventsConnected: boolean;
  selectedEventId?: string;

  sessions: SessionSummary[];
  session: Session;
  streaming: boolean;
  controller?: AbortController;

  view: View;
  toolTarget?: { serverId: string; tool?: string };
  sidebarOpen: boolean;
  inspectorOpen: boolean;
  /** The file open in the preview pane (see preview.ts), if any. */
  previewId?: string;
  openPreview: (id?: string) => void;
  presenter: boolean;
  theme: "dark" | "light";
  settingsOpen: boolean;
  settingsTab: SettingsTab;
  exportOpen: boolean;
  /** Tool test results, kept while switching views (Tests.tsx). */
  testResults: TestResult[];
  /** The context budget dialog (Budget.tsx). */
  budgetOpen: boolean;
  /** The Search button in the chat input: web_search and web_fetch for the model. Remembered. */
  webSearch: boolean;
  /** The agent's Graph, pinned next to the chat. Remembered. */
  graphPinned: boolean;
  /** AG-UI agents: replace the state the agent gets with the next message (State tab). */
  setAgentState: (values: unknown) => void;
  setWebSearch: (on: boolean) => void;
  paletteOpen: boolean;
  toasts: Toast[];

  init: () => Promise<void>;
  refresh: () => Promise<void>;
  refreshMcp: () => Promise<void>;
  saveConfig: (next: MokaConfig, message?: string) => Promise<boolean>;
  workspace: () => Workspace;
  setActiveWorkspace: (id: string) => Promise<void>;
  /** Pick a model (`llm:<id>` or a bare id) or a remote agent (`agent:<id>`) for the current workspace. */
  setWorkspaceModel: (target: string) => Promise<void>;
  connectServer: (id: string, force?: boolean) => Promise<McpServerState | undefined>;

  /** `display` replaces what the chat shows (e.g. a UI action chip); the model still gets `text`. */
  send: (
    text: string,
    options?: {
      display?: string;
      via?: NonNullable<UiMessage["meta"]>["via"];
      attachments?: Attachment[];
      /** Retry: resend this exact model content and UI parts. */
      replay?: { content: unknown; parts: UiMessage["parts"] };
      /** LangGraph time-travel: continue the thread from this checkpoint (the text is only shown, not sent). */
      agentCheckpoint?: string;
    },
  ) => Promise<void>;
  /** Extra context an MCP App asked to add to the model's next turn (ui/update-model-context). */
  appContext?: string;
  stop: () => void;
  /** Chats whose reply is still running (also those you switched away from). */
  running: string[];
  retry: () => Promise<void>;
  /** Send a user message again, dropping everything after it. */
  rerun: (messageId: string) => Promise<void>;
  /** Time-travel: run a reply again from one of its steps, with an edit or another model, as a new branch. */
  fork: (messageId: string, plan: ForkPlan, llmId?: string) => Promise<void>;
  /** Time-travel: show another branch of a reply (and the conversation after it). */
  showBranch: (messageId: string, to: number) => void;

  newChat: () => void;
  /** A new chat in a workspace, switching to it. */
  newChatIn: (workspaceId: string) => Promise<void>;
  /** A new workspace with the current one's model, MCP servers and skills. */
  createWorkspace: (name: string) => Promise<void>;
  openSession: (id: string) => Promise<void>;
  deleteSession: (id: string) => Promise<void>;
  /** Play a saved chat back with typing animation, no model needed (offline demos). */
  replay: (id: string, options?: { speed?: number }) => Promise<void>;
  replaying: boolean;
  exportSession: (id: string) => Promise<void>;
  importSession: (file: File) => Promise<void>;
  loadSessions: () => Promise<void>;

  set: (patch: Partial<State>) => void;
  openSettings: (tab?: SettingsTab) => void;
  /** Bumped after trusting a server's tools, so security checks reload. */
  securityVersion: number;
  bumpSecurity: () => void;
  /** Settings → MCP servers, on this server. */
  openServer: (serverId: string) => void;
  settingsServerId?: string;
  toggleTheme: () => void;
  clearEvents: () => Promise<void>;
  /** Show an event in the inspector: the separate window when it's open, else the side panel. */
  inspect: (eventId: string | undefined) => void;
  toast: (message: string, kind?: Toast["kind"]) => void;
}

const MAX_EVENTS = 3000;

function freshSession(workspaceId?: string): Session {
  return { id: uid("s"), title: "New chat", workspaceId, createdAt: Date.now(), messages: [], modelMessages: [] };
}

function pref<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(`moka.${key}`);
    return raw == null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

function savePref(key: string, value: unknown) {
  try {
    localStorage.setItem(`moka.${key}`, JSON.stringify(value));
  } catch {
    // ignore
  }
}

/**
 * Replies keep running when you switch chats: each running chat's stop
 * handle, and the chats you left while their reply runs (they get the rest of
 * the reply, are saved when it ends, and show it live when you come back).
 */
const runs = new Map<string, AbortController>();
const parked = new Map<string, Session>();

/** Change a chat wherever it is: on screen, or parked while its reply runs. Returns the changed chat. */
function patchSession(id: string, change: (s: Session) => Session): Session | undefined {
  const { session } = useStore.getState();
  if (session.id === id) {
    const next = change(session);
    useStore.setState({ session: next });
    return next;
  }
  const away = parked.get(id);
  if (!away) return undefined;
  const next = change(away);
  parked.set(id, next);
  return next;
}

function startRun(id: string, controller: AbortController) {
  runs.set(id, controller);
  const here = useStore.getState().session.id === id;
  useStore.setState({ running: [...runs.keys()], ...(here ? { streaming: true, controller } : {}) });
}

function endRun(id: string) {
  runs.delete(id);
  const here = useStore.getState().session.id === id;
  if (!here) parked.delete(id);
  useStore.setState({ running: [...runs.keys()], ...(here ? { streaming: false, controller: undefined } : {}) });
}

/** Leaving the chat on screen: if its reply is still running, park it instead of stopping it. */
function leaveCurrent() {
  const { session } = useStore.getState();
  if (runs.has(session.id)) parked.set(session.id, session);
}

let initialised = false;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;

export const useStore = create<State>((set, get) => ({
  ready: false,
  authError: false,
  version: "",
  configPath: "",
  config: { version: 1, llms: [], mcpServers: [], skills: [], agents: [], catalogs: [], workspaces: [] },
  presets: [],
  models: {},
  thinkers: pref("thinkers", []),
  env: {},
  mcp: {},
  skills: [],
  catalogs: [],
  interactions: {},

  events: [],
  proxy: { sessions: [] },
  loadProxy: async () => {
    try {
      const next = await api<{ dir?: string; sessions: ProxySession[] }>("/api/proxy");
      // Polled every few seconds: keep the same object when nothing changed, so views don't re-render.
      if (JSON.stringify(next) !== JSON.stringify(get().proxy)) set({ proxy: next });
    } catch {
      // older server, or offline: keep what we have
    }
  },
  eventIds: new Set(),
  eventsConnected: false,

  sessions: [],
  running: [],
  replaying: false,
  session: freshSession(),
  streaming: false,

  view: "chat",
  // On a phone the sidebar and inspector cover the page: start with them closed.
  sidebarOpen: isPhone() ? false : pref("sidebar", true),
  openPreview: (id) => set({ previewId: id }),
  inspectorOpen: isPhone() ? false : pref("inspector", typeof innerWidth !== "number" || innerWidth >= 1280),
  presenter: false,
  theme: document.documentElement.classList.contains("dark") ? "dark" : "light",
  settingsOpen: false,
  settingsTab: "models",
  exportOpen: false,
  budgetOpen: false,
  webSearch: pref("webSearch", false),
  graphPinned: pref("graphPinned", false),
  setAgentState: (values) => {
    const { session } = get();
    const index = [...session.modelMessages].map((m: any) => Boolean(m?.role === "assistant" && m.providerOptions?.moka)).lastIndexOf(true);
    if (index < 0) return;
    const modelMessages = [...session.modelMessages] as any[];
    const m = modelMessages[index];
    // The State tab hides the chat and CopilotKit plumbing AG-UI adapters keep in state: keep them.
    const old = m.providerOptions.moka.state;
    const kept = old && typeof old === "object" && values && typeof values === "object" && !Array.isArray(values) ? Object.fromEntries(Object.entries(old).filter(([k]) => k === "messages" || k === "copilotkit")) : {};
    modelMessages[index] = { ...m, providerOptions: { ...m.providerOptions, moka: { ...m.providerOptions.moka, state: Array.isArray(values) || typeof values !== "object" ? values : { ...kept, ...(values as object) } } } };
    const next = patchSession(session.id, (s) => ({ ...s, modelMessages }));
    if (next) void persist(next);
  },
  setWebSearch: (on) => {
    savePref("webSearch", on);
    set({ webSearch: on });
  },
  testResults: [],
  paletteOpen: false,
  toasts: [],

  set: (patch) => {
    // Opening and closing them on a phone isn't the layout you want on a desktop.
    if ("sidebarOpen" in patch && !isPhone()) savePref("sidebar", patch.sidebarOpen);
    if ("inspectorOpen" in patch && !isPhone()) savePref("inspector", patch.inspectorOpen);
    if ("graphPinned" in patch) savePref("graphPinned", patch.graphPinned);
    set(patch as any);
  },

  init: async () => {
    if (initialised) return;
    initialised = true;
    try {
      await get().refresh();
    } catch (error: any) {
      if (error?.status === 401) set({ authError: true });
      else set({ fatal: error?.message ?? String(error) });
      return;
    }
    set({ ready: true, session: freshSession(get().config.activeWorkspaceId) });
    subscribeEvents(
      (event) => {
        const { eventIds } = get();
        if (eventIds.has(event.id)) return;
        eventIds.add(event.id);
        set((s) => {
          const events = s.events.length >= MAX_EVENTS ? s.events.slice(-MAX_EVENTS + 1) : s.events.slice();
          events.push(event);
          return { events };
        });
        if (event.kind === "interaction.request") {
          const interaction = event.data as Interaction;
          set((s) => ({ interactions: { ...s.interactions, [interaction.id]: interaction } }));
        } else if (event.kind === "interaction.resolved") {
          const id = (event.data as { id: string }).id;
          set((s) => {
            const { [id]: _gone, ...rest } = s.interactions;
            return { interactions: rest };
          });
        }
        if (event.kind === "mcp.status") {
          clearTimeout(refreshTimer);
          refreshTimer = setTimeout(() => void get().refreshMcp(), 150);
        }
      },
      (connected) => set({ eventsConnected: connected }),
    );
    void get().loadSessions();
    // Warm up MCP connections for the active workspace so tools are ready.
    for (const id of get().workspace().mcpServerIds) void get().connectServer(id);
  },

  refresh: async () => {
    const boot = await api<Bootstrap>("/api/bootstrap");
    set({
      version: boot.version,
      configPath: boot.configPath,
      config: boot.config,
      presets: boot.presets,
      models: boot.models ?? {},
      env: boot.env,
      mcp: Object.fromEntries(boot.mcp.map((s) => [s.id, s])),
      skills: boot.skills,
      catalogs: boot.catalogs ?? [],
      interactions: Object.fromEntries((boot.interactions ?? []).map((i) => [i.id, i])),
    });
  },

  respond: async (id, response) => {
    set((s) => {
      const { [id]: _gone, ...rest } = s.interactions;
      return { interactions: rest };
    });
    try {
      await api(`/api/interactions/${encodeURIComponent(id)}`, { body: { response } });
    } catch (error: any) {
      get().toast(error?.message ?? "Could not send your answer", "error");
    }
  },

  refreshMcp: async () => {
    const { servers } = await api<{ servers: McpServerState[] }>("/api/mcp");
    set({ mcp: Object.fromEntries(servers.map((s) => [s.id, s])) });
  },

  saveConfig: async (next, message) => {
    try {
      const { config } = await api<{ config: MokaConfig }>("/api/config", { method: "PUT", body: next });
      set({ config });
      await get().refresh();
      if (message) get().toast(message, "success");
      return true;
    } catch (error: any) {
      get().toast(error?.message ?? "Could not save", "error");
      return false;
    }
  },

  workspace: () => {
    const { config, session } = get();
    const id = session.workspaceId ?? config.activeWorkspaceId;
    return config.workspaces.find((w) => w.id === id) ?? config.workspaces[0]!;
  },

  setActiveWorkspace: async (id) => {
    const { config, session } = get();
    await get().saveConfig({ ...config, activeWorkspaceId: id });
    if (session.messages.length === 0) set({ session: { ...session, workspaceId: id } });
    else set({ session: freshSession(id) });
    for (const sid of get().workspace().mcpServerIds) void get().connectServer(sid);
  },

  setWorkspaceModel: async (target) => {
    const { config } = get();
    const ws = get().workspace();
    const agentId = target.startsWith("agent:") ? target.slice(6) : undefined;
    const llmId = agentId ? ws.llmId : target.replace(/^llm:/, "");
    await get().saveConfig({
      ...config,
      workspaces: config.workspaces.map((w) => {
        if (w.id !== ws.id) return w;
        const { agentId: _old, ...rest } = w;
        return { ...rest, llmId, ...(agentId ? { agentId } : {}) };
      }),
    });
  },

  connectServer: async (id, force) => {
    set((s) => ({ mcp: { ...s.mcp, [id]: { ...(s.mcp[id] ?? emptyState(id, s.config)), status: "connecting", error: undefined } } }));
    try {
      const { state } = await api<{ state: McpServerState }>(`/api/mcp/${encodeURIComponent(id)}/connect`, { body: { force } });
      set((s) => ({ mcp: { ...s.mcp, [id]: state } }));
      return state;
    } catch (error: any) {
      set((s) => ({ mcp: { ...s.mcp, [id]: { ...(s.mcp[id] ?? emptyState(id, s.config)), status: "error", error: error?.message } } }));
      return undefined;
    }
  },

  send: async (text, options) => {
    let content = text.trim();
    const attachments = options?.attachments ?? [];
    if ((!content && attachments.length === 0 && !options?.replay) || get().streaming) return;
    const shown = options?.display ?? content;
    const appContext = get().appContext;
    if (appContext) {
      content = `${content}\n\n<app_context>\n${appContext}\n</app_context>`;
      set({ appContext: undefined });
    }
    const controller = new AbortController();
    const base = get().session;
    const user: UiMessage = {
      id: uid("u"),
      role: "user",
      parts: options?.replay?.parts ?? [
        ...(shown ? [{ type: "text" as const, text: shown }] : []),
        ...attachments.map((a) => ({ type: "attachment" as const, attachment: { ...a, text: undefined, dataUrl: a.kind === "image" ? a.dataUrl : undefined } })),
      ],
      meta: { sentAt: Date.now(), ...(options?.via ? { via: options.via } : {}) },
    };
    // A checkpoint fork sends no new message: the graph continues from where it was.
    const modelMessages = options?.agentCheckpoint ? [...base.modelMessages] : [...base.modelMessages, { role: "user", content: options?.replay ? options.replay.content : attachments.length ? toModelContent(content, attachments) : content }];
    const title = base.messages.length === 0 ? (shown || attachments[0]?.name || "Chat").slice(0, 60) : base.title;
    set({ session: { ...base, title, messages: [...base.messages, user], modelMessages } });
    const sessionId = base.id;
    // Saved now, so the message isn't lost if the reply fails or you leave.
    void persist(get().session);
    startRun(sessionId, controller);
    const placeholder: UiMessage = { id: uid("a"), role: "assistant", parts: [], meta: {} };
    // A document a tool returns opens in the preview pane, like a file an agent made (once per file).
    const seenFiles = new Set<string>();
    const autoPreview = (message: UiMessage) => {
      for (const part of message.parts) {
        if (part.type !== "tool" || part.status !== "done") continue;
        for (const file of toolFiles(part, placeholder.id)) {
          if (seenFiles.has(file.id)) continue;
          seenFiles.add(file.id);
          if (isDocument(previewKind(file.mediaType, file.name)) && get().session.id === sessionId) set({ previewId: file.id });
        }
      }
    };
    set((s) => ({ session: { ...s.session, messages: [...s.session.messages, placeholder] } }));
    const withReply = (message: UiMessage) => (s: Session) => ({ ...s, messages: s.messages.map((m) => (m.id === placeholder.id ? { ...message, id: placeholder.id } : m)) });

    const result = await runTurn({
      modelMessages,
      workspaceId: base.workspaceId,
      webSearch: get().webSearch,
      ...(options?.agentCheckpoint ? { agentCheckpoint: options.agentCheckpoint } : {}),
      signal: controller.signal,
      onUpdate: (message) => {
        if (get().session.id === sessionId) autoPreview(message);
        patchSession(sessionId, withReply(message));
      },
    });

    if (get().session.id === sessionId) {
      // A whole HTML page in the reply opens next to the chat, like a document a tool made.
      const page = replyArtifacts({ ...result.message, id: placeholder.id }).filter((a) => a.mediaType === "text/html" && isFullPage("html", a.text ?? "")).pop();
      if (page) set({ previewId: page.id });
    }
    const done = patchSession(sessionId, (s) => ({ ...withReply(result.message)(s), modelMessages: [...s.modelMessages, ...result.responseMessages] }));
    endRun(sessionId);
    const thinker = result.message.meta?.profileId;
    if (thinker && result.message.parts.some((p) => p.type === "reasoning") && !get().thinkers.includes(thinker)) {
      const thinkers = [...get().thinkers, thinker];
      savePref("thinkers", thinkers);
      set({ thinkers });
    }
    if (done) void persist(done);
  },

  stop: () => {
    get().controller?.abort();
    if (get().replaying) set({ replaying: false });
  },

  retry: async () => {
    const lastUser = [...get().session.messages].reverse().find((m) => m.role === "user");
    if (lastUser) await get().rerun(lastUser.id);
  },

  rerun: async (messageId) => {
    const { session, streaming } = get();
    if (streaming) return;
    const index = session.messages.findIndex((m) => m.id === messageId && m.role === "user");
    if (index < 0) return;
    const target = session.messages[index]!;
    const text = target.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
    // Each user message added exactly one "user" model message, so the nth ones match.
    const nth = session.messages.slice(0, index).filter((m) => m.role === "user").length;
    let cut = session.modelMessages.length;
    for (let i = 0, seen = 0; i < session.modelMessages.length; i++) {
      if ((session.modelMessages[i] as any)?.role !== "user") continue;
      if (seen++ === nth) {
        cut = i;
        break;
      }
    }
    const content = (session.modelMessages[cut] as any)?.content ?? text;
    set({
      session: {
        ...session,
        messages: session.messages.slice(0, index),
        modelMessages: session.modelMessages.slice(0, cut),
      },
    });
    await get().send(text, { via: target.meta?.via, replay: { content, parts: target.parts } });
  },

  fork: async (messageId, plan, llmId) => {
    const { session, streaming } = get();
    if (streaming) return;
    const index = session.messages.findIndex((m) => m.id === messageId && m.role === "assistant");
    if (index < 0) return;
    const current = session.messages[index]!;
    const [start] = turnRange(session.messages, session.modelMessages, index);
    // Keep every branch so far, the one on screen up to date.
    const branches: Branch[] = [...(current.branches ?? [])];
    branches[current.branch ?? 0] = snapshot(session.messages, session.modelMessages, index);
    const to = branches.length;
    const before = session.modelMessages.slice(0, start);
    const kept = plan.parts.length;
    const sessionId = session.id;
    const place = (message: UiMessage, turnModel: unknown[]) => {
      const all = [...branches];
      all[to] = { label: plan.fork.label, fork: plan.fork, message, turnModel, tail: [], tailModel: [] };
      return patchSession(sessionId, (s) => ({ ...s, messages: [...s.messages.slice(0, index), { ...message, branches: all, branch: to }], modelMessages: [...before, ...turnModel] }));
    };
    const first: UiMessage = { id: uid("a"), role: "assistant", parts: plan.parts, meta: { ...(plan.done ? current.meta : {}), inherited: kept }, fork: plan.fork };
    if (plan.done) {
      place(first, plan.prefix);
      void persist(get().session);
      return;
    }
    const controller = new AbortController();
    place(first, plan.prefix);
    startRun(sessionId, controller);
    const result = await runTurn({
      modelMessages: [...before, ...plan.prefix],
      workspaceId: session.workspaceId,
      ...(llmId ? { llmId } : {}),
      forkOf: plan.fork,
      webSearch: get().webSearch,
      signal: controller.signal,
      onUpdate: (message) => {
        place({ ...message, id: first.id, parts: [...plan.parts, ...message.parts], meta: { ...message.meta, inherited: kept }, fork: plan.fork }, plan.prefix);
      },
    });
    const turnModel = result.replacesLast ? [...plan.prefix.slice(0, -1), ...result.responseMessages] : [...plan.prefix, ...result.responseMessages];
    const done = place({ ...result.message, id: first.id, parts: [...plan.parts, ...result.message.parts], meta: { ...result.message.meta, inherited: kept }, fork: plan.fork }, turnModel);
    endRun(sessionId);
    if (done) void persist(done);
  },

  showBranch: (messageId, to) => {
    const { session, streaming } = get();
    if (streaming) return;
    const index = session.messages.findIndex((m) => m.id === messageId);
    if (index < 0) return;
    const next = switchBranch(session.messages, session.modelMessages, index, to);
    set({ session: { ...session, ...next } });
    void persist(get().session);
  },

  newChat: () => {
    leaveCurrent();
    set({ replaying: false, controller: undefined });
    // In the current chat's workspace.
    set({ session: freshSession(get().workspace().id), view: "chat", streaming: false, previewId: undefined });
  },

  newChatIn: async (workspaceId) => {
    if (get().config.activeWorkspaceId !== workspaceId) await get().setActiveWorkspace(workspaceId);
    leaveCurrent();
    set({ replaying: false, view: "chat", streaming: false, controller: undefined, previewId: undefined, session: freshSession(workspaceId) });
  },

  createWorkspace: async (name) => {
    const { config } = get();
    const current = get().workspace();
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "workspace";
    let id = base;
    for (let n = 2; config.workspaces.some((w) => w.id === id); n++) id = `${base}-${n}`;
    const workspace = {
      id,
      name,
      ...(current.llmId ? { llmId: current.llmId } : {}),
      ...(current.agentId ? { agentId: current.agentId } : {}),
      mcpServerIds: [...current.mcpServerIds],
      skillIds: [...current.skillIds],
    };
    if (!(await get().saveConfig({ ...config, workspaces: [...config.workspaces, workspace] }, `Created ${name}`))) return;
    await get().newChatIn(id);
  },

  openSession: async (id) => {
    if (get().session.id === id) return set({ view: "chat" });
    leaveCurrent();
    // A chat whose reply is still running: show it live.
    const live = parked.get(id);
    if (live) {
      parked.delete(id);
      set({ view: "chat", streaming: true, controller: runs.get(id), previewId: undefined, session: live });
      return;
    }
    try {
      const { session } = await api<{ session: any }>(`/api/sessions/${id}`);
      set({
        view: "chat",
        streaming: false,
        controller: undefined,
        previewId: undefined,
        session: {
          id: session.id,
          title: session.title,
          workspaceId: session.workspaceId,
          createdAt: session.createdAt,
          messages: session.data?.messages ?? [],
          modelMessages: session.data?.modelMessages ?? [],
        },
      });
      // A chat from another workspace: make sure its MCP servers are up.
      for (const sid of get().workspace().mcpServerIds) if ((get().mcp[sid]?.status ?? "idle") === "idle") void get().connectServer(sid);
    } catch (error: any) {
      get().toast(error?.message ?? "Could not open chat", "error");
    }
  },

  deleteSession: async (id) => {
    runs.get(id)?.abort();
    parked.delete(id);
    await api(`/api/sessions/${id}`, { method: "DELETE" });
    if (get().session.id === id) get().newChat();
    await get().loadSessions();
  },

  replay: async (id, options) => {
    leaveCurrent();
    let full: Session;
    try {
      const { session } = await api<{ session: any }>(`/api/sessions/${id}`);
      full = {
        id: session.id,
        title: session.title,
        workspaceId: session.workspaceId,
        createdAt: session.createdAt,
        messages: session.data?.messages ?? [],
        modelMessages: session.data?.modelMessages ?? [],
      };
    } catch (error: any) {
      get().toast(error?.message ?? "Could not open chat", "error");
      return;
    }
    const speed = options?.speed ?? 1;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms / speed));
    const alive = () => get().replaying && get().session.id === full.id;
    set({ view: "chat", replaying: true, streaming: true, session: { ...full, messages: [] } });
    const push = (m: UiMessage) => set((s) => ({ session: { ...s.session, messages: [...s.session.messages, m] } }));
    const replaceLast = (m: UiMessage) => set((s) => ({ session: { ...s.session, messages: [...s.session.messages.slice(0, -1), m] } }));
    for (const message of full.messages) {
      if (!alive()) break;
      if (message.role === "user") {
        await sleep(500);
        push(message);
        await sleep(400);
        continue;
      }
      const shown: UiMessage = { ...message, parts: [], meta: {} };
      push(shown);
      await sleep(350);
      for (const part of message.parts) {
        if (!alive()) break;
        if (part.type === "text" || part.type === "reasoning") {
          const step = Math.max(3, Math.ceil(part.text.length / 120));
          for (let i = step; i < part.text.length + step && alive(); i += step) {
            shown.parts = [...shown.parts.filter((_, idx) => idx < shown.parts.length - (i === step ? 0 : 1)), { ...part, text: part.text.slice(0, i) }];
            replaceLast({ ...shown });
            await sleep(16);
          }
        } else if (part.type === "tool") {
          shown.parts = [...shown.parts, { ...part, status: "running", output: undefined, ui: undefined, durationMs: undefined }];
          replaceLast({ ...shown });
          await sleep(Math.min(Math.max(part.durationMs ?? 600, 400), 1500));
          shown.parts = [...shown.parts.slice(0, -1), part];
          replaceLast({ ...shown });
          await sleep(250);
        } else {
          shown.parts = [...shown.parts, part];
          replaceLast({ ...shown });
        }
      }
      replaceLast(message);
    }
    if (get().session.id === full.id) set({ session: full });
    set({ replaying: false, streaming: false });
  },

  exportSession: async (id) => {
    try {
      const { session } = await api<{ session: any }>(`/api/sessions/${id}`);
      const file = { format: "moka-session", version: 1, exportedAt: new Date().toISOString(), session };
      const blob = new Blob([JSON.stringify(file, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `moka-chat-${String(session.title ?? "chat").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40) || "chat"}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } catch (error: any) {
      get().toast(error?.message ?? "Could not export chat", "error");
    }
  },

  importSession: async (file) => {
    try {
      const parsed = JSON.parse(await file.text());
      const session = parsed?.format === "moka-session" ? parsed.session : parsed;
      if (!Array.isArray(session?.data?.messages)) throw new Error("Not a Moka chat export");
      const id = uid("s");
      await api(`/api/sessions/${id}`, {
        method: "PUT",
        body: { ...session, id, title: session.title ?? file.name, createdAt: session.createdAt ?? Date.now(), messageCount: session.data.messages.length },
      });
      await get().loadSessions();
      await get().openSession(id);
      get().toast("Chat imported. Use ▶ in the sidebar to replay it.", "success");
    } catch (error: any) {
      get().toast(error?.message ?? "Could not import chat", "error");
    }
  },

  loadSessions: async () => {
    try {
      const { sessions } = await api<{ sessions: SessionSummary[] }>("/api/sessions");
      set({ sessions });
    } catch {
      // non-fatal
    }
  },

  openSettings: (tab) => set({ settingsOpen: true, settingsTab: tab ?? get().settingsTab }),
  securityVersion: 0,
  bumpSecurity: () => set({ securityVersion: get().securityVersion + 1 }),
  openServer: (serverId) => set({ settingsOpen: true, settingsTab: "mcp", settingsServerId: serverId }),

  toggleTheme: () => {
    const theme = get().theme === "dark" ? "light" : "dark";
    document.documentElement.classList.toggle("dark", theme === "dark");
    try {
      localStorage.setItem("moka.theme", theme);
    } catch {
      // ignore
    }
    set({ theme });
  },

  inspect: (eventId) => {
    if (inspectorWindowOpen()) showInInspectorWindow(eventId);
    else set({ inspectorOpen: true, selectedEventId: eventId });
  },
  clearEvents: async () => {
    await api("/api/events", { method: "DELETE" }).catch(() => {});
    set({ events: [], selectedEventId: undefined });
  },

  toast: (message, kind = "info") => {
    const id = uid("t");
    set((s) => ({ toasts: [...s.toasts, { id, message, kind }] }));
    setTimeout(() => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), kind === "error" ? 6000 : 3000);
  },
}));

function emptyState(id: string, config: MokaConfig): McpServerState {
  const name = config.mcpServers.find((s) => s.id === id)?.name ?? id;
  return { id, name, status: "idle", tools: [], prompts: [], resources: [], resourceTemplates: [], subscriptions: [], stderr: [] };
}

async function persist(session: Session) {
  if (session.messages.length === 0) return;
  try {
    await api(`/api/sessions/${session.id}`, {
      method: "PUT",
      body: {
        id: session.id,
        title: session.title,
        workspaceId: session.workspaceId,
        createdAt: session.createdAt,
        messageCount: session.messages.length,
        data: { messages: session.messages, modelMessages: session.modelMessages },
      },
    });
    await useStore.getState().loadSessions();
  } catch {
    // non-fatal
  }
}

/** Text + attachments → AI SDK user content parts. */
function toModelContent(text: string, attachments: Attachment[]): unknown[] {
  const parts: unknown[] = [];
  for (const a of attachments) {
    if (a.kind === "image" && a.dataUrl) parts.push({ type: "image", image: a.dataUrl, mediaType: a.mediaType });
    // The text read from a PDF or Word file rides along, for models that can't take the file (see adaptAttachments in core).
    else if (a.kind === "file" && a.dataUrl) parts.push({ type: "file", data: a.dataUrl, mediaType: a.mediaType, filename: a.name, ...(a.text ? { providerOptions: { moka: { text: a.text } } } : {}) });
    else if (a.kind === "resource") parts.push({ type: "text", text: `<resource uri="${a.uri}" server="${a.serverId}">\n${a.text ?? ""}\n</resource>` });
    else parts.push({ type: "text", text: `<file name="${a.name}">\n${a.text ?? ""}\n</file>` });
  }
  if (text) parts.push({ type: "text", text });
  return parts;
}
