// Join gate defaults. Kept in its own module so both db.js and joinGate.js can
// import it without a circular dependency.
export const DEFAULT_JOIN_GATE = {
  enabled: false, // opt-in: this kicks people
  minAccountAgeDays: 0, // 0 = off; 7 is a sensible starting point
  requireJoinRequest: false, // kick accounts that never had a request approved
  flagBanned: false, // kick moderated accounts
  windowMinutes: 15, // how far back to look for joins
  protectedRank: 80, // never gate anyone at or above this rank
  dryRun: true, // safe default; the dashboard flips this off
};

export function joinGateConfigOf(policy) {
  return { ...DEFAULT_JOIN_GATE, ...(policy?.joinGate ?? {}) };
}
