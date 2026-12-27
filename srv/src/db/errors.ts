/** Drizzle wraps PostgreSQL errors in `cause`; inspect only code/constraint. */
export function isUniqueConstraintViolation(error: unknown, constraint: string): boolean {
  const seen = new Set<unknown>();
  while (error && typeof error === "object" && !seen.has(error)) {
    seen.add(error);
    const value = error as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (value.code === "23505" && value.constraint === constraint) return true;
    error = value.cause;
  }
  return false;
}
