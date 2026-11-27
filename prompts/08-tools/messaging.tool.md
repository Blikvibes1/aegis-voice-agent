# TOOL — messaging

send_confirmation({ appointment_id, channel: "sms" | "email" })
send_link({ phone, link_type: "deposit" | "intake" | "pay" | "map" })
send_sms({ phone, template_id, vars })

Do not read long URLs aloud. "I just texted you the link."
