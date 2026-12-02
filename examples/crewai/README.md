# CrewAI in Moka

A [CrewAI](https://github.com/crewAIInc/crewAI) Flow and a Crew, served over AG-UI with [`ag-ui-crewai`](https://pypi.org/project/ag-ui-crewai/), in Moka. See each agent's steps, the crew's tool calls, the flow's state, and the `@human_feedback` question before the flow books anything. Then test it with `moka test`.

A scripted model stands in for the LLM, so this runs without an API key. To use a real one, set `MODEL` (e.g. `openai/gpt-5-mini`) and your provider's key, and skip `scripted-model.mjs`.

```bash
pip install -r requirements.txt

node scripted-model.mjs          # the scripted model, http://127.0.0.1:4721/v1
uvicorn app:app --port 8000      # /flow and /chat

# in another terminal, from this folder (uses ./moka.json)
npx @mokalabs/sandbox
```

Two workspaces, one per endpoint:

- **CrewAI flow** (`/flow`): *Plan a trip SFO to JFK on Dec 4*. A two-agent crew (a flight researcher with a `search_flights` tool, then a trip writer) drafts a plan. Then the flow's `@human_feedback` step asks **Book this trip?**, with the plan to review and the outcomes (`approved`, `rejected`) to pick from. Your answer resumes the flow, which books or declines.
- **CrewAI crew chat** (`/chat`): chat with the crew. A chat model calls the whole crew as one tool, and its plan comes back in the chat.

What Moka shows:

- **Chat:** each reply and tool call is labelled with the step that made it: a flow method (`plan_trip`, `book`), the crew, or an agent (`Flight researcher`).
- **Inspector → Graph:** the tree of what ran: `plan_trip › crew › Flight researcher, Trip writer`, then `review`, then `book`.
- **Inspector → State:** the flow's state after each step (`plan`, `status`). The chat history the bridge keeps in state is left out.

A flow replies by adding messages to `self.state.messages` (see `say()` in `app.py`). The bridge sends those to the client; a method's return value isn't shown.

Run the agent tests in `moka.json`. They answer the question from `turns` and check the steps (nested ones included), the state and the answer:

```bash
npx @mokalabs/sandbox test -w flow
npx @mokalabs/sandbox test -w crew
```

```
  ✓ Trip flow (agent)  Books after approval
      plan_trip → review ×2 → book
  ✓ Trip flow (agent)  Doesn't book when you say no
      plan_trip → review ×2 → decline
```

`DEMO_DELAY=1 node scripted-model.mjs` slows each model call down, for demos.

Notes from running it on crewai 1.15 and ag-ui-crewai 1.0:

- A paused flow resumes with a model CrewAI rebuilds from `OPENAI_BASE_URL` / `OPENAI_API_KEY`, which is why `app.py` sets them for the scripted model.
- The crew chat's `chat_llm` goes to litellm, which wants the provider prefix (`openai/...`); pass it as a string.
- CrewAI's own A2A server (`A2AServerConfig`) is served by CrewAI AMP; the open-source package doesn't run one locally, so it isn't part of this example. A deployed one can be added in Moka as an A2A agent.
