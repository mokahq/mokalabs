# Mastra in Moka

A [Mastra](https://mastra.ai) travel agent in Moka. It searches flights, books one only after you approve (`requireApproval`), and asks a hotel sub-agent about hotels. Moka reaches it two ways: Mastra's built-in A2A server, which needs no code, and AG-UI through a small API route (`/agui/:agentId` in `src/mastra/index.ts`) that runs [`@ag-ui/mastra`](https://www.npmjs.com/package/@ag-ui/mastra).

A scripted model stands in for the LLM, so this runs without an API key. To use a real one, set `MODEL` (e.g. `openai/gpt-5-mini`, with `OPENAI_API_KEY`) and skip `scripted-model.mjs`.

```bash
npm install
npm run model        # the scripted model, http://127.0.0.1:4723/v1
npm run dev          # mastra dev, http://localhost:4111

# in another terminal, from this folder (uses ./moka.json)
npx @mokalabs/sandbox
```

Or connect your own `mastra dev` in **Settings → Agents → Connect by URL** with `http://localhost:4111`. Moka finds its agents and connects the first over A2A.

Try *Book me a flight SFO to JFK*, then *Find me a hotel in New York*:

| | AG-UI (`/agui/travelAgent`) | A2A (built in) |
|---|---|---|
| Tool calls with arguments and results | ✓ | Only the one waiting for approval: Mastra's A2A doesn't send tool calls |
| Approval (`requireApproval`) on the tool's card | ✓ | ✓ |
| Sub-agent (`agents: { hotelAgent }`) as a step with its own tool calls | ✓ | No: not sent over A2A |
| Text | ✓ | ✓ (without Mastra's "Generating response…" placeholder) |

When you approve, Moka resumes the run with `{ approved: true }` (AG-UI `resume`, or a data part in the same A2A task). Deny, and the tool doesn't run.

Run the agent tests in `moka.json`:

```bash
npx @mokalabs/sandbox test -w agui
npx @mokalabs/sandbox test -w a2a
```

```
  ✓ Travel agent (AG-UI) (agent)  Books after you approve
  ✓ Travel agent (AG-UI) (agent)  Doesn't book when you say no
  ✓ Travel agent (AG-UI) (agent)  Asks the hotel agent
      hotelAgent
```

Checked with @mastra/core 1.86, mastra 1.40 and @ag-ui/mastra 2.1. `DEMO_DELAY=1 npm run model` slows each model call down, for demos.
