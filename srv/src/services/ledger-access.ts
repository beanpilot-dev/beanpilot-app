import { z } from "zod";
import type { LedgerPayload } from "./agent.js";

const actionGrant = z.object({
  execution_spec: z.object({ runtime_binding: z.object({ management_id: z.string().regex(/^[a-f0-9]{32}$/) }) }),
});

export function approvedVersion(action: unknown): string | null {
  const parsed = actionGrant.safeParse(action);
  return parsed.success ? parsed.data.execution_spec.runtime_binding.management_id : null;
}

export function ledgerLayout({ entry_path, sidecar_main_path, sidecar_write_dir }: LedgerPayload) {
  return { entry_path, sidecar_main_path, sidecar_write_dir };
}

export function runtimeLedger(ledger: LedgerPayload) {
  return { ...ledgerLayout(ledger), management_id: ledger.management_id ?? null };
}
