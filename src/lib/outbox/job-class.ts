/** Keep authentication mail independent of bulk mail and heavy jobs. */
export const URGENT_MAIL_TYPES = [
  "email.password-reset",
  "email.verification",
  "email.registration-invite",
] as const;

/** Mail cannot be called back once a server has it. */
export function isMailJob(type: string): boolean {
  return type.startsWith("email.");
}

export function outboxJobClass(type: string): "urgentMail" | "background" {
  return (URGENT_MAIL_TYPES as readonly string[]).includes(type)
    ? "urgentMail"
    : "background";
}
