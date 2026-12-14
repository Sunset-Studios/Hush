"""One-shot operations that require LiteLLM's synchronous SDK outside the proxy."""

import json
import os
import sys

os.umask(0o077)

import litellm
from litellm.llms.chatgpt.authenticator import Authenticator


def connect_chatgpt():
    auth = Authenticator()
    token = auth.get_access_token()
    with open(auth.auth_file, encoding="utf8") as file:
        saved = json.load(file)
    if not token or saved.get("access_token") != token or not saved.get("refresh_token"):
        raise RuntimeError("Incomplete LiteLLM login")
    return [
        name
        for name, info in litellm.model_cost.items()
        if name.startswith("chatgpt/")
        and "/v1/chat/completions" in info.get("supported_endpoints", [])
        and not info.get("deprecation_date")
    ]


def discover(provider, key, base):
    config = {
        "openai": litellm.OpenAIGPTConfig,
        "anthropic": litellm.AnthropicModelInfo,
        "gemini": litellm.GeminiModelInfo,
    }[provider]()
    return config.get_models(api_key=key, api_base=base)


request = json.load(sys.stdin)
provider = request["provider"]
if provider == "chatgpt":
    models = connect_chatgpt()
else:
    models = discover(provider, request["key"], request.get("base"))
print("HUSH_MODELS " + json.dumps(models))
