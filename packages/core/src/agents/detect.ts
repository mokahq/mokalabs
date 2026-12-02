import { randomUUID } from "node:crypto";
import type { AgentConfig, AgentProtocol } from "../config.js";

/**
 * Paste a URL, get an agent: works out what kind of agent server it is by
 * asking it, in this order — LangGraph (`/info` + `/assistants/search`),
 * Mastra (`/api/agents`, connected over its A2A), Hermes (`/v1/capabilities`),
 * A2A (an agent card), AG-UI (a test run that answers with an event stream),
 * then an OpenAI-style `/models`.
 */

export interface DetectedAgent {
  protocol: AgentProtocol;
  name: string;
  url: string;
  /** What gave it away, for the UI. */
  evidence: string;
  assistants?: Array<{ assistant_id: string; graph_id: string; name?: string }>;
}

type Fetch = typeof fetch;

async function getJson(fetcher: Fetch, url: string, init: RequestInit = {}): Promise<any | undefined> {
  try {
    const res = await fetcher(url, { ...init, headers: { accept: "application/json", ...(init.headers ?? {}) }, signal: AbortSignal.timeout(4_000) });
    if (!res.ok) return undefined;
    return await res.json();
  } catch {
    return undefined;
  }
}

export async function detectAgent(rawUrl: string, options: { headers?: Record<string, string>; fetcher?: Fetch } = {}): Promise<DetectedAgent> {
  const fetcher = options.fetcher ?? fetch;
  const headers = options.headers ?? {};
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new Error("That isn't a URL. Paste the agent's address, e.g. http://127.0.0.1:2024");
  }
  const base = url.href.replace(/\/+$/, "");
  const origin = url.origin;

  // LangGraph Agent Server (`langgraph dev`, LangGraph Platform).
  const info = await getJson(fetcher, `${base}/info`, { headers });
  if (info && typeof info === "object") {
    const assistants = await getJson(fetcher, `${base}/assistants/search`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ limit: 100 }) });
    if (Array.isArray(assistants)) {
      const first = assistants[0];
      return { protocol: "langgraph", name: first?.graph_id ? `${first.graph_id} (LangGraph)` : "LangGraph agent", url: base, evidence: `LangGraph server with ${assistants.length} graph${assistants.length === 1 ? "" : "s"}`, assistants };
    }
  }

  // A Mastra server (`mastra dev`, port 4111): its agents over Mastra's built-in A2A.
  const mastraBase = /\/api$/.test(base) ? base.slice(0, -4) : origin;
  const mastra = await getJson(fetcher, `${mastraBase}/api/agents`, { headers });
  if (mastra && typeof mastra === "object" && !Array.isArray(mastra)) {
    const agents = Object.entries(mastra as Record<string, any>).filter(([, a]) => a && typeof a === "object" && (a.instructions !== undefined || a.tools !== undefined || a.name));
    if (agents.length) {
      const [id, first] = agents[0]!;
      const others = agents.slice(1).map(([key]) => key);
      return {
        protocol: "a2a",
        name: `${first.name ?? id} (Mastra)`,
        url: `${mastraBase}/api/.well-known/${encodeURIComponent(id)}/agent-card.json`,
        evidence: `Mastra server with ${agents.length} agent${agents.length === 1 ? "" : "s"}; connected ${id} over A2A${others.length ? ` (also: ${others.join(", ")}: add each with /api/.well-known/<id>/agent-card.json)` : ""}`,
      };
    }
  }

  // Hermes Agent's API server.
  const caps = await getJson(fetcher, `${origin}/v1/capabilities`, { headers });
  if (caps && (caps.platform === "hermes-agent" || String(caps.object ?? "").startsWith("hermes."))) {
    return { protocol: "hermes", name: "Hermes", url: origin, evidence: "Hermes Agent API server" };
  }

  // A2A: the URL is a card, or the server publishes one.
  const cardUrl = /\.json($|\?)/.test(base) ? base : `${origin}/.well-known/agent-card.json`;
  const card = await getJson(fetcher, cardUrl, { headers });
  if (card && typeof card === "object" && (card.skills || card.capabilities || card.protocolVersion)) {
    return { protocol: "a2a", name: card.name ?? "A2A agent", url: cardUrl, evidence: `A2A agent card${card.name ? ` for ${card.name}` : ""}` };
  }

  // AG-UI: a run endpoint answers RunAgentInput with an event stream.
  try {
    const res = await fetcher(base, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({ threadId: randomUUID(), runId: randomUUID(), state: {}, messages: [], tools: [], context: [], forwardedProps: {} }),
      signal: AbortSignal.timeout(6_000),
    });
    const type = res.headers.get("content-type") ?? "";
    await res.body?.cancel().catch(() => undefined);
    if (res.ok && type.includes("text/event-stream")) return { protocol: "ag-ui", name: "AG-UI agent", url: base, evidence: "AG-UI run endpoint (event stream)" };
  } catch {
    // not AG-UI
  }

  // An agent that looks like a model: OpenAI-style /models.
  for (const candidate of [`${base}/models`, `${base}/v1/models`]) {
    const models = await getJson(fetcher, candidate, { headers });
    if (Array.isArray(models?.data)) return { protocol: "openai-agent", name: "OpenAI-compatible agent", url: candidate.replace(/\/models$/, ""), evidence: `OpenAI-style API (${models.data.length} model${models.data.length === 1 ? "" : "s"})` };
  }

  throw new Error(`Moka couldn't tell what's at ${base}. Check the agent is running, or add it by hand and pick its protocol.`);
}

/** A config entry for a detected agent. */
export function agentFromDetection(found: DetectedAgent, id: string): AgentConfig {
  return {
    id,
    name: found.name,
    protocol: found.protocol,
    url: found.url,
    ...(found.protocol === "ag-ui" ? { shareTools: true } : {}),
    ...(found.protocol === "langgraph" && found.assistants?.[0] ? { assistantId: found.assistants[0].assistant_id } : {}),
  };
}
