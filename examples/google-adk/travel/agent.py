"""A travel agent in Google ADK: a flight search tool, a booking that needs your
confirmation (require_confirmation), and a hotel sub-agent it hands off to.

Runs on a scripted model (scripted-model.mjs) by default, so no API key is needed.
Set MODEL to use a real one: "gemini-2.5-flash" (with GOOGLE_API_KEY), or any
LiteLLM model such as "openai/gpt-5-mini".
"""
import os

from google.adk.agents import LlmAgent
from google.adk.models.lite_llm import LiteLlm
from google.adk.tools import FunctionTool

_model = os.environ.get("MODEL", "scripted")
MODEL = (
    LiteLlm(model="openai/scripted", api_base=os.environ.get("MODEL_URL", "http://127.0.0.1:4722/v1"), api_key="none")
    if _model == "scripted"
    else _model if _model.startswith("gemini") else LiteLlm(model=_model)
)


def search_flights(route: str) -> dict:
    """Find flights for a route like 'SFO-JFK'."""
    return {"flights": [{"flight": "UA 1534", "departs": "08:05", "price": 289}, {"flight": "B6 416", "departs": "09:30", "price": 259}]}


def book_flight(flight: str) -> dict:
    """Book a flight by its number, e.g. 'B6 416'."""
    return {"status": "booked", "flight": flight, "confirmation": "MKA7Q2"}


def find_hotels(city: str) -> dict:
    """Find hotels in a city."""
    return {"hotels": [{"name": "The Jane", "price": 189}, {"name": "Arlo SoHo", "price": 229}]}


hotel_agent = LlmAgent(name="hotel_agent", model=MODEL, description="Finds hotels.", instruction="You find hotels with find_hotels.", tools=[find_hotels])

root_agent = LlmAgent(
    name="travel_agent",
    model=MODEL,
    description="Plans trips: finds and books flights, and hands hotels to the hotel agent.",
    instruction="You plan trips. Search flights, book the best one, and transfer to hotel_agent for hotels.",
    tools=[search_flights, FunctionTool(book_flight, require_confirmation=True)],
    sub_agents=[hotel_agent],
)
