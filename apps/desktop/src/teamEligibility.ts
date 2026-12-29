import type { TeamIneligibilityReason } from "./session";

export const teamIneligibilityLabels: Record<TeamIneligibilityReason, string> = {
  configuration_cleared: "configuration cleared",
  resident_inactive: "Resident inactive",
  resident_suspended: "Resident suspended",
  resident_retired: "Resident retired",
  model_activation_unavailable: "bound model activation unavailable",
};
