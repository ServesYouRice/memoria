/**
 * Which process this is, for the start-up check in `env.ts`. It is set by the
 * entry script, not by a variable, so no setting can switch a check off.
 */
export type ProcessRole = "full" | "sync";

let current: ProcessRole = "full";

export function setProcessRole(role: ProcessRole) {
  current = role;
}

export function processRole(): ProcessRole {
  return current;
}
