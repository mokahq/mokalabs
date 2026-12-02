/**
 * A Mastra travel agent for Moka: a flight search tool, a booking that needs your
 * approval (requireApproval), and a hotel sub-agent. Moka reaches it over
 * Mastra's built-in A2A, or over AG-UI through the route below.
 */
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { Agent } from "@mastra/core/agent";
import { Mastra } from "@mastra/core/mastra";
import { createTool } from "@mastra/core/tools";
import { EventEncoder } from "@ag-ui/encoder";
import { MastraAgent } from "@ag-ui/mastra";
import { registerApiRoute } from "@mastra/core/server";
import { z } from "zod";

// A scripted model (scripted-model.mjs) by default, so this runs without an API key.
// Set MODEL to use a real one through Mastra's model router, e.g. MODEL=openai/gpt-5-mini (with OPENAI_API_KEY).
const model = process.env.MODEL ?? createOpenAICompatible({ name: "scripted", baseURL: process.env.MODEL_URL ?? "http://127.0.0.1:4723/v1", apiKey: "none" }).chatModel("scripted");

const searchFlights = createTool({
  id: "search_flights",
  description: "Find flights for a route like 'SFO-JFK'.",
  inputSchema: z.object({ route: z.string() }),
  execute: async () => ({ flights: [{ flight: "UA 1534", departs: "08:05", price: 289 }, { flight: "B6 416", departs: "09:30", price: 259 }] }),
});

const bookFlight = createTool({
  id: "book_flight",
  description: "Book a flight by its number, e.g. 'B6 416'.",
  inputSchema: z.object({ flight: z.string() }),
  requireApproval: true,
  execute: async ({ flight }) => ({ status: "booked", flight, confirmation: "MKA7Q2" }),
});

const findHotels = createTool({
  id: "find_hotels",
  description: "Find hotels in a city.",
  inputSchema: z.object({ city: z.string() }),
  execute: async () => ({ hotels: [{ name: "The Jane", price: 189 }, { name: "Arlo SoHo", price: 229 }] }),
});

export const hotelAgent = new Agent({ id: "hotelAgent", name: "Hotel agent", description: "Finds hotels.", instructions: "You find hotels with find_hotels.", model, tools: { find_hotels: findHotels } });

export const travelAgent = new Agent({
  id: "travelAgent",
  name: "Travel agent",
  description: "Plans trips: finds and books flights, and asks the hotel agent about hotels.",
  instructions: "You plan trips. Search flights, book the best one, and ask hotelAgent for hotels.",
  model,
  tools: { search_flights: searchFlights, book_flight: bookFlight },
  agents: { hotelAgent },
});

/** Each agent over AG-UI at POST /agui/:agentId (the AG-UI client in @ag-ui/mastra, streamed as SSE). */
const agui = registerApiRoute("/agui/:agentId", {
  method: "POST",
  handler: async (c) => {
    const mastra = c.get("mastra");
    const agentId = c.req.param("agentId");
    const input = await c.req.json();
    const agent = new MastraAgent({ agentId, agent: mastra.getAgent(agentId), resourceId: "moka", streamServerToolCalls: true });
    const encoder = new EventEncoder();
    const bytes = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        agent.run(input).subscribe({
          next: (event) => controller.enqueue(bytes.encode(encoder.encode(event))),
          error: (error) => {
            controller.enqueue(bytes.encode(encoder.encode({ type: "RUN_ERROR", message: String(error?.message ?? error) } as any)));
            controller.close();
          },
          complete: () => controller.close(),
        });
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
  },
});

export const mastra = new Mastra({ agents: { travelAgent, hotelAgent }, server: { apiRoutes: [agui] } });
