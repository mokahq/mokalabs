---
"@mokalabs/core": minor
"@mokalabs/sandbox": minor
---

Models have a context window. Moka detects it from LM Studio (the context the model is loaded with), Ollama (the loaded model's context), OpenRouter's model list, or the published size of well-known OpenAI, Anthropic and Gemini models; set `contextWindow` on the model to use your own. A prompt clearly bigger than the window isn't sent: the run ends with what took the room and how to fix it (Ollama would otherwise cut it without a word). A prompt that leaves little room for the reply is a warning in the log. The context budget shows the share of the model's real window instead of assuming 8K, and the model form gets Context window (with what was detected) and Timeout fields.
