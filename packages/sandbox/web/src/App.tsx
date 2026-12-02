import { KeyRound } from "lucide-react";
import { useEffect, useState } from "react";
import { setToken } from "./api";
import { BudgetDialog } from "./components/Budget";
import { ChatView } from "./components/Chat";
import { CompareView } from "./components/Compare";
import { Inspector } from "./components/Inspector";
import { AgentGraph } from "./components/AgentGraph";
import { InteractionCenter } from "./components/Interactions";
import { CommandPalette, ExportDialog, Sidebar, Toasts, TopBar } from "./components/Shell";
import { TestsView } from "./components/Tests";
import { ToolRunner } from "./components/ToolRunner";
import { PreviewPane } from "./components/Preview";
import { ProxyView } from "./components/ProxyView";
import { StudioView } from "./components/Studio";
import { Button, Input, Spinner, cn, isPhone as isPhoneNow, useIsPhone, useMediaQuery } from "./components/ui";
import { dockInspector, isInspectorPopout, onInspectorDock, onInspectorSelect } from "./popout";
import { Settings } from "./settings/Settings";
import { useStore } from "./store";

export function App() {
  const ready = useStore((s) => s.ready);
  const authError = useStore((s) => s.authError);
  const fatal = useStore((s) => s.fatal);
  const init = useStore((s) => s.init);
  const view = useStore((s) => s.view);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const inspectorOpen = useStore((s) => s.inspectorOpen);
  const presenter = useStore((s) => s.presenter);
  const graphPinned = useStore((s) => s.graphPinned);
  const hasAgent = useStore((s) => Boolean(s.workspace()?.agentId && s.config.agents.some((a) => a.id === s.workspace()?.agentId)));
  // The preview pane gives way before the chat gets too narrow to read.
  const previewing = useStore((s) => !!s.previewId) && view === "chat" && !presenter;
  const set = useStore((s) => s.set);
  const phone = useIsPhone();
  // Tablets and small laptops: beside the chat, the inspector would leave it too narrow to read.
  const narrow = useMediaQuery("(max-width: 1279px)");
  const sessionId = useStore((s) => s.session.id);

  useEffect(() => {
    void init();
  }, [init]);

  // On a phone the sidebar covers the chat: opening a chat closes it.
  useEffect(() => {
    if (isPhoneNow()) useStore.getState().set({ sidebarOpen: false });
  }, [sessionId]);

  // The inspector window docked (its Dock button, or it was closed): show the side panel again.
  useEffect(() => {
    if (isInspectorPopout) return;
    return onInspectorDock((selectedEventId) => useStore.getState().set({ inspectorOpen: true, ...(selectedEventId ? { selectedEventId } : {}) }));
  }, []);

  // Names of proxied servers for the inspector (the Proxy tab refreshes more often).
  const loadProxy = useStore((s) => s.loadProxy);
  useEffect(() => {
    void loadProxy();
    const timer = setInterval(() => void loadProxy(), 10_000);
    return () => clearInterval(timer);
  }, [loadProxy]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const s = useStore.getState();
      const key = e.key.toLowerCase();
      if (key === "k") {
        e.preventDefault();
        set({ paletteOpen: !s.paletteOpen });
      } else if (key === "j") {
        e.preventDefault();
        s.newChat();
      } else if (key === "b") {
        e.preventDefault();
        set({ sidebarOpen: !s.sidebarOpen });
      } else if (key === "i") {
        e.preventDefault();
        set({ inspectorOpen: !s.inspectorOpen });
      } else if (key === ".") {
        e.preventDefault();
        set({ presenter: !s.presenter });
      } else if (key === ",") {
        e.preventDefault();
        s.openSettings();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [set]);

  if (authError) return <TokenGate />;
  if (fatal) {
    return (
      <Center>
        <p className="text-sm font-medium text-err">Could not reach the Moka server</p>
        <p className="mt-1 text-[13px] text-muted">{fatal}</p>
        <Button className="mt-4" variant="outline" onClick={() => location.reload()}>
          Retry
        </Button>
      </Center>
    );
  }
  if (!ready) {
    return (
      <Center>
        <Spinner className="h-5 w-5 text-accent" />
      </Center>
    );
  }

  if (isInspectorPopout) return <InspectorWindow />;

  return (
    <div className={cn("flex h-full flex-col overflow-hidden", presenter && "presenter")}>
      <TopBar />
      <div className="relative flex min-h-0 flex-1">
        {sidebarOpen && !presenter && view === "chat" &&
          (phone ? (
            // A drawer over the chat; tap outside to close it.
            <>
              <button aria-label="Close sidebar" className="absolute inset-0 z-30 bg-black/30" onClick={() => set({ sidebarOpen: false })} />
              <div className="absolute inset-y-0 left-0 z-40 flex w-[min(20rem,85vw)] bg-panel shadow-soft [&>aside]:w-full">
                <Sidebar />
              </div>
            </>
          ) : (
            <Sidebar />
          ))}
        <main className={cn("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-bg", previewing && "md:min-w-[440px]")}>
          {view === "chat" && <ChatView />}
          {view === "compare" && <CompareView />}
          {view === "tools" && <ToolRunner />}
          {view === "tests" && <TestsView />}
          {view === "studio" && <StudioView />}
          {view === "proxy" && <ProxyView />}
        </main>
        {previewing && <PreviewPane />}
        {/* An agent's graph, pinned next to the chat. */}
        {graphPinned && hasAgent && view === "chat" && !presenter && (
          <aside className="hidden w-[340px] shrink-0 border-l border-line bg-panel/40 lg:block">
            <AgentGraph pinned />
          </aside>
        )}
        {/* The Proxy tab shows its own, wider detail pane. */}
        {inspectorOpen && !presenter && view !== "proxy" && (
          // Beside the page; on a phone, over it (the top bar's inspector button closes it).
          <aside
            className={
              phone
                ? "absolute inset-0 z-40 flex flex-col bg-panel"
                : narrow
                  ? "absolute inset-y-0 right-0 z-30 flex w-[380px] max-w-full flex-col border-l border-line bg-panel shadow-soft"
                  : "w-[380px] shrink-0 border-l border-line bg-panel/60"
            }
          >
            <Inspector />
          </aside>
        )}
      </div>
      <Settings />
      <ExportDialog />
      <BudgetDialog />
      <CommandPalette />
      <InteractionCenter />
      <Toasts />
    </div>
  );
}

function Center({ children }: { children: React.ReactNode }) {
  return <div className="flex h-full flex-col items-center justify-center p-6 text-center">{children}</div>;
}

function TokenGate() {
  const [value, setValue] = useState("");
  return (
    <Center>
      <div className="w-full max-w-sm rounded-2xl border border-line bg-panel p-6 text-left shadow-soft">
        <img src="/favicon.svg" alt="" className="mb-4 h-10 w-10 rounded-xl" />
        <h1 className="text-[15px] font-semibold">Access token required</h1>
        <p className="mt-1 text-[13px] text-muted">Open the link printed in your terminal, or paste the token below.</p>
        <form
          className="mt-4 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setToken(value.trim());
            location.reload();
          }}
        >
          <Input mono value={value} onChange={(e) => setValue(e.target.value)} placeholder="token" autoFocus />
          <Button variant="primary" icon={<KeyRound className="h-4 w-4" />} disabled={!value.trim()}>
            Unlock
          </Button>
        </form>
      </div>
    </Center>
  );
}

/** The inspector alone, in its own window (opened from the inspector's ⧉ button). */
function InspectorWindow() {
  const set = useStore((s) => s.set);
  useEffect(() => {
    document.title = "Inspector · Moka";
    // Closing this window puts the inspector back in the main one.
    const onClose = () => dockInspector(useStore.getState().selectedEventId, false);
    window.addEventListener("pagehide", onClose);
    const stop = onInspectorSelect((selectedEventId) => set({ selectedEventId }));
    return () => {
      window.removeEventListener("pagehide", onClose);
      stop();
    };
  }, [set]);
  return (
    <div className="flex h-full flex-col overflow-hidden bg-panel">
      <Inspector />
      <Toasts />
    </div>
  );
}
