import { randomBytes } from "node:crypto";

/**
 * W3C trace context for agent runs. Moka sends a `traceparent` header with
 * every request to an agent; an agent instrumented with OpenTelemetry puts its
 * spans in that trace, and the trace receiver files them under the Moka run.
 */
const runsByTrace = new Map<string, string>();
const MAX = 2_000;

export function newTraceparent(runId: string): { traceparent: string; traceId: string } {
  const traceId = randomBytes(16).toString("hex");
  const spanId = randomBytes(8).toString("hex");
  runsByTrace.set(traceId, runId);
  if (runsByTrace.size > MAX) runsByTrace.delete(runsByTrace.keys().next().value!);
  return { traceparent: `00-${traceId}-${spanId}-01`, traceId };
}

/** The Moka run a trace belongs to, if Moka started it. */
export function runForTrace(traceId: string): string | undefined {
  return runsByTrace.get(traceId.toLowerCase());
}
