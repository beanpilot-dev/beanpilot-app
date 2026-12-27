-- The owner already selects the recipient of ledger data. Retire only
-- per-recipient guide grants. Keep guide_publications for replay safety.
DROP TABLE ledger_guide_consents;
