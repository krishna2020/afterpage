# Sarvam AI API: handoff notes for Claude Code

Context carried over from a chat session. Source: https://docs.sarvam.ai (read 2026-12-25).
Nothing here has been run against a live key yet. Verify before relying on it.

## Goal

Get started with the Sarvam AI APIs. No specific project chosen yet.

## Setup

```bash
export SARVAM_API_KEY="..."      # create at https://indus.sarvam.ai/key-management
pip install -U sarvamai          # Python 3.9+
npm install sarvamai@latest      # Node 18+
```

Both SDKs read `SARVAM_API_KEY` from the environment if no key is passed.

## Auth

- Base URL: `https://api.sarvam.ai`
- Header: `api-subscription-key: $SARVAM_API_KEY`
- `Authorization: Bearer` also works for speech, translation and chat, but not for
  Dubbing, Document Translation, Document AI (`/doc-ai/v1`) or the voice library (`/voices`).
- Auth failure is `403` on speech/text/chat, `401` on the others. `429` is rate limiting.

## Models and endpoints

| Task | Model ID | REST endpoint | Python method |
|---|---|---|---|
| Chat | `sarvam-105b` (or `sarvam-105b-conversations`) | `POST /v2/chat/completions` | `client.chat.completions_v2` |
| Speech to text | `saaras:v4` | `POST /speech-to-text` (multipart) | `client.speech_to_text.transcribe` |
| Text to speech | `bulbul:v4-flash` | `POST /text-to-speech` | `client.text_to_speech.convert` |
| Translation | Mayura | `POST /translate` | `client.text.translate` |

JS client: `new SarvamAIClient({ apiSubscriptionKey })`, same methods in camelCase
(`chat.completionsV2`, `speechToText.transcribe`, `textToSpeech.convert`, `text.translate`).

## Python starter

```python
from sarvamai import SarvamAI
from sarvamai.play import save

client = SarvamAI()

r = client.chat.completions_v2(
    model="sarvam-105b",
    messages=[{"role": "user", "content": "Explain CDPs in Hindi in 2 lines"}],
    max_tokens=500,
)
print(r.choices[0].message.content)

r = client.speech_to_text.transcribe(
    file=open("audio.wav", "rb"), model="saaras:v4", mode="transcribe"
)  # modes: transcribe, translate, verbatim, translit, codemix
print(r.transcript)

audio = client.text_to_speech.convert(
    text="नमस्ते, आप कैसे हैं?", language_code="hi-IN",
    model="bulbul:v4-flash", speaker="simran_en_customer",
)
save(audio, "output.wav")

r = client.text.translate(
    input="Your order has shipped.", source_language_code="auto",
    target_language_code="hi-IN", speaker_gender="Male",
)
print(r.translated_text)
```

## Gotchas

- Always set `max_tokens` on V2 chat; reasoning tokens count against it.
- Final streaming chunk has an empty `choices` array.
- Tool-call `arguments` is a JSON string. `n` must be 1.
- REST TTS returns base64 in `audios`; decode before saving.
- If `model` is omitted on TTS, the default is the older `bulbul:v3`.
- OpenAI SDK `base_url` is not documented. `https://api.sarvam.ai/v2` with Bearer auth
  is an unverified guess from the endpoint path.

## Useful links

- Quickstart: https://docs.sarvam.ai/api/getting-started/quickstart
- Docs index for agents: https://docs.sarvam.ai/llms.txt
- OpenAPI spec: https://docs.sarvam.ai/openapi/apis.json
- Docs MCP server: https://docs.sarvam.ai/_mcp/server
- Examples: https://github.com/sarvamai/sarvam-ai-cookbook/tree/main/examples
- Pricing: https://docs.sarvam.ai/api/getting-started/pricing (₹100 free credit on signup)

## Next steps

1. Create the key and run the starter to confirm each call works.
2. Confirm the OpenAI-compatible `base_url` if the OpenAI SDK is preferred.
3. Pick the use case and build from there.
