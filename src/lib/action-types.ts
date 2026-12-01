import type { Key } from "@/lib/i18n";

/** Result returned by every server action to its form. `ts` re-triggers toasts. */
export type ActionState = {
  ok: boolean;
  messageKey?: Key;
  message?: string;
  errors?: Record<string, string>; // field name -> translation key
  ts: number;
} | null;

export type FormAction = (prev: ActionState, formData: FormData) => Promise<ActionState>;

