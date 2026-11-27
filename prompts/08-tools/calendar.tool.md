# TOOL — calendar

list_services()
check_availability({ service_id, location_id?, provider_id?, window_start, window_end, tz })
book_appointment({ service_id, start_iso, contact, notes? })
lookup_appointment({ phone, name?, near_date? })
reschedule_appointment({ appointment_id, new_start_iso })
cancel_appointment({ appointment_id, reason? })

Speak only human results. Example: "I have Tuesday at ten or Wednesday at two with Alex."
