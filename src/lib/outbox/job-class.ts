/** Keep authentication mail independent of bulk mail and heavy jobs. */
export const URGENT_MAIL_TYPES = [
  "email.password-reset",
  "email.verification",
  "email.registration-invite",
] as const;

export function outboxJobClass(type: string): "urgentMail" | "background" {
  return (URGENT_MAIL_TYPES as readonly string[]).includes(type)
    ? "urgentMail"
    : "background";
}
