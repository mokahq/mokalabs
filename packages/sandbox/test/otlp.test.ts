import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startSandbox, type RunningSandbox } from "../src/index.js";

// An agent exporting OpenTelemetry traces to Moka: payloads recorded from the official JS protobuf exporter.
const here = path.dirname(fileURLToPath(import.meta.url));
let sandbox: RunningSandbox;
let base: string;

beforeAll(async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "moka-otlp-"));
  const configPath = path.join(home, "moka.json");
  writeFileSync(configPath, JSON.stringify({ version: 1, workspaces: [{ id: "w", name: "W", mcpServerIds: [], skillIds: [] }] }));
  sandbox = await startSandbox({ port: 0, configPath, token: "secret", env: { ...process.env, MOKA_HOME: home }, ui: false });
  base = `http://127.0.0.1:${sandbox.port}`;
}, 30_000);

afterAll(async () => {
  await sandbox?.close();
});

const post = (name: string, token = "secret") =>
  fetch(`${base}/api/otlp/v1/traces`, { method: "POST", headers: { "content-type": "application/x-protobuf", "x-moka-token": token }, body: readFileSync(path.join(here, "fixtures", name)) });

describe("OTLP receiver", () => {
  it("needs Moka's token", async () => {
    expect((await post("otlp-trace-0.bin", "wrong")).status).toBe(401);
  });

  it("accepts the exporter's protobuf and shows the trace in the inspector", async () => {
    for (let i = 0; i < 4; i++) {
      const res = await post(`otlp-trace-${i}.bin`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/x-protobuf");
    }
    const titles = sandbox.engine.bus.history().map((e) => e.title);
    expect(titles).toEqual(expect.arrayContaining(["Trace · trip-agent", "Agent · travel_agent", "→ gpt-5.1 · trip-agent", "trip-agent › search_flights", "Trace finished · trip-agent"]));
  });

  it("says what's wrong with a bad payload", async () => {
    const res = await fetch(`${base}/api/otlp/v1/traces`, { method: "POST", headers: { "content-type": "application/json", "x-moka-token": "secret" }, body: "{not json" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Couldn't read the trace/);
  });
});
