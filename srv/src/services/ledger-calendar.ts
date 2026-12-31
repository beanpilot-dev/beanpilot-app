/** Resolve a browser time zone once per turn using the server's clock.
 * The server's own local timezone must never determine a user's calendar day.
 */
export function ledgerDay(timeZone: unknown, now = new Date()): string | null {
  if (timeZone === undefined) return now.toISOString().slice(0, 10);
  if (typeof timeZone !== "string" || !timeZone || timeZone.length > 128 || timeZone.trim() !== timeZone) return null;
  try {
    const parts = new Intl.DateTimeFormat("en", {
      timeZone, calendar: "gregory", numberingSystem: "latn", year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(now);
    const { year, month, day } = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
    return `${year}-${month}-${day}`;
  } catch {
    return null;
  }
}
