/**
 * Which URLs count as staying on one task's Design surface.
 *
 * Both entry points are valid Design locations: the standalone
 * `/tasks/:id/design` page and the embedded `/tasks/:id?tab=design` workspace
 * tab. A navigation that keeps the destination on either path is not leaving
 * Design; anything else is.
 */
export function isDesignLocation(url: URL, dagId: string): boolean {
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    pathname = url.pathname;
  }
  const path = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  if (path === `/tasks/${dagId}/design`) return true;
  if (path === `/tasks/${dagId}` && url.searchParams.get("tab") === "design") return true;
  if (
    path === "/tasks" &&
    url.searchParams.get("task") === dagId &&
    url.searchParams.get("tab") === "design"
  ) {
    return true;
  }
  return false;
}

export function leavesDesignPath(
  href: string,
  dagId: string,
  origin: string = window.location.origin,
): boolean {
  try {
    const url = new URL(href, origin);
    if (url.origin !== origin) return true;
    return !isDesignLocation(url, dagId);
  } catch {
    return true;
  }
}
