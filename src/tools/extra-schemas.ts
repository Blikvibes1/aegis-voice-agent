import { z } from "zod";

export const joinWaitlist = z
  .object({
    contact_name: z.string().min(1),
    contact_phone: z.string().min(5),
    contact_email: z.string().email().optional(),
    contact_id: z.string().optional(),
    service_id: z.string().min(1),
    location_id: z.string().optional(),
    preferred_window_start: z.string().optional(),
    preferred_window_end: z.string().optional(),
    notes: z.string().max(500).optional(),
  })
  .strict();

export const leaveWaitlist = z
  .object({ waitlist_id: z.string().min(1) })
  .strict();

export const listWaitlist = z
  .object({ service_id: z.string().optional() })
  .strict();

export const captureIntake = z
  .object({
    contact_id: z.string().optional(),
    appointment_id: z.string().optional(),
    payer_name: z.string().optional(),
    member_id: z.string().optional(),
    group_number: z.string().optional(),
    reason_for_visit: z.string().max(500).optional(),
    allergies: z.string().max(300).optional(),
    medications: z.string().max(300).optional(),
    consent_recorded: z.boolean().optional(),
    raw_fields: z.record(z.string(), z.string()).optional(),
  })
  .strict();

export const searchFaq = z
  .object({
    query: z.string().min(1).max(300),
    language: z.enum(["en", "es"]).optional(),
  })
  .strict();

export const listLocations = z.object({}).strict();

export const createDepositLink = z
  .object({ appointment_id: z.string().min(1) })
  .strict();

export const createTicket = z
  .object({
    contact_phone: z.string().optional(),
    contact_name: z.string().optional(),
    contact_id: z.string().optional(),
    subject: z.string().min(1).max(200),
    body: z.string().min(1).max(2000),
    source: z.string().optional(),
    assigned_staff_id: z.string().optional(),
  })
  .strict();

export const setLanguage = z
  .object({
    language: z.enum(["en", "es"]),
    contact_id: z.string().optional(),
  })
  .strict();

export const resolveTransfer = z
  .object({
    staff_id: z.string().optional(),
    service_id: z.string().optional(),
    language: z.string().optional(),
    vip: z.boolean().optional(),
    location_id: z.string().optional(),
    summary: z.string().min(1).max(500),
  })
  .strict();

export const extraToolDefinitions = [
  {
    type: "function" as const,
    function: {
      name: "join_waitlist",
      description: "Add caller to the waitlist for a service when no slot fits.",
      parameters: {
        type: "object",
        properties: {
          contact_name: { type: "string" },
          contact_phone: { type: "string" },
          contact_email: { type: "string" },
          contact_id: { type: "string" },
          service_id: { type: "string" },
          location_id: { type: "string" },
          preferred_window_start: { type: "string" },
          preferred_window_end: { type: "string" },
          notes: { type: "string" },
        },
        required: ["contact_name", "contact_phone", "service_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "leave_waitlist",
      description: "Remove a waitlist entry.",
      parameters: {
        type: "object",
        properties: { waitlist_id: { type: "string" } },
        required: ["waitlist_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "list_waitlist",
      description: "List active waitlist entries, optionally by service.",
      parameters: {
        type: "object",
        properties: { service_id: { type: "string" } },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "capture_intake",
      description:
        "Capture insurance/intake details (payer, member id, reason for visit). Confirm consent when PHI applies.",
      parameters: {
        type: "object",
        properties: {
          contact_id: { type: "string" },
          appointment_id: { type: "string" },
          payer_name: { type: "string" },
          member_id: { type: "string" },
          group_number: { type: "string" },
          reason_for_visit: { type: "string" },
          allergies: { type: "string" },
          medications: { type: "string" },
          consent_recorded: { type: "boolean" },
          raw_fields: { type: "object", additionalProperties: { type: "string" } },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "search_faq",
      description: "Search the practice FAQ knowledge base for an answer.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string" },
          language: { type: "string", enum: ["en", "es"] },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "list_locations",
      description: "List practice locations for multi-site businesses.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "create_deposit_link",
      description: "Create a deposit/payment link for an appointment.",
      parameters: {
        type: "object",
        properties: { appointment_id: { type: "string" } },
        required: ["appointment_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "create_ticket",
      description:
        "Create an after-hours or follow-up ticket for staff (voicemail, callback request).",
      parameters: {
        type: "object",
        properties: {
          contact_phone: { type: "string" },
          contact_name: { type: "string" },
          contact_id: { type: "string" },
          subject: { type: "string" },
          body: { type: "string" },
          source: { type: "string" },
          assigned_staff_id: { type: "string" },
        },
        required: ["subject", "body"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "set_language",
      description: "Switch agent language for this call (en or es).",
      parameters: {
        type: "object",
        properties: {
          language: { type: "string", enum: ["en", "es"] },
          contact_id: { type: "string" },
        },
        required: ["language"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "resolve_transfer",
      description:
        "Choose the best staff member to transfer to by service, language, VIP, or location.",
      parameters: {
        type: "object",
        properties: {
          staff_id: { type: "string" },
          service_id: { type: "string" },
          language: { type: "string" },
          vip: { type: "boolean" },
          location_id: { type: "string" },
          summary: { type: "string" },
        },
        required: ["summary"],
        additionalProperties: false,
      },
    },
  },
] as const;
