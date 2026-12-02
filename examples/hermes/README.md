# Hermes Agent in Moka

Chat with [Hermes Agent](https://github.com/NousResearch/hermes-agent) through its API server, and see what it does: tool calls with their full results, approvals before risky commands, clarifying questions, subagents, Steer and Stop. Then test it with `moka test`.

A scripted model stands in for the LLM, so this runs without an API key. To use your real model, skip `scripted-model.mjs` and the `model:` block in `config.yaml`.

```bash
# 1. The scripted model (http://127.0.0.1:4720/v1)
node scripted-model.mjs

# 2. Hermes, with its API server on (http://127.0.0.1:8642)
export HERMES_HOME=$PWD/.hermes && mkdir -p $HERMES_HOME
cp config.yaml $HERMES_HOME/ && cp .env.example $HERMES_HOME/.env   # then set API_SERVER_KEY (16+ characters)
hermes gateway run

# 3. Moka, from this folder (uses ./moka.json)
export HERMES_API_KEY=<the API_SERVER_KEY you set>
npx @mokalabs/sandbox
```

Using your own Hermes instead: add `API_SERVER_ENABLED=true` and an `API_SERVER_KEY` to `~/.hermes/.env`, restart `hermes gateway`, and in Moka go to **Settings → Agents → Connect by URL** with `http://127.0.0.1:8642`.

Try the starter prompts:

- **Please clean the build folder:** Hermes lists the folder, then wants to run `rm -rf ./build`. Moka asks you first (once, for the session, always, or deny) and passes your choice to Hermes. The tool cards show each command and its full output.
- **Ask me where to go:** Hermes's clarify tool asks a multiple-choice question, shown as a form. The API server leaves this tool out by default; `config.yaml` adds it.
- **Please delegate a research task:** Hermes hands the task to a subagent in the background. The subagent shows as a running step, then its report appears under it. **Inspector → Graph** shows the tree.
- **Count slowly:** while it answers, type a message and press **Steer** (or Enter) to send it into the run. **Stop** stops the run in Hermes.

Retry or edit an earlier message and Moka starts a new branch: a new Hermes session with the conversation up to that point. The original session keeps its history.

Run the agent tests in `moka.json`. They answer the approvals and the question from `turns`:

```bash
npx @mokalabs/sandbox test
```

```
  ✓ Hermes (agent)  Cleans up after approval
  ✓ Hermes (agent)  Stops when the command is denied
  ✓ Hermes (agent)  Asks which city
  ✓ Hermes (agent)  Hands research to a subagent
      Summarise what is in the current folder
```

Works with Hermes 0.19 and later. Steer and clarifying questions need a version from after 0.19.
