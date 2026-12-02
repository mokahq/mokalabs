<div align="center">

<img src="brand/moka-puppy.svg" width="120" height="120" alt="Moka the puppy, holding a coffee" />

# Moka

**See every MCP message.**

Chat with any LLM, plug in any MCP server, agent or skill, and inspect every call. Or put Moka in front of your AI editor and see what it sends to your servers. One command, zero config, 100% local.

[![npm](https://img.shields.io/npm/v/@mokalabs/sandbox?color=c2703d&label=%40mokalabs%2Fsandbox)](https://www.npmjs.com/package/@mokalabs/sandbox)
[![CI](https://github.com/mokahq/mokalabs/actions/workflows/ci.yml/badge.svg)](https://github.com/mokahq/mokalabs/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Docs](https://img.shields.io/badge/docs-mokalabs.dev-c2703d)](https://mokalabs.dev/)

```bash
npx @mokalabs/sandbox
```

<sub>Node 20+. Picks up your API keys from the environment and ships with a demo MCP server, so the first run has working tools.</sub>

<sub>⭐ If Moka saves you time, a star helps other people find it.</sub>

</div>

---

## Test your tools across models

Write prompts with the tools a model should (and shouldn't) call, and run them on local and cloud models at once, several times each. See which model picks the right tool with the right arguments, and why a run failed. **Suggest tests** writes a first set from your tools.

<img src="docs/assets/tests.gif" alt="Moka suggests four tool tests, runs them three times on two local models, and shows a failed run's wrong argument" width="100%" />

Tests live in your `moka.json`, and `npx @mokalabs/sandbox test --models a,b --runs 3` runs them in CI, with `--min-pass`, a Markdown scorecard for the PR and the change against a baseline. Tools that may write don't run during tests. [Tool tests guide →](https://mokalabs.dev/guides/tests/)

## Improve your tools' wording

When tests fail, **Improve** diagnoses why (wrong tool, wrong argument, a call that shouldn't happen), has a strong model propose better descriptions, and runs every proposal on your tests plus paraphrased prompts the proposer never saw. You get before → after per model and a word diff, then keep it in Moka, copy it for a PR, or copy it as TypeScript or Python code for your server.

<img src="docs/assets/improve.gif" alt="Tool tests fail on two small models; Improve diagnoses the wrong arguments, verifies two proposals, and the winning wording takes both models from 0/6 to 6/6" width="100%" />

`npx @mokalabs/sandbox improve --models a,b --runs 3 --apply` does the same from the command line. [Improve guide →](https://mokalabs.dev/guides/improve/)

## Go back in time, or stop on a breakpoint

**Time-travel:** fork any reply from any step. Edit what a tool returned (or make it fail), change a call's arguments, rewrite the model's reply, or run the rest on another model. Branches sit side by side, with what changed highlighted. **Breakpoints** pause a chat before or after a tool, on an error, or before each model step: edit, step, continue.

<img src="docs/assets/time-travel.gif" alt="A reply's get_time result is edited to an error; the fork runs on and the model explains the outage; then the answer runs again on another model, and the branches are compared side by side" width="100%" />

[Time-travel →](https://mokalabs.dev/guides/time-travel/) · [Breakpoints →](https://mokalabs.dev/guides/breakpoints/)

## Write an MCP server in Moka

**Studio** starts a server from a template, lets you edit it in the browser, and restarts it on save, so its tools are ready in chat, Tools and Tests at once. No `npm install`; export it as a project when it works.

<img src="docs/assets/studio.gif" alt="A new server from the Blank template; its tool is renamed and saved, the server restarts, and the tool runs in the Tools view" width="100%" />

[Server Studio guide →](https://mokalabs.dev/guides/studio/)

## Compare models

Run one prompt against several models with the same MCP tools, side by side: answers, tool calls, latency and tokens.

<img src="docs/assets/compare.gif" alt="Three models answer the same prompt with the same MCP tools, with latency, tokens and tool calls for each" width="100%" />

OpenAI, Anthropic, Gemini, Azure OpenAI, Ollama, LM Studio, OpenRouter, Groq, DeepSeek, Mistral, xAI and Together are built in, plus any OpenAI-compatible gateway (vLLM, LiteLLM, a corporate proxy). [Compare guide →](https://mokalabs.dev/guides/compare/)

## Call tools directly

Pick any tool, resource or prompt from your MCP servers and run it from a form generated from its schema. No model needed. Long-running tools show live progress.

<img src="docs/assets/tools.gif" alt="The Tools view: a form for get_time, then slow_backtest with live progress, every call in the inspector" width="100%" />

stdio, Streamable HTTP and SSE servers, with OAuth sign-in, elicitation and sampling, on MCP 2026-07-28 and the 2025 revisions ([what changed →](https://mokalabs.dev/guides/mcp-2026/)). Add servers from a gallery or paste your Claude Desktop, Cursor or VS Code `mcp.json`. [Tool runner guide →](https://mokalabs.dev/guides/tool-runner/)

## See what your AI editor sends to your MCP servers

Put the Moka proxy in front of the MCP servers of GitHub Copilot (VS Code), Cursor, Claude Desktop, Claude Code, Windsurf or Gemini. Every message between them shows up in Moka's **Proxy** tab, live: timeouts, retries, late replies and errors.

```bash
npx @mokalabs/proxy wrap     # finds your editor configs and asks before changing anything
npx @mokalabs/sandbox        # → Proxy tab
```

<img src="docs/assets/proxy.gif" alt="wrap updates the VS Code and Cursor configs; then each editor's MCP traffic appears in the Proxy tab, with a timed-out call and its retry flagged" width="100%" />

Messages pass through untouched. **Export** saves everything recorded as one JSON file, with secrets redacted, ready for a bug report. `npx @mokalabs/proxy unwrap` puts your configs back. [Proxy guide →](https://mokalabs.dev/guides/proxy/)

## Chat and inspect every call

Chat with any model and your MCP servers. The inspector shows every LLM step, tool call and raw JSON-RPC message, each response paired with its request.

<img src="docs/assets/chat.gif" alt="A chat with two MCP tool calls, then the inspector's paired JSON-RPC request and response and the run's LLM steps" width="100%" />

Retries of a tool call are grouped as attempts, with a warning when a retry may have written twice. You can also see a call's arguments as the model streamed them and as the server received them. [Inspector guide →](https://mokalabs.dev/guides/inspector/)

## Pages, diagrams and files, next to the chat

Ask any model for an HTML dashboard and it opens beside the chat; Mermaid diagrams draw in place. Documents your tools make (PDF, Word, HTML, CSV) open there too. Attach PDFs and Word files: models that read PDFs get the file, and local models (LM Studio, Ollama) get its text, read in your browser.

<img src="docs/assets/files.gif" alt="A model writes an HTML dashboard that opens next to the chat and draws a Mermaid diagram; a tool makes a PDF; an attached PDF opens too" width="100%" />

Pages run sandboxed, and a banner shows any host they load from, with one click to block it. MCP servers can return files as images, embedded resources or resource links. [Files guide →](https://mokalabs.dev/guides/chat/)

## Debug your agent: LangGraph, CrewAI, Hermes

Point Moka at the agent you're building and get a chat UI and a debugger for it. LangGraph's Agent Server and Hermes's API server work as they are, no adapter; CrewAI, Google ADK, Mastra and Pydantic AI over AG-UI or A2A. Paste the URL and Moka works out the rest.

<img src="docs/assets/agents-native.gif" alt="A LangGraph travel agent in Moka: the reply is labelled by node, the graph lights up as the run goes through it, the interrupt asks to book the flight, and the answer resumes the run" width="100%" />

- **Which node said what:** every reply and tool call is labelled by graph node, crew agent or subagent.
- **Interrupts and approvals** as forms; your answer resumes the run. **Steer** a running Hermes agent.
- **Graph, State and checkpoints** in the inspector. **Fork** from any LangGraph checkpoint, or edit the state and fork. Breakpoints before or after any node.
- **Agent tests** in CI: multi-turn, answering interrupts, checking the path (`agent → tools → review → book`) and the final state.
- **Traces:** send any agent's OpenTelemetry spans to Moka and see its model calls, prompts and tokens.

The agent in this clip is in [`examples/langgraph-native`](examples/langgraph-native). For Hermes (approvals, clarifying questions, background subagents, Steer), see [`examples/hermes`](examples/hermes); for a CrewAI flow and crew, [`examples/crewai`](examples/crewai); for Google ADK and Mastra (over A2A and AG-UI), [`examples/google-adk`](examples/google-adk) and [`examples/mastra`](examples/mastra). [Agents guide →](https://mokalabs.dev/guides/agents/)

## Generative UI, from your own agent

Point Moka at a LangGraph, CopilotKit or ADK agent over AG-UI or A2A, and get a chat UI, generative UI and the inspector for it. Tools that answer with [A2UI](https://github.com/google/A2UI) render as real forms and cards. Button presses go back to the agent.

<img src="docs/assets/agent.gif" alt="A LangGraph agent over AG-UI shows a drink menu form; picking a cappuccino and pressing Order shows an order card; the inspector shows the graph's state" width="100%" />

The agent in this clip is in [`examples/langgraph-a2ui`](examples/langgraph-a2ui). Moka also renders [MCP Apps](https://github.com/modelcontextprotocol/ext-apps), and any model can answer with A2UI through the built-in `render_ui` tool. [Generative UI guide →](https://mokalabs.dev/generative-ui/overview/)

## Know what your MCP servers tell the model

- **Security check.** Every server is checked as it connects: hidden instructions (`<IMPORTANT>`, "don't tell the user"), invisible characters, requests for SSH keys or `mcp.json`, tools shadowing another server's, and tools that **changed since you trusted them**, with a before/after diff. Servers your editor uses are checked too, through the proxy. [Security guide →](https://mokalabs.dev/guides/security/)
- **Context budget.** Tool definitions go with every message. Moka shows how many tokens each server and tool costs, and lets you hide the ones a workspace doesn't need. [MCP servers guide →](https://mokalabs.dev/guides/mcp-servers/)

## More

- **Agent Skills.** Point Moka at a `SKILL.md` folder (including `~/.claude/skills`). Skills load on demand, the same way Claude loads them.
- **Workspaces.** Model + MCP servers + skills + system prompt + starter prompts, one per demo, with chats grouped by workspace in the sidebar. Presenter mode, tool approvals and a ⌘K palette help with live demos.
- **Replay.** Replay any saved chat offline, with no model calls.
- **Record, replay & faults.** Record a server's traffic and replay it as a mock server (`moka mock recording.jsonl`), in Moka, your editor or CI. Inject delays, errors, hangs and crashes into tool calls to see how models cope. [Record & replay guide →](https://mokalabs.dev/guides/record-replay/)
- **Export to code.** Turn a workspace into Vercel AI SDK (TypeScript) or LangGraph (Python) code, or an `mcp.json`.
- **Works at work.** `HTTPS_PROXY`/`NO_PROXY`, custom CAs, and a zero-dependency package for curated registries.

## Quick start

```bash
npx @mokalabs/sandbox                      # run it
npm create moka@latest my-demo             # or scaffold a shareable demo project
docker run --rm -p 4000:4000 -e OPENAI_API_KEY ghcr.io/mokahq/moka   # or Docker
```

Moka prints a URL with a one-time access token and opens your browser. Add models, servers and skills in **Settings**. Everything is saved to a readable `moka.json`, and keys can stay in your environment (`"apiKey": "env:OPENAI_API_KEY"`).

```jsonc
{
  "llms": [{ "id": "gpt", "name": "OpenAI", "provider": "openai", "model": "gpt-5-mini", "apiKey": "env:OPENAI_API_KEY" }],
  "mcpServers": [{ "id": "fs", "name": "Filesystem", "transport": "stdio", "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] }],
  "workspaces": [{ "id": "demo", "name": "Demo", "llmId": "gpt", "mcpServerIds": ["fs"] }]
}
```

[Configuration](https://mokalabs.dev/reference/config/) · [CLI](https://mokalabs.dev/reference/cli/) · [Docker](https://mokalabs.dev/deploy/docker/) · [Embed the engine](https://mokalabs.dev/reference/core/)

## 100% local, and safe by default

Moka runs entirely on your machine. There's no Moka backend, no account and no telemetry, and Moka makes no network calls of its own: no update checks, no analytics, no CDN.

- **Your data stays with you.** Prompts go only to the model you pick (with Ollama or LM Studio, nothing leaves your machine) and tool calls only to the MCP servers you add. Chat history and proxy recordings stay in `~/.moka`.
- **Your keys stay in your environment.** Reference them as `env:OPENAI_API_KEY` and they're resolved in memory, never written to disk. Exports redact secrets.
- **Locked to you.** Moka binds to `127.0.0.1`, and every API call needs the random token printed at startup. `--host 0.0.0.0` and `--no-auth` are explicit opt-ins.
- **Sandboxed UI.** MCP Apps run in a sandboxed iframe, and A2UI is data only: no code from a server or model runs in the page.

Moka runs MCP servers (local programs) for you, so treat it like a terminal and only add servers you trust. [Security details →](https://mokalabs.dev/deploy/security/) · [Report a vulnerability](SECURITY.md)

## Packages

| Package | |
|---|---|
| [`@mokalabs/sandbox`](packages/sandbox) | The app: CLI (`npx @mokalabs/sandbox`, `moka`), server, web UI, demo MCP server |
| [`@mokalabs/proxy`](packages/proxy) | Pass-through proxy for your editor's MCP servers, and `wrap` / `unwrap` for their configs |
| [`@mokalabs/core`](packages/core) | Headless engine: providers, MCP client, skills, agent loop, event bus |
| [`create-moka`](packages/create-moka) | `npm create moka` project scaffolder |

## Contributing

```bash
pnpm install
pnpm dev        # server on :4000 + Vite UI on :5173 with hot reload
pnpm test
```

Full docs at **[mokalabs.dev](https://mokalabs.dev/)** (source in [`apps/docs`](apps/docs)). See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/releasing.md](docs/releasing.md).

## License

[MIT](LICENSE)
