// Fail closed: an empty or missing list, or a missing username, allows nothing.
// Exact match after normalising — never prefix or substring, so look-alikes
// such as "thehighzonelab.fr.evil" are refused.
const normalise = (s: string) => s.trim().replace(/^@/, "").toLowerCase();

export function isAllowedUsername(username: string | null | undefined, list: string | undefined): boolean {
  const name = normalise(username ?? "");
  if (!name) return false;
  return (list ?? "")
    .split(",")
    .map(normalise)
    .filter(Boolean)
    .includes(name);
}
