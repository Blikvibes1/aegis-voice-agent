import { z } from "zod";
import { extraToolDefinitions } from "./extra-schemas.js";

export const listServices = z.object({}).strict();

export const checkAvailability = z
  .object({
    service_id: z.string().min(1),
    location_id: z.string().optional(),
    provider_id: z.string().optional(),
    window_start: z.string().min(1),
    window_end: z.string().min(1),
    tz: z.string().min(1),
  })
  .strict();

export const bookAppointment = z
  .object({
    service_id: z.string().min(1),
    start_iso: z.string().min(1),
    location_id: z.string().optional(),
    provider_id: z.string().optional(),
    contact: z
      .object({
        name: z.string().min(1),
        phone: z.string().min(5).refine((value) => value.replace(/\D/g, "").length >= 7, "A valid phone number is required"),
        email: z.string().email().optional(),
        returning: z.boolean(),
      })
      .strict(),
    notes: z.string().max(500).optional(),
  })
  .strict();

export const lookupAppointment = z
  .object({
    phone: z.string().min(5).refine((value) => value.replace(/\D/g, "").length >= 7, "A valid phone number is required"),
    name: z.string().optional(),
    near_date: z.string().optional(),
  })
  .strict();

export const rescheduleAppointment = z
  .object({
    appointment_id: z.string().min(1),
    new_start_iso: z.string().min(1),
  })
  .strict();

export const cancelAppointment = z
  .object({
    appointment_id: z.string().min(1),
    reason: z.string().max(300).optional(),
  })
  .strict();

export const findContact = z
  .object({
    phone: z.string().min(5).refine((value) => value.replace(/\D/g, "").length >= 7, "A valid phone number is required").optional(),
    email: z.string().email().optional(),
  })
  .strict()
  .refine((value) => Boolean(value.phone || value.email), "A phone number or email is required");

export const upsertContact = z
  .object({
    phone: z.string().min(5).refine((value) => value.replace(/\D/g, "").length >= 7, "A valid phone number is required"),
    name: z.string().min(1),
    email: z.string().email().optional(),
    tags: z.array(z.string()).optional(),
    fields: z.record(z.string(), z.string()).optional(),
  })
  .strict();

export const scoreLead = z
  .object({
    contact_id: z.string().min(1),
    answers: z.record(z.string(), z.string()),
    intent: z.string().min(1),
  })
  .strict();

export const updateCrm = z
  .object({
    contact_id: z.string().min(1),
    outcome: z.enum([
      "booked",
      "rescheduled",
      "canceled",
      "qualified_unbooked",
      "disqualified",
      "message",
      "transferred",
      "abandoned",
      "emergency",
    ]),
    summary: z.string().min(1).max(600),
    next_action: z.string().max(300).optional(),
  })
  .strict();

export const sendConfirmation = z
  .object({
    appointment_id: z.string().min(1),
    channel: z.enum(["sms", "email", "both"]),
  })
  .strict();

export const transferCall = z
  .object({
    staff_id: z.string().min(1),
    summary: z.string().min(1).max(500),
  })
  .strict();

export const endCall = z
  .object({
    reason: z.string().min(1).max(200),
  })
  .strict();

export const toolDefinitions = [
  {
    type: "function" as const,
    function: {
      name: "list_services",
      description: "List bookable services with durations and ids.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "check_availability",
      description: "Return open slots for a service in a time window.",
      parameters: {
        type: "object",
        properties: {
          service_id: { type: "string" },
          location_id: { type: "string" },
          provider_id: { type: "string" },
          window_start: { type: "string", description: "ISO datetime" },
          window_end: { type: "string", description: "ISO datetime" },
          tz: { type: "string" },
        },
        required: ["service_id", "window_start", "window_end", "tz"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "book_appointment",
      description: "Book a confirmed slot. Only call after check_availability.",
      parameters: {
        type: "object",
        properties: {
          service_id: { type: "string" },
          start_iso: { type: "string" },
          location_id: { type: "string" },
          provider_id: { type: "string" },
          contact: {
            type: "object",
            properties: {
              name: { type: "string" },
              phone: { type: "string" },
              email: { type: "string" },
              returning: { type: "boolean" },
            },
            required: ["name", "phone", "returning"],
            additionalProperties: false,
          },
          notes: { type: "string" },
        },
        required: ["service_id", "start_iso", "contact"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "lookup_appointment",
      description: "Find existing appointments by phone.",
      parameters: {
        type: "object",
        properties: {
          phone: { type: "string" },
          name: { type: "string" },
          near_date: { type: "string" },
        },
        required: ["phone"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "reschedule_appointment",
      description: "Move an existing appointment to a new start time.",
      parameters: {
        type: "object",
        properties: {
          appointment_id: { type: "string" },
          new_start_iso: { type: "string" },
        },
        required: ["appointment_id", "new_start_iso"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "cancel_appointment",
      description: "Cancel an existing appointment.",
      parameters: {
        type: "object",
        properties: {
          appointment_id: { type: "string" },
          reason: { type: "string" },
        },
        required: ["appointment_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "find_contact",
      description: "Look up a CRM contact by phone or email.",
      parameters: {
        type: "object",
        properties: {
          phone: { type: "string" },
          email: { type: "string" },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "upsert_contact",
      description: "Create or update a CRM contact.",
      parameters: {
        type: "object",
        properties: {
          phone: { type: "string" },
          name: { type: "string" },
          email: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
          fields: { type: "object", additionalProperties: { type: "string" } },
        },
        required: ["phone", "name"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "score_lead",
      description: "Score a lead from discovery answers.",
      parameters: {
        type: "object",
        properties: {
          contact_id: { type: "string" },
          answers: { type: "object", additionalProperties: { type: "string" } },
          intent: { type: "string" },
        },
        required: ["contact_id", "answers", "intent"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "update_crm",
      description: "Write call outcome and summary to CRM.",
      parameters: {
        type: "object",
        properties: {
          contact_id: { type: "string" },
          outcome: {
            type: "string",
            enum: [
              "booked",
              "rescheduled",
              "canceled",
              "qualified_unbooked",
              "disqualified",
              "message",
              "transferred",
              "abandoned",
              "emergency",
            ],
          },
          summary: { type: "string" },
          next_action: { type: "string" },
        },
        required: ["contact_id", "outcome", "summary"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "send_confirmation",
      description: "Send SMS or email confirmation for a booking.",
      parameters: {
        type: "object",
        properties: {
          appointment_id: { type: "string" },
          channel: { type: "string", enum: ["sms", "email", "both"] },
        },
        required: ["appointment_id", "channel"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "transfer_call",
      description: "Warm-transfer the call to a staff member.",
      parameters: {
        type: "object",
        properties: {
          staff_id: { type: "string" },
          summary: { type: "string" },
        },
        required: ["staff_id", "summary"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "end_call",
      description: "End the call cleanly with a reason for logging.",
      parameters: {
        type: "object",
        properties: {
          reason: { type: "string" },
        },
        required: ["reason"],
        additionalProperties: false,
      },
    },
  },
] as const;

export const allToolDefinitions = [...toolDefinitions, ...extraToolDefinitions];

export type ToolName = (typeof allToolDefinitions)[number]["function"]["name"];
