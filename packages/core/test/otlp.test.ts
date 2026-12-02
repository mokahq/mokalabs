import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { decodeOtlp, EventBus, TraceReceiver } from "../src/index.js";

// Payloads recorded from the official OpenTelemetry JS exporters (exporter-trace-otlp-proto and -http):
// an agent with a GenAI chat span, a failed tool span and an OpenInference LLM span, each exported as it ended.
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "otlp");
const fixture = (name: string) => new Uint8Array(readFileSync(path.join(dir, name)));

describe("OTLP decoding", () => {
  it("reads protobuf and JSON the same way", () => {
    for (let i = 0; i < 4; i++) {
      const fromProto = decodeOtlp(fixture(`otlp-trace-${i}.bin`), "application/x-protobuf");
      const fromJson = decodeOtlp(fixture(`otlp-trace-${i}.json`), "application/json");
      expect(fromProto).toHaveLength(1);
      // Same span from both encodings, apart from the trace ids (two separate runs).
      const strip = (s: any) => ({ ...s, traceId: undefined, spanId: undefined, parentSpanId: s.parentSpanId ? "p" : undefined, startMs: undefined, endMs: undefined });
      expect(strip(fromProto[0])).toEqual(strip(fromJson[0]));
    }
    const [chat] = decodeOtlp(fixture("otlp-trace-0.bin"), "application/x-protobuf");
    expect(chat).toMatchObject({ name: "chat gpt-5.1", resource: { "service.name": "trip-agent" }, scope: "moka-fixture" });
    expect(chat!.attributes).toMatchObject({ "gen_ai.usage.input_tokens": 812, "gen_ai.response.finish_reasons": ["tool_calls"] });
    expect(chat!.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(chat!.endMs).toBeGreaterThanOrEqual(chat!.startMs);
    const [tool] = decodeOtlp(fixture("otlp-trace-1.bin"), "application/x-protobuf");
    expect(tool!.status).toEqual({ code: 2, message: "Airline API timed out" });
  });

  it("turns spans into inspector events, children under their parent even when the parent comes last", () => {
    const bus = new EventBus();
    const receiver = new TraceReceiver(bus);
    for (let i = 0; i < 4; i++) receiver.ingest(decodeOtlp(fixture(`otlp-trace-${i}.bin`), "application/x-protobuf"));
    const events = bus.history();
    const byTitle = (t: string) => events.find((e) => e.title === t)!;
    expect(byTitle("Trace · trip-agent")).toMatchObject({ kind: "run.start", data: { source: "otlp", service: "trip-agent" } });
    const agent = byTitle("Agent · travel_agent");
    const request = byTitle("→ gpt-5.1 · trip-agent");
    expect(request.parentId).toBe(agent.id);
    expect(request.data).toMatchObject({ model: "gpt-5.1", provider: "openai", system: "You are a travel agent.", messages: [{ role: "user", content: [{ type: "text", text: "Find a flight SFO to JFK on Dec 4" }] }] });
    expect(byTitle("← gpt-5.1 · 849 tok").data).toMatchObject({ usage: { inputTokens: 812, outputTokens: 37, totalTokens: 849 }, output: { toolCalls: [{ name: "search_flights", input: { from: "SFO", to: "JFK" } }] } });
    expect(byTitle("trip-agent › search_flights")).toMatchObject({ kind: "tool.call", parentId: agent.id, data: { id: "call-7", input: { from: "SFO", to: "JFK" } } });
    expect(byTitle("search_flights ✗")).toMatchObject({ kind: "tool.error", level: "error", data: { error: "Airline API timed out" } });
    // OpenInference: flattened messages and token counts.
    expect(byTitle("→ gpt-4o-mini · trip-agent").data).toMatchObject({ messages: [{ role: "system", content: "Be brief." }, { role: "user", content: "Summarize the options" }] });
    expect(byTitle("← gpt-4o-mini · 135 tok").data).toMatchObject({ output: { text: "Three flights, cheapest $189." } });
    expect(events.at(-1)).toMatchObject({ kind: "run.finish", title: "Trace finished · trip-agent" });
  });

  it("shows children whose parent never arrives", () => {
    const bus = new EventBus();
    const receiver = new TraceReceiver(bus);
    receiver.ingest(decodeOtlp(fixture("otlp-trace-1.json"), "application/json"));
    expect(bus.history().some((e) => e.kind === "tool.call")).toBe(false);
    receiver.flush();
    expect(bus.history().find((e) => e.kind === "tool.call")?.parentId).toBeUndefined();
  });
});
