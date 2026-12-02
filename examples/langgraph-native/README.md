# LangGraph agent, no adapter

A travel agent as a [LangGraph](https://github.com/langchain-ai/langgraph) graph, served with `langgraph dev`. Moka talks to the Agent Server directly: no `ag-ui-langgraph`, no extra code in the graph.

It searches flights (a tool), asks you before booking (`interrupt()`), then books or declines. A scripted model stands in for the LLM, so it runs without API keys. Swap `ScriptedModel()` for `ChatOpenAI(...)`, `ChatAnthropic(...)`, `ChatOllama(...)` or any LangChain chat model to use a real one.

```bash
pip install -r requirements.txt
langgraph dev                      # Agent Server on http://127.0.0.1:2024

# in another terminal, from this folder
npx @mokalabs/sandbox              # uses ./moka.json
```

Ask *"Find me a flight from SFO to JFK on Dec 4 and book the best one"*. Then:

- **Chat:** each part of the reply says which node wrote it (`agent`, `book`). When the graph reaches `review`, Moka asks you the interrupt's question; your answer resumes the run.
- **Inspector → Graph:** the graph from the server, with the nodes the run went through filled in (`agent ×2`, `tools`, `review`, `book`).
- **Inspector → State:** each node's update and the thread's state, which you can edit. Below it, the thread's checkpoints: **Fork here** runs on from one, **Edit & fork** changes its state first.
- **Breakpoints** (the ● in the inspector): pause before or after any node.

Run the agent tests in `moka.json` (they answer the interrupt for you, from `turns`):

```bash
npx @mokalabs/sandbox test
```

```
  ✓ Travel graph (agent)  Books after approval
      agent → tools → agent → review ×2 → book
  ✓ Travel graph (agent)  Doesn't book when you say no
      agent → tools → agent → review ×2 → decline
```

`DEMO_DELAY=1 langgraph dev` slows each step down, for demos.
