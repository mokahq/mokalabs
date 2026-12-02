---
"@mokalabs/core": minor
"@mokalabs/sandbox": minor
---

Moka is a front end and debugger for the agent you're building. **LangGraph** works without an adapter, through its Agent Server (`langgraph dev`). **Hermes Agent** works through its API server's runs API, checked against Hermes 0.19 and the current version. You get approvals, clarifying questions, background subagents whose reports appear under them, full tool results from the session, Steer and Stop, and retry or edit branch into a new session. **CrewAI** works through `ag-ui-crewai`, checked against crewai 1.15. Flows and crews show as nested steps (flow method › crew › agent), `@human_feedback` asks you with the output to review and its outcomes, and the flow's replies and state show up. **Google ADK** (google-adk 2.15) and **Mastra** (@mastra/core 1.86) are checked over A2A and AG-UI: their tool calls show as cards, tool confirmation (`require_confirmation`, `requireApproval`) is asked on the tool's card and answered the way each expects, and sub-agents show as steps. Connect by URL finds a Mastra server's agents. Agents behind `/chat/completions` work too. **Connect by URL** works out which kind of agent is at an address.

- In the chat, every reply and tool call is labelled with the graph node, crew agent or subagent that made it.
- Interrupts (`interrupt()`, AG-UI interrupts, CrewAI human feedback) become forms, and your answer resumes the run. Hermes and LangChain approvals use the approval bar. **Steer** sends a message into a running Hermes run.
- The inspector has new **Graph** and **State** tabs. Graph shows the LangGraph graph with the nodes the run visited, or the tree of steps for other agents, and can be pinned next to the chat. State shows each step's update and the state now; you can edit it.
- LangGraph time-travel: fork from any checkpoint, or edit the state and fork. You can also set breakpoints before or after any node.
- Agent tests can run several turns, answer interrupts, and check the steps taken (`expectSteps`, `forbidSteps`), the number of interrupts and the final state. Each result shows the path the agent took, in the app, in `moka test --agents` and in the scorecard.
- Moka receives OpenTelemetry traces at `/api/otlp/v1/traces` (protobuf or JSON, GenAI and OpenInference conventions), so an agent's own model calls, prompts, tokens and tools appear in the inspector, under the chat turn that caused them.
