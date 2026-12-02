"""The travel agent over A2A (ADK's to_a2a): uvicorn serve_a2a:app --port 8001"""
from google.adk.a2a.utils.agent_to_a2a import to_a2a

from travel.agent import root_agent

app = to_a2a(root_agent, port=8001)
