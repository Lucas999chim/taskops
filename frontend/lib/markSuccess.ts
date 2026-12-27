export type MarkSuccessAccess = {
  inProgress: boolean;
  debug?: boolean;
  dryRun?: boolean;
  status?: string | null;
  permissions?: readonly string[] | null;
  legacyMutate?: boolean;
};

function canOverrideRun(access: MarkSuccessAccess): boolean {
  if (access.inProgress) return false;
  if (access.debug === true || access.dryRun === true) return false;
  if (access.legacyMutate === true) return true;
  return (access.permissions ?? []).includes("task.mark_success");
}

/** Node-level Mark Success applies to finished formal runs only. */
export function canMarkNodeSuccess(access: MarkSuccessAccess): boolean {
  return canOverrideRun(access);
}

/** Run-level Mark Success also hides once the run already succeeded. */
export function canMarkRunSuccess(access: MarkSuccessAccess): boolean {
  return canOverrideRun(access) && access.status !== "success";
}
