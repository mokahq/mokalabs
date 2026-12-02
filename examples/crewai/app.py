"""CrewAI over AG-UI, two ways, for Moka.

/flow  A Flow: a two-agent crew plans a trip, then @human_feedback asks you to
       approve it before booking. The flow replies by adding messages to its state.
/chat  A Crew to chat with: a chat model calls the whole crew as one tool.

Runs on a scripted model (scripted-model.mjs), so no API key is needed. To use a
real model, set MODEL (e.g. "openai/gpt-5-mini") and your provider's key.
"""
import os
import uuid

from crewai import LLM, Agent, Crew, Process, Task
from crewai.flow import Flow, human_feedback, listen, start
from crewai.tools import tool
from fastapi import FastAPI

from ag_ui_crewai import CopilotKitState, add_crewai_crew_fastapi_endpoint, add_crewai_flow_fastapi_endpoint, agui_feedback_provider, copilotkit_emit_state

MODEL = os.environ.get("MODEL", "openai/scripted")
if MODEL == "openai/scripted":
    SCRIPTED = "http://127.0.0.1:4721/v1"
    # CrewAI rebuilds the model from the environment when a paused flow resumes.
    os.environ.setdefault("OPENAI_BASE_URL", SCRIPTED)
    os.environ.setdefault("OPENAI_API_KEY", "none")
    llm = LLM(model=MODEL, base_url=SCRIPTED, api_key="none")
else:
    llm = LLM(model=MODEL)


@tool("search_flights")
def search_flights(route: str) -> str:
    """Find flights for a route like 'SFO-JFK'."""
    return "UA 1534 dep 08:05 $289; B6 416 dep 09:30 $259"


def trip_crew(name: str = "TripCrew", chat: bool = False) -> Crew:
    researcher = Agent(role="Flight researcher", goal="Find the best flight", backstory="You search flights.", tools=[search_flights], llm=llm, allow_delegation=False)
    writer = Agent(role="Trip writer", goal="Write a short trip plan", backstory="You write plans.", llm=llm, allow_delegation=False)
    research = Task(description="Find flights for: {request}", expected_output="The best flight", agent=researcher)
    write = Task(description="Write a one-line plan for: {request}", expected_output="A one-line plan", agent=writer, context=[research])
    return Crew(name=name, agents=[researcher, writer], tasks=[research, write], process=Process.sequential, **({"chat_llm": MODEL} if chat else {}))


class TripState(CopilotKitState):
    request: str = ""
    plan: str = ""
    status: str = "planning"


class TripFlow(Flow[TripState]):
    def say(self, text: str):
        """Reply in the chat: the bridge sends the flow's messages to the client."""
        self.state.messages.append({"id": str(uuid.uuid4()), "role": "assistant", "content": text})

    @start()
    async def plan_trip(self):
        users = [m for m in self.state.messages if (m.get("role") if isinstance(m, dict) else getattr(m, "role", "")) == "user"]
        last = users[-1] if users else {}
        self.state.request = (last.get("content") if isinstance(last, dict) else getattr(last, "content", "")) or "a trip"
        result = await trip_crew().kickoff_async(inputs={"request": self.state.request})
        self.state.plan = str(result)
        self.state.status = "awaiting approval"
        self.say(f"Here's the plan: {self.state.plan}")
        await copilotkit_emit_state(self.state)
        return self.state.plan

    @listen(plan_trip)
    @human_feedback(message="Book this trip?", emit=["approved", "rejected"], llm=llm, default_outcome="rejected", provider=agui_feedback_provider)
    def review(self):
        return self.state.plan

    @listen("approved")
    async def book(self):
        self.state.status = "booked"
        self.say("Booked B6 416. Confirmation MKA7Q2.")
        await copilotkit_emit_state(self.state)

    @listen("rejected")
    async def decline(self):
        self.state.status = "cancelled"
        self.say("OK, I didn't book anything.")
        await copilotkit_emit_state(self.state)


class TripCrew:
    """What the crew chat endpoint wants: something with a crew() factory and a name."""

    name = "TripCrew"

    def crew(self) -> Crew:
        return trip_crew(chat=True)


app = FastAPI()
add_crewai_flow_fastapi_endpoint(app, TripFlow(), "/flow")
add_crewai_crew_fastapi_endpoint(app, TripCrew(), "/chat")
