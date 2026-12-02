# Google ADK in Moka

A [Google ADK](https://github.com/google/adk-python) travel agent in Moka, served two ways: over A2A with ADK's own `to_a2a`, and over AG-UI with [`ag-ui-adk`](https://pypi.org/project/ag-ui-adk/). It searches flights, books one only after you confirm (`require_confirmation`), and hands hotels to a sub-agent.

A scripted model stands in for the LLM, so this runs without an API key. To use a real one, set `MODEL`: `gemini-2.5-flash` (with `GOOGLE_API_KEY`) or a LiteLLM model like `openai/gpt-5-mini`, and skip `scripted-model.mjs`.

```bash
pip install -r requirements.txt

node scripted-model.mjs                    # the scripted model, http://127.0.0.1:4722/v1
uvicorn serve_a2a:app --port 8001          # A2A: card at /.well-known/agent-card.json
uvicorn serve_agui:app --port 8000         # AG-UI: /agui

# in another terminal, from this folder (uses ./moka.json)
npx @mokalabs/sandbox
```

Try *Book me a flight SFO to JFK*, then *Find me a hotel in New York*:

- **Tool calls** show as tool cards with their arguments and results. Over A2A, ADK sends them as data parts, which Moka turns into cards.
- **Tool confirmation:** when the agent calls `book_flight`, ADK asks for confirmation. Moka shows it on the `book_flight` card. Approve, and Moka sends ADK its `ToolConfirmation`; the agent books. Deny, and it doesn't.
- **Sub-agents:** the hand-off to `hotel_agent` (`transfer_to_agent`) starts a new step, so the chat and **Inspector → Graph** show which agent did what. Over A2A, each event names its agent; over AG-UI, Moka follows the transfer.
- **Tokens** are counted over A2A, from ADK's usage metadata.

Run the agent tests in `moka.json`. They answer the confirmation from `turns`:

```bash
npx @mokalabs/sandbox test -w a2a
npx @mokalabs/sandbox test -w agui
```

```
  ✓ Travel agent (A2A) (agent)  Books after you confirm
      travel_agent
  ✓ Travel agent (A2A) (agent)  Doesn't book when you say no
      travel_agent
  ✓ Travel agent (A2A) (agent)  Hands hotels to the hotel agent
      travel_agent → hotel_agent
```

Checked with google-adk 2.15 (a2a-sdk 1.3) and ag-ui-adk 0.14. `DEMO_DELAY=1 node scripted-model.mjs` slows each model call down, for demos.
