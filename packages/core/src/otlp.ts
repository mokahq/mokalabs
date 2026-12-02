import { gunzipSync, inflateSync } from "node:zlib";
import { runForTrace } from "./agents/trace-context.js";
import type { EventBus } from "./events.js";

/**
 * OpenTelemetry traces from any agent (OTLP/HTTP, JSON or protobuf). Point an
 * agent's exporter at Moka and its runs show in the inspector: model calls
 * with their messages and tokens, tool calls, agent and workflow steps.
 * Both conventions are read: OpenTelemetry GenAI (`gen_ai.*`) and
 * OpenInference (`openinference.span.kind`, `llm.*`, `tool.*`). Spans of a
 * trace Moka started (it sends `traceparent` to agents) land under that run.
 */

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind?: number;
  startMs: number;
  endMs: number;
  attributes: Record<string, unknown>;
  events: Array<{ name: string; timeMs: number; attributes: Record<string, unknown> }>;
  status?: { code?: number; message?: string };
  resource: Record<string, unknown>;
  scope?: string;
}

/* ------------------------------------------------------------------ protobuf */

/** A minimal protobuf wire-format reader for the OTLP trace messages. */
class Reader {
  pos = 0;
  constructor(private readonly buf: Uint8Array) {}
  get done() {
    return this.pos >= this.buf.length;
  }
  varint(): number {
    let result = 0;
    let shift = 0;
    let byte: number;
    do {
      byte = this.buf[this.pos++]!;
      result += (byte & 0x7f) * 2 ** shift;
      shift += 7;
    } while (byte & 0x80 && this.pos < this.buf.length);
    return result;
  }
  fixed64(): number {
    const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8);
    this.pos += 8;
    return view.getUint32(4, true) * 2 ** 32 + view.getUint32(0, true);
  }
  fixed32(): number {
    const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 4);
    this.pos += 4;
    return view.getUint32(0, true);
  }
  double(): number {
    const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8);
    this.pos += 8;
    return view.getFloat64(0, true);
  }
  bytes(): Uint8Array {
    const length = this.varint();
    const out = this.buf.subarray(this.pos, this.pos + length);
    this.pos += length;
    return out;
  }
  string(): string {
    return new TextDecoder().decode(this.bytes());
  }
  /** Read each field of a message: `onField(field, wireType)`, which must consume the value (or return false to skip it). */
  fields(onField: (field: number, wire: number) => boolean | void): void {
    while (!this.done) {
      const key = this.varint();
      const field = Math.floor(key / 8);
      const wire = key & 7;
      const start = this.pos;
      if (onField(field, wire) === false || this.pos === start) this.skip(wire);
    }
  }
  skip(wire: number): void {
    if (wire === 0) this.varint();
    else if (wire === 1) this.pos += 8;
    else if (wire === 2) this.pos += this.varint();
    else if (wire === 5) this.pos += 4;
    else throw new Error(`Unsupported protobuf wire type ${wire}`);
  }
}

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

function anyValue(r: Reader): unknown {
  let value: unknown;
  r.fields((field, wire) => {
    if (field === 1 && wire === 2) value = r.string();
    else if (field === 2 && wire === 0) value = r.varint() !== 0;
    else if (field === 3 && wire === 0) value = r.varint();
    else if (field === 4 && wire === 1) value = r.double();
    else if (field === 5 && wire === 2) {
      const items: unknown[] = [];
      const list = new Reader(r.bytes());
      list.fields((f, w) => (f === 1 && w === 2 ? void items.push(anyValue(new Reader(list.bytes()))) : false));
      value = items;
    } else if (field === 6 && wire === 2) value = keyValues(new Reader(r.bytes()), 1);
    else if (field === 7 && wire === 2) value = hex(r.bytes());
    else return false;
  });
  return value;
}

/** Repeated KeyValue at `field` → an object. */
function keyValues(r: Reader, field: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  r.fields((f, w) => {
    if (f !== field || w !== 2) return false;
    const kv = new Reader(r.bytes());
    let key = "";
    let value: unknown;
    kv.fields((kf, kw) => {
      if (kf === 1 && kw === 2) key = kv.string();
      else if (kf === 2 && kw === 2) value = anyValue(new Reader(kv.bytes()));
      else return false;
    });
    if (key) out[key] = value;
  });
  return out;
}

function decodeSpan(r: Reader, resource: Record<string, unknown>, scope?: string): OtlpSpan {
  const span: OtlpSpan = { traceId: "", spanId: "", name: "", startMs: 0, endMs: 0, attributes: {}, events: [], resource, ...(scope ? { scope } : {}) };
  r.fields((field, wire) => {
    if (field === 1 && wire === 2) span.traceId = hex(r.bytes());
    else if (field === 2 && wire === 2) span.spanId = hex(r.bytes());
    else if (field === 4 && wire === 2) {
      const parent = hex(r.bytes());
      if (parent) span.parentSpanId = parent;
    } else if (field === 5 && wire === 2) span.name = r.string();
    else if (field === 6 && wire === 0) span.kind = r.varint();
    else if (field === 7 && wire === 1) span.startMs = r.fixed64() / 1e6;
    else if (field === 8 && wire === 1) span.endMs = r.fixed64() / 1e6;
    else if (field === 9 && wire === 2) {
      const kv = new Reader(r.bytes());
      let key = "";
      let value: unknown;
      kv.fields((kf, kw) => {
        if (kf === 1 && kw === 2) key = kv.string();
        else if (kf === 2 && kw === 2) value = anyValue(new Reader(kv.bytes()));
        else return false;
      });
      if (key) span.attributes[key] = value;
    } else if (field === 11 && wire === 2) {
      const ev = new Reader(r.bytes());
      const event = { name: "", timeMs: 0, attributes: {} as Record<string, unknown> };
      ev.fields((ef, ew) => {
        if (ef === 1 && ew === 1) event.timeMs = ev.fixed64() / 1e6;
        else if (ef === 2 && ew === 2) event.name = ev.string();
        else if (ef === 3 && ew === 2) {
          const kv = new Reader(ev.bytes());
          let key = "";
          let value: unknown;
          kv.fields((kf, kw) => {
            if (kf === 1 && kw === 2) key = kv.string();
            else if (kf === 2 && kw === 2) value = anyValue(new Reader(kv.bytes()));
            else return false;
          });
          if (key) event.attributes[key] = value;
        } else return false;
      });
      span.events.push(event);
    } else if (field === 15 && wire === 2) {
      const st = new Reader(r.bytes());
      const status: { code?: number; message?: string } = {};
      st.fields((sf, sw) => {
        if (sf === 2 && sw === 2) status.message = st.string();
        else if (sf === 3 && sw === 0) status.code = st.varint();
        else return false;
      });
      span.status = status;
    } else return false;
  });
  return span;
}

/** `ExportTraceServiceRequest` (protobuf) → spans. */
export function decodeOtlpProtobuf(buf: Uint8Array): OtlpSpan[] {
  const spans: OtlpSpan[] = [];
  const top = new Reader(buf);
  top.fields((field, wire) => {
    if (field !== 1 || wire !== 2) return false;
    const rs = new Reader(top.bytes());
    let resource: Record<string, unknown> = {};
    const scopes: Uint8Array[] = [];
    rs.fields((f, w) => {
      if (f === 1 && w === 2) resource = keyValues(new Reader(rs.bytes()), 1);
      else if (f === 2 && w === 2) scopes.push(rs.bytes());
      else return false;
    });
    for (const bytes of scopes) {
      const ss = new Reader(bytes);
      let scope: string | undefined;
      const spanBytes: Uint8Array[] = [];
      ss.fields((f, w) => {
        if (f === 1 && w === 2) {
          const sc = new Reader(ss.bytes());
          sc.fields((sf, sw) => (sf === 1 && sw === 2 ? void (scope = sc.string()) : false));
        } else if (f === 2 && w === 2) spanBytes.push(ss.bytes());
        else return false;
      });
      for (const b of spanBytes) spans.push(decodeSpan(new Reader(b), resource, scope));
    }
  });
  return spans;
}

/* ------------------------------------------------------------------ JSON */

function jsonValue(v: any): unknown {
  if (!v || typeof v !== "object") return v;
  if ("stringValue" in v) return v.stringValue;
  if ("boolValue" in v) return v.boolValue;
  if ("intValue" in v) return Number(v.intValue);
  if ("doubleValue" in v) return Number(v.doubleValue);
  if ("arrayValue" in v) return (v.arrayValue?.values ?? []).map(jsonValue);
  if ("kvlistValue" in v) return jsonAttrs(v.kvlistValue?.values);
  if ("bytesValue" in v) return v.bytesValue;
  return undefined;
}

function jsonAttrs(list: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const kv of Array.isArray(list) ? list : []) if (kv?.key) out[kv.key] = jsonValue(kv.value);
  return out;
}

/** OTLP/JSON ids are hex (some exporters send base64): normalise to lowercase hex. */
function jsonId(id: unknown): string {
  const s = String(id ?? "");
  if (/^[0-9a-f]*$/i.test(s)) return s.toLowerCase();
  return Buffer.from(s, "base64").toString("hex");
}

const nanos = (v: unknown) => Number(v ?? 0) / 1e6;

export function parseOtlpJson(body: any): OtlpSpan[] {
  const spans: OtlpSpan[] = [];
  for (const rs of body?.resourceSpans ?? []) {
    const resource = jsonAttrs(rs.resource?.attributes);
    for (const ss of rs.scopeSpans ?? rs.instrumentationLibrarySpans ?? []) {
      const scope = ss.scope?.name ?? ss.instrumentationLibrary?.name;
      for (const s of ss.spans ?? []) {
        const parent = s.parentSpanId ? jsonId(s.parentSpanId) : "";
        spans.push({
          traceId: jsonId(s.traceId),
          spanId: jsonId(s.spanId),
          ...(parent ? { parentSpanId: parent } : {}),
          name: s.name ?? "",
          kind: typeof s.kind === "number" ? s.kind : undefined,
          startMs: nanos(s.startTimeUnixNano),
          endMs: nanos(s.endTimeUnixNano),
          attributes: jsonAttrs(s.attributes),
          events: (s.events ?? []).map((e: any) => ({ name: e.name ?? "", timeMs: nanos(e.timeUnixNano), attributes: jsonAttrs(e.attributes) })),
          ...(s.status ? { status: { code: typeof s.status.code === "number" ? s.status.code : s.status.code === "STATUS_CODE_ERROR" ? 2 : undefined, message: s.status.message } } : {}),
          resource,
          ...(scope ? { scope } : {}),
        });
      }
    }
  }
  return spans;
}

/** Body of `POST …/v1/traces` → spans (JSON or protobuf, gzip/deflate or not). */
export function decodeOtlp(body: Uint8Array, contentType = "", contentEncoding = ""): OtlpSpan[] {
  let bytes = body;
  if (/gzip/i.test(contentEncoding) || (bytes[0] === 0x1f && bytes[1] === 0x8b)) bytes = gunzipSync(bytes);
  else if (/deflate/i.test(contentEncoding)) bytes = inflateSync(bytes);
  if (/json/i.test(contentType) || bytes[0] === 0x7b) return parseOtlpJson(JSON.parse(new TextDecoder().decode(bytes)));
  return decodeOtlpProtobuf(bytes);
}

/* ------------------------------------------------------------------ mapping */

type SpanType = "llm" | "tool" | "agent" | "step";

function spanType(a: Record<string, unknown>): SpanType {
  const op = String(a["gen_ai.operation.name"] ?? "");
  const kind = String(a["openinference.span.kind"] ?? "").toUpperCase();
  if (["chat", "generate_content", "text_completion"].includes(op) || kind === "LLM") return "llm";
  if (op === "execute_tool" || kind === "TOOL") return "tool";
  if (["invoke_agent", "create_agent", "invoke_workflow"].includes(op) || kind === "AGENT") return "agent";
  return "step";
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v.trim() && !Number.isNaN(Number(v)) ? Number(v) : undefined);

/** `prefix.N.suffix` attributes → [{ suffix: value }] (OpenInference flattens lists this way). */
function flattened(a: Record<string, unknown>, prefix: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const [key, value] of Object.entries(a)) {
    if (!key.startsWith(`${prefix}.`)) continue;
    const rest = key.slice(prefix.length + 1);
    const dot = rest.indexOf(".");
    const index = Number(dot < 0 ? rest : rest.slice(0, dot));
    if (!Number.isInteger(index)) continue;
    (out[index] ??= {})[dot < 0 ? "" : rest.slice(dot + 1)] = value;
  }
  return out.filter(Boolean);
}

/** The model call's messages, in Moka's message shape (for the inspector's model-step view). */
function llmMessages(a: Record<string, unknown>): Array<{ role: string; content: unknown }> {
  const gen = parseJson(a["gen_ai.input.messages"]);
  if (Array.isArray(gen)) {
    return gen.map((m: any) => ({
      role: m.role ?? "user",
      content: (m.parts ?? []).map((p: any) =>
        p.type === "text"
          ? { type: "text", text: p.content ?? p.text ?? "" }
          : p.type === "tool_call"
            ? { type: "tool-call", toolName: p.name, input: p.arguments }
            : p.type === "tool_call_response"
              ? { type: "tool-result", toolName: p.name ?? "tool", output: { value: p.response ?? p.result } }
              : { type: "text", text: JSON.stringify(p) },
      ),
    }));
  }
  return flattened(a, "llm.input_messages").map((m) => ({
    role: String(m["message.role"] ?? "user"),
    content: String(m["message.content"] ?? flattened(m as any, "message.contents").map((c) => c["message_content.text"] ?? "").join("") ?? ""),
  }));
}

function llmOutput(a: Record<string, unknown>): { text?: string; toolCalls?: Array<{ name: string; input: unknown }> } {
  const gen = parseJson(a["gen_ai.output.messages"]);
  let text = "";
  const toolCalls: Array<{ name: string; input: unknown }> = [];
  if (Array.isArray(gen)) {
    for (const m of gen as any[])
      for (const p of m.parts ?? []) {
        if (p.type === "text") text += p.content ?? p.text ?? "";
        else if (p.type === "tool_call") toolCalls.push({ name: p.name, input: p.arguments });
      }
  } else {
    for (const m of flattened(a, "llm.output_messages")) {
      text += String(m["message.content"] ?? "");
      const calls = new Map<string, { name: string; input: unknown }>();
      for (const [key, value] of Object.entries(m)) {
        const match = /^message\.tool_calls\.(\d+)\.tool_call\.function\.(name|arguments)$/.exec(key);
        if (!match) continue;
        const call = calls.get(match[1]!) ?? { name: "", input: undefined };
        if (match[2] === "name") call.name = String(value);
        else call.input = parseJson(value);
        calls.set(match[1]!, call);
      }
      toolCalls.push(...calls.values());
    }
    if (!text && typeof a["output.value"] === "string") text = a["output.value"] as string;
  }
  return { ...(text ? { text } : {}), ...(toolCalls.length ? { toolCalls } : {}) };
}

/**
 * Turns spans into inspector events. Keeps which span became which event
 * (to nest children under their parent) and which traces started a run.
 */
export class TraceReceiver {
  private events = new Map<string, string>();
  private traces = new Map<string, string>();
  private readonly max = 10_000;

  constructor(private readonly bus: EventBus) {}

  /** Spans whose parent hasn't arrived yet (exporters often send a span as it ends: children first), by parent span id. */
  private waiting = new Map<string, OtlpSpan[]>();
  private timer?: ReturnType<typeof setTimeout>;

  ingest(spans: OtlpSpan[]): { spans: number } {
    const batch = new Set(spans.map((s) => s.spanId));
    // In start order, a parent in the same batch is emitted before its children.
    for (const span of [...spans].sort((a, b) => a.startMs - b.startMs)) {
      if (span.parentSpanId && !this.events.has(span.parentSpanId) && !batch.has(span.parentSpanId)) {
        this.waiting.set(span.parentSpanId, [...(this.waiting.get(span.parentSpanId) ?? []), span]);
        continue;
      }
      this.emitWithChildren(span);
    }
    if (this.waiting.size && !this.timer) {
      // A parent that never comes (dropped, or from another service): show its children anyway.
      this.timer = setTimeout(() => this.flush(), 2_000);
      this.timer.unref?.();
    }
    if (this.events.size > this.max) for (const key of [...this.events.keys()].slice(0, this.events.size - this.max)) this.events.delete(key);
    return { spans: spans.length };
  }

  /** Emit every span still waiting for its parent, unnested. */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const all = [...this.waiting.values()].flat().sort((a, b) => a.startMs - b.startMs);
    this.waiting.clear();
    for (const span of all) if (!this.events.has(span.spanId)) this.emitWithChildren(span);
  }

  private emitWithChildren(span: OtlpSpan): void {
    this.span(span);
    const children = this.waiting.get(span.spanId);
    if (children) {
      this.waiting.delete(span.spanId);
      for (const child of children.sort((a, b) => a.startMs - b.startMs)) this.emitWithChildren(child);
    }
    // A trace Moka didn't start ends with its root span.
    if (!span.parentSpanId && !runForTrace(span.traceId)) {
      const service = String(span.resource["service.name"] ?? span.name);
      this.bus.emit({ kind: "run.finish", runId: this.runFor(span), ts: span.endMs, durationMs: Math.max(0, Math.round(span.endMs - span.startMs)), title: `Trace finished · ${service}` });
    }
  }

  private runFor(span: OtlpSpan): string {
    const own = runForTrace(span.traceId);
    if (own) return own;
    let runId = this.traces.get(span.traceId);
    if (!runId) {
      runId = `otel_${span.traceId.slice(0, 16)}`;
      this.traces.set(span.traceId, runId);
      const service = String(span.resource["service.name"] ?? "an agent");
      this.bus.emit({ kind: "run.start", runId, ts: span.startMs, title: `Trace · ${service}`, data: { source: "otlp", traceId: span.traceId, service } });
    }
    return runId;
  }

  private span(span: OtlpSpan): void {
    const runId = this.runFor(span);
    const a = span.attributes;
    const parentId = span.parentSpanId ? this.events.get(span.parentSpanId) : undefined;
    const durationMs = Math.max(0, Math.round(span.endMs - span.startMs));
    const error = span.status?.code === 2;
    const service = String(span.resource["service.name"] ?? "");
    const base = { runId, ...(parentId ? { parentId } : {}), level: error ? ("error" as const) : undefined };
    const raw = { source: "otlp", span: { name: span.name, traceId: span.traceId, spanId: span.spanId, service, scope: span.scope, attributes: a, ...(span.status ? { status: span.status } : {}) } };
    switch (spanType(a)) {
      case "llm": {
        const model = String(a["gen_ai.request.model"] ?? a["gen_ai.response.model"] ?? a["llm.model_name"] ?? span.name);
        const inputTokens = num(a["gen_ai.usage.input_tokens"] ?? a["llm.token_count.prompt"]);
        const outputTokens = num(a["gen_ai.usage.output_tokens"] ?? a["llm.token_count.completion"]);
        const totalTokens = num(a["llm.token_count.total"]) ?? (inputTokens !== undefined || outputTokens !== undefined ? (inputTokens ?? 0) + (outputTokens ?? 0) : undefined);
        const system = typeof a["gen_ai.system_instructions"] === "string" ? (a["gen_ai.system_instructions"] as string) : undefined;
        const request = this.bus.emit({ ...base, kind: "llm.request", ts: span.startMs, title: `→ ${model}${service ? ` · ${service}` : ""}`, data: { model, provider: a["gen_ai.provider.name"] ?? a["llm.provider"] ?? a["llm.system"], messages: llmMessages(a), ...(system ? { system } : {}), ...raw } });
        this.events.set(span.spanId, request.id);
        this.bus.emit({
          ...base,
          kind: "llm.response",
          ts: span.endMs,
          durationMs,
          title: `← ${model}${totalTokens !== undefined ? ` · ${totalTokens} tok` : ""}${error ? " · failed" : ""}`,
          data: { usage: { inputTokens, outputTokens, totalTokens }, output: llmOutput(a), finishReason: a["gen_ai.response.finish_reasons"] ?? a["llm.finish_reason"], ...(error ? { error: span.status?.message } : {}), ...raw },
        });
        return;
      }
      case "tool": {
        const tool = String(a["gen_ai.tool.name"] ?? a["tool.name"] ?? span.name);
        const id = String(a["gen_ai.tool.call.id"] ?? a["tool.id"] ?? span.spanId);
        const call = this.bus.emit({ ...base, kind: "tool.call", ts: span.startMs, title: `${service || "agent"} › ${tool}`, data: { id, input: parseJson(a["gen_ai.tool.call.arguments"] ?? a["input.value"]), ...raw } });
        this.events.set(span.spanId, call.id);
        this.bus.emit({ ...base, kind: error ? "tool.error" : "tool.result", ts: span.endMs, durationMs, title: `${tool} ${error ? "✗" : "✓"}`, data: { id, output: parseJson(a["gen_ai.tool.call.result"] ?? a["output.value"]), ...(error ? { error: span.status?.message } : {}), ...raw } });
        return;
      }
      default: {
        const name = String(a["gen_ai.agent.name"] ?? a["agent.name"] ?? a["graph.node.id"] ?? span.name);
        const event = this.bus.emit({ ...base, kind: "agent.event", ts: span.startMs, durationMs, title: `${spanType(a) === "agent" ? "Agent" : "Step"} · ${name}${error ? " · failed" : ""}`, data: { ...(a["input.value"] !== undefined ? { input: parseJson(a["input.value"]) } : {}), ...(a["output.value"] !== undefined ? { output: parseJson(a["output.value"]) } : {}), ...raw } });
        this.events.set(span.spanId, event.id);
      }
    }
  }
}
