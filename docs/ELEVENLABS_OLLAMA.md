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
   - CALLER_OTP_SECRET as a separate random 32+ character secret, plus Twilio credentials/from-number if enabling inbound caller verification
3. Deploy AEGIS behind HTTPS. Do not expose Ollama's port 11434. Only the AEGIS gateway route should be reachable by ElevenLabs.
4. In the ElevenLabs Agent's LLM settings, choose Custom LLM:
   - Server URL: https://YOUR_AEGIS_HOST/elevenlabs/v1/chat/completions
   - Model ID: qwen2.5:7b
   - API key: create an ElevenLabs secret with the exact value of ELEVENLABS_LLM_API_KEY
5. Configure the ElevenLabs agent's phone/SIP channel. Configure its native transfer_to_number system tool for approved staff numbers, then place a real test call and verify the transfer reaches the intended person.
6. Only after that test should ELEVENLABS_TRANSFER_CONFIGURED=true be set. This flag is a release assertion, not a substitute for testing.

## Allowlisted AEGIS webhook tools

Configure each webhook tool with POST, a JSON body, and `Authorization: Bearer ELEVENLABS_TOOLS_API_KEY`. The `caller_phone` and `conversation_id` fields below must be bound to ElevenLabs system dynamic variables, not described as parameters for the model to fill:

- `caller_phone`: `dynamic_variable: system__caller_id`.
- `conversation_id`: `dynamic_variable: system__conversation_id`.

ElevenLabs supplies `system__conversation_id` as the conversation identifier and `system__caller_id` when a telephony caller number is available. If the caller ID is absent, AEGIS fails closed. Do not substitute `system__user_id`; ElevenLabs documents that it is client-provided and not authentication. These OTP and protected-record tools are for **inbound phone calls only**: on outbound calls, `system__caller_id` is the business number rather than the person being called. Do not attach these tools to outbound agents until direction-aware caller-number resolution is implemented.

Available tools:

- `list_services`: no body parameters.
- `check_availability`: `service_id`, `window_start`, `window_end`, `tz`; optional `location_id` and `provider_id`.
- `search_faq`: `query`; optional `language`.
- `list_locations`: no body parameters.
- `book_appointment`: `service_id`, `start_iso`, `contact.name`, `contact.returning`; optional `contact.email`, `notes`, `location_id`, `provider_id`; also include the two system-bound fields. The server replaces `contact.phone` with the platform caller number.
- `request_caller_verification`: only the two system-bound fields. AEGIS sends a six-digit code by Twilio SMS; the code is never returned by the tool.
- `verify_caller_verification`: the two system-bound fields plus `code` (a six-digit code spoken by the caller). Successful verification is bound to that tenant, ElevenLabs conversation ID and complete caller phone number for 15 minutes.
- `lookup_appointment`: the two system-bound fields; no phone parameter is needed. AEGIS uses the platform caller number after OTP verification.
- `reschedule_appointment`: the two system-bound fields plus `appointment_id` and `new_start_iso`.
- `cancel_appointment`: the two system-bound fields plus `appointment_id`; optional `reason`.
- `leave_waitlist`: the two system-bound fields plus `waitlist_id`.

Example webhook `request_body_schema` property definitions (repeat these on every OTP or protected-record tool):

```json
{
  "caller_phone": { "type": "string", "dynamic_variable": "system__caller_id" },
  "conversation_id": { "type": "string", "dynamic_variable": "system__conversation_id" }
}
```

For `verify_caller_verification`, add `code` as a model-filled string with a description such as `The six-digit verification code the caller just provided`. For the protected tools, only expose the additional parameters listed above. Never make the phone number or conversation ID model-filled fields.

Existing appointment lookup, rescheduling, cancellation and waitlist removal are now exposed only after a successful OTP in the same conversation and for the same full phone number. The gateway removes the system-bound fields before schema validation and never trusts a caller-supplied phone for lookup. Appointment responses are reduced to operational fields and omit phone, email and free-text notes.

OTP delivery requires `CALLER_OTP_SECRET` (at least 32 characters) and configured Twilio credentials/from-number. The OTP challenge expires after five minutes, permits five verification attempts, and is limited to three sends per phone per 15 minutes. A successful code grants a 15-minute verification window. Twilio SMS charges may apply. Unit tests mock SMS; they do not send real messages.

New appointment booking is still blocked for healthcare/PHI-configured tenants until production legacy migration, backup/restore, protected retention, consent and residual data-path reviews are independently verified. The business-tool gateway remains single-tenant only until provider-to-tenant routing is implemented.

## Required agent prompt behavior for protected records

Add an instruction equivalent to the following to the ElevenLabs agent prompt:

```text
Before looking up, rescheduling or canceling an existing appointment, or removing a caller from the waitlist:
1. Call request_caller_verification once for this conversation.
2. Tell the caller that a six-digit verification code has been sent to their incoming-call phone number.
3. Ask the caller to provide the code, then call verify_caller_verification with that code.
4. Proceed only when the verification tool returns ok=true. If delivery or verification fails, do not call a protected-record tool; offer a staff callback instead.
5. Never ask for or accept a different phone number as a substitute for the platform caller number.

Do not request OTP for ordinary service, FAQ, location or availability questions, or for a new booking. Never claim that verification succeeded unless the verify tool returned ok=true.
```

## Recording consent boundary

The AEGIS Twilio inbound voice bridge now checks the tenant's `compliance.recording_notice` setting. When enabled, it plays the recording disclosure and requires the caller to press 1 before speech is passed to the AEGIS agent; pressing 2 or not responding ends the call. The decision is stored against the tenant, Twilio CallSid and provider, and expired decisions are purged. This gate controls AEGIS call processing; it does not override any recording policy configured directly in the Twilio Console.

The ElevenLabs Custom LLM gateway does not control ElevenLabs' platform recording toggle and cannot prove that a caller accepted a notice merely because the model says so. Keep ElevenLabs agent recording disabled unless you configure a separate provider-native consent flow that obtains affirmative consent before recording and verify it with a real call. Do not treat the Twilio consent gate as protection for ElevenLabs, Vapi, Retell or other providers. No provider-side recording configuration has been changed by this code.

## Security and limitations

- The LLM and tools gateways each use a separate 32+ character bearer secret, not the general AEGIS admin API key.
- Requests must name the configured model and include a bounded messages array. The gateway overwrites the stream setting to true.
- Requests to any other model are rejected; this prevents accidental use of a paid model through this gateway.
- The tool gateway now provides session-bound OTP caller verification for inbound appointment and waitlist actions. It remains single-tenant only; do not attach these tools to a multi-tenant deployment until provider-to-tenant routing is implemented. Ticket and intake tools are not exposed.
- ElevenLabs Custom LLM is not compatible with ElevenLabs Realtime models. Use the cascaded/custom-LLM agent configuration.
- This does not make healthcare/PHI processing safe. Existing encryption, retention and provider-side recording consent blockers remain. Stripe deposit settlement has a signed webhook implementation but still needs live staging verification; paid-deposit refunds are not supported.
