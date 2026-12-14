export function dashboardLink(path: string, team?: string) {
  if (!team) return path;
  const url = new URL(path, "https://dashboard.invalid");
  url.searchParams.set("team", team);
  return `${url.pathname}${url.search}${url.hash}`;
}
