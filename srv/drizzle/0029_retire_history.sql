-- 0017 left a rollback copy. A rollback could have written new snapshots
-- since that migration, so repeat its historical projection under the same
-- lock as the drop. Never import intermediate model or tool output.
DO $retire$
BEGIN
  IF to_regclass('public.history') IS NULL THEN
    RETURN;
  END IF;

  -- Old readers/writers must drain first. Do not queue behind a live client.
  LOCK TABLE ONLY public.history IN ACCESS EXCLUSIVE MODE NOWAIT;
  IF EXISTS (
    SELECT FROM pg_class WHERE oid = 'public.history'::regclass
      AND (relkind <> 'r' OR relrowsecurity OR relispartition OR relhassubclass)
  ) OR EXISTS (
    SELECT FROM pg_attribute WHERE attrelid = 'public.history'::regclass AND attnum > 0
      AND NOT attisdropped AND attname NOT IN (
        'conversation_id', 'messages_json', 'requires_user_input', 'last_client_request_id', 'updated_at'
      )
  ) THEN
    RAISE EXCEPTION 'History retirement requires the original snapshot table';
  END IF;

  -- A run which consumed a nonempty legacy prefix may already have replaced
  -- that prefix on the next turn. A matching latest snapshot cannot prove it safe.
  IF EXISTS (
    SELECT FROM public.agent_runs
    WHERE context_manifest->>'assembly_mode' = 'legacy_history'
      AND context_manifest->>'included_message_count' IS DISTINCT FROM '0'
  ) THEN
    RAISE EXCEPTION 'History retirement requires reconciliation of legacy prefixes';
  END IF;

  IF EXISTS (
    SELECT FROM public.history WHERE jsonb_typeof(messages_json) IS DISTINCT FROM 'array'
  ) THEN
    RAISE EXCEPTION 'History retirement requires reconciliation of malformed histories';
  END IF;

  -- The historical exporter wrote exactly these two string fields, including
  -- for intermediate steps. Never project away an unrecognized field.
  IF EXISTS (
    SELECT FROM public.history h, LATERAL jsonb_array_elements(h.messages_json) entry(item)
    WHERE jsonb_typeof(item->'role') IS DISTINCT FROM 'string'
       OR jsonb_typeof(item->'content') IS DISTINCT FROM 'string'
       OR item IS DISTINCT FROM jsonb_build_object('role',item->'role','content',item->'content')
  ) THEN
    RAISE EXCEPTION 'History retirement requires reconciliation of unknown message formats';
  END IF;

  IF EXISTS (
    WITH snapshots AS (
      SELECT h.*, jsonb_array_length(h.messages_json) AS n
      FROM public.history h
      WHERE h.messages_json <> '[]' OR h.last_client_request_id IS NOT NULL
    )
    SELECT FROM snapshots h
    WHERE NOT EXISTS (
      -- Match a complete run, allowing subsequent receipts or newer runs.
      SELECT FROM public.agent_runs r
      JOIN public.conversation_messages t ON t.id = r.triggering_message_id AND t.conversation_id = h.conversation_id AND t.role = 'user'
      JOIN public.conversation_messages f ON f.id = r.final_assistant_message_id AND f.conversation_id = h.conversation_id AND f.role = 'assistant'
      WHERE r.conversation_id = h.conversation_id
        AND r.client_request_id IS NOT DISTINCT FROM h.last_client_request_id
        AND r.status IN ('succeeded', 'failed')
        AND f.sequence = t.sequence + 1
        AND (SELECT count(*) FROM public.conversation_messages m
             WHERE m.conversation_id = h.conversation_id AND m.sequence <= f.sequence) = f.sequence
        AND h.messages_json->-1->>'role' = 'assistant'
        AND jsonb_typeof(h.messages_json->-1->'content') = 'string'
        AND (
          nullif(btrim(h.messages_json->-1->>'content', E' \r\n\t'), '') = f.content
          OR (btrim(h.messages_json->-1->>'content', E' \r\n\t') = '' AND EXISTS (
            -- A silent preview is replaced by display text in the structured reply.
            SELECT FROM jsonb_array_elements(f.blocks) b
            JOIN public.pending_actions a ON a.id = b#>>'{pending_action,id}'
            WHERE b->>'type' = 'pending_action_summary'
              AND a.creating_run_id = r.id AND a.conversation_id = h.conversation_id
          ))
        )
        AND (
          -- Onboarding and failure snapshots used the client projection.
          (SELECT jsonb_agg(jsonb_build_object('role', m.role, 'content',
              CASE WHEN m.source = 'ui_action' THEN 'UI control event: ' || m.content ELSE m.content END)
              ORDER BY m.sequence)
           FROM public.conversation_messages m
           WHERE m.conversation_id = h.conversation_id AND m.sequence <= f.sequence
             AND m.source IS DISTINCT FROM 'onboarding_welcome_prompt'
             AND m.role <> 'tool' AND btrim(m.content) <> '') = h.messages_json
          OR (
            -- Normal snapshots contained the block projection, then the trigger,
            -- optional execution steps and final answer. Check order, not sets.
            h.n > t.sequence
            AND h.messages_json->(t.sequence-1) = jsonb_build_object('role','user','content',t.content)
            AND NOT EXISTS (
              SELECT FROM public.conversation_messages m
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
                  SELECT count(*) FROM public.agent_run_activities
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
    RAISE EXCEPTION 'History retirement blocked: reconcile unmatched snapshots before deployment';
  END IF;

  DROP TABLE public.history RESTRICT;
END
$retire$;
