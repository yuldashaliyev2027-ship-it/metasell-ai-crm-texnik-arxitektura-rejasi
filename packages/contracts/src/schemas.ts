import { z } from "zod";

export const uuid = z.string().uuid();

export const STAGE_TYPES = ["open", "won", "lost"] as const;
export const TASK_TYPES = ["call", "meeting", "follow_up", "message", "custom"] as const;
export const REQUIREMENT_TYPES = ["required", "min_value", "regex", "has_task", "has_call"] as const;
export const LEAD_PATCHABLE_FIELDS = ["amount", "loss_reason", "title", "currency"] as const;

export const CreateContactSchema = z.object({
  full_name: z.string().trim().min(1).max(200),
  phone: z.string().trim().min(5).max(30).optional(),
  email: z.string().email().max(254).optional(),
  telegram_id: z.number().int().positive().optional(),
  company_id: uuid.optional(),
});
export type CreateContact = z.infer<typeof CreateContactSchema>;

export const CreateLeadSchema = z.object({
  pipeline_id: uuid,
  stage_id: uuid,
  contact_id: uuid.optional(),
  title: z.string().trim().min(1).max(300),
  amount: z.number().nonnegative().max(1e12).default(0),
  currency: z.string().length(3).toUpperCase().default("UZS"),
  source_channel: z.enum(["meta_lead_ads", "telegram", "instagram", "whatsapp", "sip", "web_form", "excel"]),
  source_ref_id: z.string().max(200).optional(),
  owner_id: uuid.optional(),
});
export type CreateLead = z.infer<typeof CreateLeadSchema>;

export const MoveLeadSchema = z.object({
  to_stage_id: uuid,
  board_position: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  field_patch: z.record(z.string(), z.unknown()).default({}),
});
export type MoveLead = z.infer<typeof MoveLeadSchema>;

export const KanbanQuerySchema = z.object({
  pipeline_id: uuid,
  per_stage: z.coerce.number().int().min(1).max(200).default(50),
});

export const CreateTaskSchema = z.object({
  lead_id: uuid.optional(),
  assignee_id: uuid,
  task_type: z.enum(TASK_TYPES).default("call"),
  title: z.string().trim().min(1).max(300),
  description: z.string().max(5000).optional(),
  due_at: z.string().datetime({ offset: true }),
  priority: z.number().int().min(1).max(3).default(2),
});
export type CreateTask = z.infer<typeof CreateTaskSchema>;

export const StageRequirementSchema = z.object({
  field_key: z.string().min(1).max(100),
  rule_type: z.enum(REQUIREMENT_TYPES),
  rule_config: z.record(z.string(), z.unknown()).default({}),
  error_message: z.record(z.string(), z.string()).default({}),
});
export type StageRequirement = z.infer<typeof StageRequirementSchema>;

export interface MissingField {
  field_key: string;
  rule_type: (typeof REQUIREMENT_TYPES)[number];
  message: string;
}
