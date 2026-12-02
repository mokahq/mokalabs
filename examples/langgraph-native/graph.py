"""A travel agent as a LangGraph graph, served with `langgraph dev`: no adapter,
Moka talks to the Agent Server directly. It searches flights (a tool), asks
you before booking (`interrupt()`), then books. A scripted model stands in for
the LLM so it runs without API keys: swap `ScriptedModel()` for any LangChain
chat model (ChatOpenAI, ChatAnthropic, ChatOllama…) to use a real one."""
import json
import os
import time
from typing import Annotated, Optional

from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.tools import tool
from langgraph.graph import END, START, StateGraph
from langgraph.graph.message import add_messages
from langgraph.prebuilt import ToolNode
from langgraph.types import interrupt
from typing_extensions import TypedDict


# Seconds each step takes, to slow the demo down for recordings (default: instant).
DELAY = float(os.environ.get("DEMO_DELAY", "0"))


class State(TypedDict, total=False):
    messages: Annotated[list, add_messages]
    choice: Optional[dict]
    booking: Optional[dict]


FLIGHTS = [
    {"flight": "UA 1542", "departs": "06:15", "price": 189},
    {"flight": "B6 416", "departs": "09:40", "price": 212},
    {"flight": "AA 20", "departs": "13:05", "price": 245},
]


@tool
def search_flights(origin: str, destination: str, date: str) -> str:
    """Find flights between two airports on a date."""
    time.sleep(DELAY)
    return json.dumps({"origin": origin, "destination": destination, "date": date, "flights": FLIGHTS})


class ScriptedModel(BaseChatModel):
    """Stands in for a real LLM: searches once, then recommends the 09:40 flight."""

    @property
    def _llm_type(self) -> str:
        return "scripted"

    def bind_tools(self, tools, **kwargs):
        return self

    def _generate(self, messages: list[BaseMessage], stop=None, run_manager=None, **kwargs) -> ChatResult:
        if not any(isinstance(m, ToolMessage) for m in messages):
            message = AIMessage(
                content="Let me look up flights from SFO to JFK on Dec 4.",
                tool_calls=[{"name": "search_flights", "args": {"origin": "SFO", "destination": "JFK", "date": "2026-12-04"}, "id": "call_search"}],
                usage_metadata={"input_tokens": 420, "output_tokens": 38, "total_tokens": 458},
            )
        else:
            message = AIMessage(
                content="I found 3 options. The 09:40 JetBlue flight (B6 416, $212) is the best mix of time and price.",
                usage_metadata={"input_tokens": 610, "output_tokens": 41, "total_tokens": 651},
            )
        return ChatResult(generations=[ChatGeneration(message=message)])


model = ScriptedModel()


def agent(state: State) -> dict:
    time.sleep(DELAY)
    return {"messages": [model.invoke(state["messages"])]}


def route(state: State) -> str:
    last = state["messages"][-1]
    return "tools" if getattr(last, "tool_calls", None) else "review"


def review(state: State) -> dict:
    # Pauses the graph until you answer; Moka shows the question and resumes with your answer.
    answer = interrupt({"question": "Book B6 416 (09:40, $212) on Dec 4?"})
    approved = str(answer).strip().lower() in {"yes", "y", "ok", "book it", "true"} or (isinstance(answer, dict) and bool(answer.get("approve")))
    return {"choice": {"flight": "B6 416", "approved": approved}}


def decide(state: State) -> str:
    return "book" if (state.get("choice") or {}).get("approved") else "decline"


def book(state: State) -> dict:
    time.sleep(DELAY)
    booking = {"flight": "B6 416", "confirmation": "MKA7Q2", "status": "confirmed"}
    return {"booking": booking, "messages": [AIMessage(content="Booked! Your confirmation is MKA7Q2.")]}


def decline(state: State) -> dict:
    return {"booking": {"status": "cancelled"}, "messages": [AIMessage(content="OK, I won't book it.")]}


builder = StateGraph(State)
builder.add_node("agent", agent)
builder.add_node("tools", ToolNode([search_flights]))
builder.add_node("review", review)
builder.add_node("book", book)
builder.add_node("decline", decline)
builder.add_edge(START, "agent")
builder.add_conditional_edges("agent", route, {"tools": "tools", "review": "review"})
builder.add_edge("tools", "agent")
builder.add_conditional_edges("review", decide, {"book": "book", "decline": "decline"})
builder.add_edge("book", END)
builder.add_edge("decline", END)
graph = builder.compile()
