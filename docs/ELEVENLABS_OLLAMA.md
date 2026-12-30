# ElevenLabs Agents + free local Ollama

AEGIS uses a local Ollama model as its default LLM and ElevenLabs Agents as the preferred voice platform. This avoids per-token hosted LLM charges. Ollama inference still uses the CPU/RAM/GPU of the machine running Ollama; ElevenLabs voice/telephony usage remains subject to the user's ElevenLabs plan and limits.

## Architecture

1. ElevenLabs Agents handles speech recognition, turn-taking and voice output.
2. ElevenLabs Custom LLM sends OpenAI-compatible streaming chat-completion requests to AEGIS.
3. AEGIS authenticates a dedicated bearer secret, locks requests to the configured local Ollama model, and streams the response back to ElevenLabs.
4. Ollama stays on the private application network. Do not expose port 11434 directly to the public internet.
5. AEGIS business actions are connected separately as ElevenLabs webhook tools. Only expose the specific operations that have been secured and tested; caller identity must be verified before appointment, waitlist or ticket changes.

ElevenLabs requires a streaming Server-Sent Events response for Custom LLM integrations. The gateway forwards requests to Ollama's OpenAI-compatible /v1/chat/completions endpoint and enforces stream=true.

## Setup

1. Install Ollama on the same host or private network as AEGIS and pull the configured model: ollama pull qwen2.5:7b.
2. Set these server environment variables:
   - LLM_PROVIDER=ollama
   - LLM_MODEL=qwen2.5:7b
   - LLM_BASE_URL=http://127.0.0.1:11434/v1 (or the private Ollama address reachable from AEGIS)
   - ELEVENLABS_LLM_API_KEY to a random secret of at least 32 characters
   - ELEVENLABS_TOOLS_API_KEY to a separate random secret of at least 32 characters
   - ELEVENLABS_AGENT_ID after the agent is created
3. Deploy AEGIS behind HTTPS. Do not expose Ollama's port 11434. Only the AEGIS gateway route should be reachable by ElevenLabs.
4. In the ElevenLabs Agent's LLM settings, choose Custom LLM:
   - Server URL: https://YOUR_AEGIS_HOST/elevenlabs/v1/chat/completions
   - Model ID: qwen2.5:7b
   - API key: create an ElevenLabs secret with the exact value of ELEVENLABS_LLM_API_KEY
5. Configure the ElevenLabs agent's phone/SIP channel. Configure its native transfer_to_number system tool for approved staff numbers, then place a real test call and verify the transfer reaches the intended person.
6. Only after that test should ELEVENLABS_TRANSFER_CONFIGURED=true be set. This flag is a release assertion, not a substitute for testing.

## Allowlisted AEGIS webhook tools

Configure each webhook tool with POST, a JSON body, and Authorization: Bearer ELEVENLABS_TOOLS_API_KEY. Only these tools are currently exposed:

- list_services: no body parameters.
- check_availability: service_id, window_start, window_end, tz; optional location_id and provider_id.
- search_faq: query; optional language.
- list_locations: no body parameters.
- book_appointment: service_id, start_iso, contact.name, contact.returning; optional contact.email, notes, location_id and provider_id. Also bind caller_phone to the ElevenLabs system variable system__caller_id. The server replaces contact.phone with this platform-provided caller number.

Existing appointment lookup, rescheduling, cancellation, contact enumeration, waitlist enumeration, intake and CRM mutation are intentionally not exposed to ElevenLabs yet. New appointment booking is also blocked for healthcare/PHI-configured tenants until field-level encryption and protected retention are implemented. Caller ID alone is not treated as proof of identity for accessing existing records. The business-tool gateway is single-tenant only until provider-to-tenant routing is implemented; multi-tenant requests fail closed.

## Security and limitations

- The LLM and tools gateways each use a separate 32+ character bearer secret, not the general AEGIS admin API key.
- Requests must name the configured model and include a bounded messages array. The gateway overwrites the stream setting to true.
- Requests to any other model are rejected; this prevents accidental use of a paid model through this gateway.
- The gateway does not yet provide tenant-specific tool authorization or caller identity. Do not attach sensitive booking, waitlist, ticket or intake webhook tools until their identity and authorization flow is implemented.
- ElevenLabs Custom LLM is not compatible with ElevenLabs Realtime models. Use the cascaded/custom-LLM agent configuration.
- This does not make healthcare/PHI processing safe. Existing encryption, retention, consent and payment release blockers still apply.
