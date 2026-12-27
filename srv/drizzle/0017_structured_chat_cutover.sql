-- One-time, fail-closed rollout check. Do not write legacy data into messages:
-- the old serializer labelled even tool outputs as user messages. Keep the
-- table for rollback. A later release can retire it after the writers drain.
DO $cutover$
BEGIN
  IF to_regclass('history') IS NULL THEN
    RETURN;
  END IF;

  -- A run which consumed a nonempty legacy prefix may already have replaced
  -- that prefix on the next turn. A matching latest snapshot cannot prove it safe.
  IF EXISTS (
    SELECT FROM agent_runs
    WHERE context_manifest->>'assembly_mode' = 'legacy_history'
      AND context_manifest->>'included_message_count' IS DISTINCT FROM '0'
  ) THEN
    RAISE EXCEPTION 'Chat cutover requires reconciliation of legacy prefixes';
  END IF;

  IF EXISTS (
    SELECT FROM history WHERE jsonb_typeof(messages_json) IS DISTINCT FROM 'array'
  ) THEN
    RAISE EXCEPTION 'Chat cutover requires reconciliation of malformed histories';
  END IF;

  IF EXISTS (
    WITH snapshots AS (
      SELECT h.*, jsonb_array_length(h.messages_json) AS n
      FROM history h
      WHERE h.messages_json <> '[]' OR h.last_client_request_id IS NOT NULL
    )
    SELECT FROM snapshots h
    WHERE NOT EXISTS (
      -- Match a complete run, allowing subsequent receipts or newer runs.
      SELECT FROM agent_runs r
      JOIN conversation_messages t ON t.id = r.triggering_message_id AND t.role = 'user'
      JOIN conversation_messages f ON f.id = r.final_assistant_message_id AND f.role = 'assistant'
      WHERE r.conversation_id = h.conversation_id
        AND r.client_request_id IS NOT DISTINCT FROM h.last_client_request_id
        AND r.status IN ('succeeded', 'failed')
        AND f.sequence = t.sequence + 1
        AND (SELECT count(*) FROM conversation_messages m
             WHERE m.conversation_id = h.conversation_id AND m.sequence <= f.sequence) = f.sequence
        AND h.messages_json->-1->>'role' = 'assistant'
        AND jsonb_typeof(h.messages_json->-1->'content') = 'string'
        AND (
          nullif(btrim(h.messages_json->-1->>'content', E' \r\n\t'), '') = f.content
          OR (btrim(h.messages_json->-1->>'content', E' \r\n\t') = '' AND EXISTS (
            -- A silent preview is replaced by display text in the structured reply.
            SELECT FROM jsonb_array_elements(f.blocks) b
            JOIN pending_actions a ON a.id = b#>>'{pending_action,id}'
            WHERE b->>'type' = 'pending_action_summary'
              AND a.creating_run_id = r.id AND a.conversation_id = h.conversation_id
          ))
        )
        AND (
          -- Onboarding and failure snapshots used the client projection.
          (SELECT jsonb_agg(jsonb_build_object('role', m.role, 'content',
              CASE WHEN m.source = 'ui_action' THEN 'UI control event: ' || m.content ELSE m.content END)
              ORDER BY m.sequence)
           FROM conversation_messages m
           WHERE m.conversation_id = h.conversation_id AND m.sequence <= f.sequence
             AND m.source IS DISTINCT FROM 'onboarding_welcome_prompt'
             AND m.role <> 'tool' AND btrim(m.content) <> '') = h.messages_json
          OR (
            -- Normal snapshots contained the block projection, then the trigger,
            -- optional execution steps and final answer. Check order, not sets.
            h.n > t.sequence
            AND h.messages_json->(t.sequence-1) = jsonb_build_object('role','user','content',t.content)
            AND NOT EXISTS (
              SELECT FROM conversation_messages m
              CROSS JOIN LATERAL (
                SELECT string_agg(CASE b->>'type'
                  WHEN 'ui_action' THEN 'Display-only UI action record: ' || (b->>'action') || '.' ||
                    CASE WHEN btrim(b->>'text') <> '' THEN ' User note: ' || (b->>'text') ELSE '' END
                  WHEN 'pending_action_summary' THEN
                    E'Pending action summary shown to the user (not executable from chat context):\n' ||
                    coalesce(nullif(b->>'text',''), nullif(btrim(b#>>'{pending_action,display_summary,summary}'),''),
                      nullif(btrim(b#>>'{pending_action,display_summary,description}'),''),
                      nullif(btrim(b#>>'{pending_action,display_summary,title}'),''), 'Pending action summary')
                  WHEN 'notice' THEN 'Notice (' || (b->>'tone') || '): ' || (b->>'text')
                  WHEN 'transaction_preview' THEN E'Display-only historical ledger transaction preview:\n' || (b->>'text')
                  WHEN 'batch_preview' THEN E'Display-only historical batch ledger preview:\n' || (b->>'text')
                  ELSE nullif(b->>'text','') END, E'\n\n' ORDER BY i) AS body
                FROM jsonb_array_elements(m.blocks) WITH ORDINALITY AS blocks(b,i)
              ) p
              WHERE m.conversation_id = h.conversation_id AND m.sequence < t.sequence
                AND h.messages_json->(m.sequence-1) IS DISTINCT FROM jsonb_build_object(
                  'role',m.role,'content',btrim(coalesce(p.body, m.content), E' \r\n\t'))
            )
            AND (h.n = f.sequence OR (
              SELECT count(*) FILTER (WHERE item->>'role' = 'user') > 0
                AND count(*) FILTER (WHERE item->>'role' = 'user') = (
                  SELECT count(*) FROM agent_run_activities
                  WHERE run_id = r.id AND category = 'tool' AND state = 'started')
                AND bool_and(CASE WHEN jsonb_typeof(item->'content') IS DISTINCT FROM 'string' THEN false
                  WHEN item->>'role' = 'assistant' THEN true
                  WHEN item->>'role' = 'user' AND pg_input_is_valid(item->>'content','jsonb')
                    THEN jsonb_typeof((item->>'content')::jsonb) = 'object' AND (item->>'content')::jsonb ? 'status'
                  ELSE false END)
              FROM jsonb_array_elements(h.messages_json) WITH ORDINALITY AS steps(item,pos)
              WHERE pos > t.sequence AND pos < h.n
            ))
          )
        )
    )
  ) THEN
    RAISE EXCEPTION 'Chat cutover blocked: reconcile unmatched snapshots before deployment';
  END IF;
END
$cutover$;
