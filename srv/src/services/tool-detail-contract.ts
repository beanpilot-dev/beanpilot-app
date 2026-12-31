import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import catalog from "./ledger-tools.json" with { type: "json" };

// This is a separate, display-only protocol. A model tool schema or a sealed
// action is never an acceptable projection for a browser or a database row.
const unsafeText = [
  /\d{4}-\d{1,2}-\d{1,2}\s*(?:(?:open|close|commodity|pad|balance|txn|note|event|query|price|document|custom)\b|[A-Z*?!&#%](?=\s|"))/i,
  /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069{}\\@]|^\s*\[/u,
  /:\/\/|(?<!\s)\/|\/(?!\s)|\.(?:bean(?:count)?|pem|key|git)\b/i,
  /sk[-_]|gh[opsur]_|github_pat_|AIza|AKIA|eyJ[A-Za-z0-9_-]+\.|-----BEGIN|[A-Za-z0-9_=-]{40,}/i,
  /bearer|password|authorization|cookie|secret|api[_ -]?key|token|private[_ -]?key|credential|oauth|signature/i,
  /opaque_payload|execution_spec|pending_action|runtime_seal|approval_proof|base64/i,
  /chain[_ -]?of[_ -]?thought|reasoning|<think|system[_ -]?prompt|traceback|exception|stderr|stdout/i,
];
const text = z.string().refine(value => [...value].length <= 2048 && !unsafeText.some(pattern => pattern.test(value)));
const count = z.number().int().nonnegative();
const date = z.iso.date().nullable();
const flag = z.boolean();
const list = <T extends z.ZodType>(item: T) => z.array(item).max(32);
const fields = <T extends z.ZodRawShape>(shape: T) => z.object(shape).partial();
const kind = z.enum(catalog.ledger_directives.inputSchema.properties.kind.anyOf[0].enum!);
const op = z.enum(["insert", "replace", "delete"]);
const ref = z.string().regex(/^dir1_[a-f0-9]{64}$/);
const operations = list(fields({ op, ref, date, kind, accounts: list(text) }));
const attachment = z.string().regex(/^att_[0-9]{1,3}$/);
const instrument = z.union([z.string().regex(/^[A-Za-z]{3}\/[A-Za-z]{3}$/), text]);
const privateQuery = /(?:\b|_)meta(?:data)?\b|\b(?:filename|location|lineno|source|filepath|path)\b|#notes\b|"notes"/i;
const argsPage = { offset: count, limit: count };
const ok = { status: z.literal("ok") };
const page = { ...ok, count, total: count, truncated: flag, offset: count };
const amount = { number: text, currency: text };
const cost = fields({ ...amount, date, label: text.nullable() }).nullable();
// The ledger tool's "summary" is a source line. Strip it from both fresh and stored events.
const directive = { kind, date, editable: flag };
const counts = {
  operation_count: count, transaction_count: count, historical_edit_count: count,
  assertion_count: count, account_closure_count: count, error_count: count,
};

// Arbitrary BQL aliases are not trusted as object keys.
const columns = [
  "date", "year", "month", "day", "account", "currency", "number", "amount", "payee", "narration", "flag",
  "units", "position", "balance", "cost", "price", "weight", "count", "total", "sum", "value", "quantity",
  "net", "income", "expenses", "assets", "liabilities", "equity", "actual", "expected", "difference",
  "tolerance", "discrepancy", "sum(position)", "sum(units)", "sum(number)", "count(*)",
];
const unsafeColumn = /constructor|prototype|toString|valueOf|hasOwnProperty|isPrototypeOf|propertyIsEnumerable|toLocaleString|cells|meta|path|file|source|line(?:no|number)|digest|prompt|reasoning|thought|attachment|grant|payload|token|key|header|credential|message|content|diff|directive|guide|error|trace|log|raw|private|internal|system|auth|json|url|uri|id$/i;
const column = text.regex(/^[A-Za-z][A-Za-z0-9_]{0,47}$/).refine(name => !unsafeColumn.test(name));
const query = { count, rows: list(fields({
  ...Object.fromEntries(columns.map(name => [name, text.nullable()])),
  cells: list(z.object({ column, value: text })),
})) };
const impactPage = <T extends z.ZodRawShape>(shape: T) => fields({ total: count, truncated: flag, rows: list(fields(shape)) });
const change = { account: text, currency: text, before: text, after: text, delta: text };
const assertion = fields({ target: text, actual: text, tolerance: text, difference: text, passed: flag }).nullable();
const impact = fields({
  positions: impactPage({ ...change, cost }), padding: impactPage({ ...change, date }),
  assertions: impactPage({ date, account: text, currency: text, occurrence: count, before: assertion, after: assertion }),
});
const schemas = {
  ledger_status: {
    args: fields({ include_guide: flag }),
    result: fields({ ...ok, preflight: fields({ status: z.enum(["CLEAN", "BALANCE_ERRORS", "UNCHECKED"]), error_count: count }),
      ledger: fields({ included_file_count: count, operating_currencies: list(text), as_of: date,
        booking: text, processing_mode: z.enum(["default", "raw"]) }) }),
  },
  ledger_accounts: {
    args: fields({ ...argsPage, query: text.nullable(), account_type: text.nullable(), as_of: date,
      status: z.enum(["open", "closed", "all"]) }),
    result: fields({ ...page, as_of: date, rows: list(fields({
      account_name: text, display_name: text.nullable(), status: z.enum(["open", "closed", "not_yet_open"]),
      open_date: date, close_date: date, declared_currencies: list(text), has_postings: flag, within_conversation_scope: flag,
    })) }),
  },
  ledger_directives: {
    args: fields({ ...argsPage, kind: kind.nullable(), account: text.nullable(), descendants: flag,
      date_from: date, date_to: date }),
    result: fields({ ...page, rows: list(fields(directive)) }),
  },
  ledger_get_directive: {
    args: fields({ ref }),
    result: fields({ ...ok, entry: fields({ ...directive, accounts: list(text),
      postings: list(fields({ account: text, units: fields(amount).nullable(), price: text.nullable() })) }) }),
  },
  ledger_inventory: {
    args: fields({ account: text, currency: text.nullable(), descendants: flag, before: date }),
    result: fields({ ...ok, account: text, before: date, descendants: flag, positions: list(fields({
      ...amount, account: text, cost,
    })) }),
  },
  ledger_query: { args: fields({ bql: text }), result: fields({ ...ok, ...query }) },
  ledger_simulate: {
    args: fields({ operations, bql: text.nullable() }),
    result: fields({ ...ok, validation: fields({ ...counts, status: z.enum(["validated", "failed"]) }),
      query: fields(query).nullable(), impact: impact.nullable() }),
  },
  prepare_change_set: {
    args: fields({ operations }),
    result: fields({ validation: fields({ ...counts, status: z.literal("validated"), error_count: z.literal(0) }),
      items: list(fields({ kind, type: op })) }),
  },
  prepare_guide_change: {
    args: fields({ action: z.enum(["add", "remove", "replace", "clear"]) }), result: fields({}),
  },
  attachment_read: {
    args: fields({ attachment_id: attachment, offset_line: count, limit_lines: count }),
    result: fields({ status: z.literal("SUCCESS"), offset_line: count, end_line: count, total_lines: count, truncated: flag }),
  },
  attachment_search: {
    args: fields({ attachment_id: attachment, max_matches: count }),
    result: fields({ status: z.literal("SUCCESS"), match_count: count, truncated: flag }),
  },
  market_fetch_price: {
    args: fields({ instrument }),
    result: fields({ status: z.literal("SUCCESS"), instrument, price: z.number(),
      quote_currency: text, provider: text, effective_date: date, effective_at: text.nullable(),
      freshness: z.enum(["daily", "intraday", "previous_close"]).nullable() }),
  },
};
const errorCode = z.enum([
  "INVALID_ARGUMENTS", "CONCURRENT_REVISION", "BQL_COLUMNS", "BQL_LIMIT_EXCEEDED", "BQL_FAILED",
  "LEDGER_INVALID", "LEDGER_UNAVAILABLE", "VALIDATION_FAILED", "UNKNOWN_ACCOUNT", "ATTACHMENT_NOT_FOUND",
  "INVALID_OFFSET", "INVALID_LIMIT", "INVALID_QUERY", "ATTACHMENT_UNAVAILABLE", "INVALID_INSTRUMENT",
  "INVALID_FX_PAIR", "PROVIDER_UNAVAILABLE", "PROVIDER_INVALID_RESPONSE", "unchanged_rejected_input",
  "separate_preparation_required", "CONVERSATION_SCOPE", "DUPLICATE_TARGET", "INVALID_SOURCE",
  "DOCUMENT_UNAVAILABLE", "STALE_DIRECTIVE", "LAYOUT_INVALID", "NO_CHANGE", "REVIEW_LIMIT", "WRITE_DISABLED",
  "INVALID_DIRECTIVE", "UNSUPPORTED_VALIDATION_MODE", "INVALID_CANDIDATE", "KIND_MISMATCH",
  "READ_ONLY_DIRECTIVE", "STALE_REVISION", "UNSUPPORTED_CONTROL", "INPUT_TOO_LARGE", "RESULT_TOO_LARGE",
]);
const failure = fields({ status: z.enum(["repairable_error", "ERROR"]), error: errorCode, error_code: errorCode });
const sequence = z.number().int().positive().max(2147483647);
const envelope = z.object({
  type: z.literal("tool_detail"), version: z.literal(1), run_id: z.string(),
  start_sequence: sequence, end_sequence: sequence, tool_name: z.enum(Object.keys(schemas) as (keyof typeof schemas)[]),
  outcome: z.enum(["returned", "failed", "approval_required", "guide_suggestion"]), truncated: flag,
  arguments: z.unknown(), result: z.unknown(),
});

export type ToolDetail = z.infer<typeof envelope> & { workflow_id?: string };
export const maxToolCalls = 32;
export const maxToolBytes = 128 * 1024;
export const maxDetailBytes = 16 * 1024;

function withoutField(value: unknown, key: "bql" | "rows") {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const copy = { ...value };
  Reflect.deleteProperty(copy, key);
  return copy;
}

// Re-project on reads as well. Unknown fields disappear and a malformed
// optional event cannot invalidate the chat, receipt or remaining details.
export function projectToolDetail(raw: unknown, runId: string): ToolDetail | null {
  try {
    if (Buffer.byteLength(JSON.stringify(raw)) > maxDetailBytes) return null;
    const parsed = envelope.safeParse(raw);
    if (!parsed.success) return null;
    const event = parsed.data;
    const { tool_name: name, outcome } = event;
    if (event.run_id !== runId || event.start_sequence >= event.end_sequence) return null;
    if (outcome !== "failed" && outcome !== (name === "prepare_change_set" ? "approval_required"
      : name === "prepare_guide_change" ? "guide_suggestion" : "returned")) return null;
    // Drop the whole query and its rows before validation, even when an alias
    // looks harmless. Keep counts and independent simulation impacts.
    let input = event.arguments;
    let output = event.result;
    if ((name === "ledger_query" || name === "ledger_simulate") && input && typeof input === "object"
      && "bql" in input && typeof input.bql === "string" && privateQuery.test(input.bql)) {
      input = withoutField(input, "bql");
      if (name === "ledger_query") output = withoutField(output, "rows");
      else if (output && typeof output === "object" && "query" in output) {
        output = { ...output, query: withoutField(output.query, "rows") };
      }
    }
    const args = schemas[name].args.safeParse(input);
    const result = (outcome === "failed" ? failure : schemas[name].result).safeParse(output);
    if (!args.success || !result.success) return null;
    if ((name === "ledger_query" || name === "ledger_simulate") && (!("bql" in args.data) || !args.data.bql)) {
      // If the source query could not be displayed, do not trust a seemingly
      // harmless alias for a metadata or source-file result.
      const page = name === "ledger_query" ? result.data : "query" in result.data ? result.data.query : null;
      if (page && typeof page === "object" && "rows" in page) return null;
    }
    return {
      ...event, arguments: args.data, result: result.data,
      truncated: event.truncated || !isDeepStrictEqual(args.data, event.arguments) || !isDeepStrictEqual(result.data, event.result),
    };
  } catch {
    return null;
  }
}
