"""The travel agent over AG-UI (ag-ui-adk): uvicorn serve_agui:app --port 8000"""
from ag_ui_adk import ADKAgent, add_adk_fastapi_endpoint
from fastapi import FastAPI

from travel.agent import root_agent

app = FastAPI()
add_adk_fastapi_endpoint(app, ADKAgent(adk_agent=root_agent, app_name="travel", user_id="moka"), "/agui")
