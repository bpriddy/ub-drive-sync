-- undo-backfill.sql: remove what a drive backfill wrote from a moment on,
-- keeping everything from before it. Written for the backfills of 2026-12-08
-- (cancelled after the Starbucks out-of-memory crash, ub-drive-sync#111);
-- for another run, change `since` in bf_params.
--
-- The line drawn: rows written by drive-sync's system staff
-- (dcd5d8e3-0000-4000-a000-000000000001) at or after the first backfill run
-- (2026-12-08 00:30:59 UTC), on accounts those backfills ran for. The office
-- move (00:14 to 00:22, by Ben) is before the line and is kept.
--
-- What it does:
--   1. Fields the backfill changed on records that already existed are put
--      back to their value before its first change today. Each change row
--      holds that value (previous_value_*).
--      A field a person has also changed since then is left alone.
--   2. Campaigns the backfill created are deleted, with their grants, change
--      rows, offices, pieces and scan records.
--   3. Office rows the backfill created that are now empty are deleted.
--   4. Ideas the backfill created are deleted.
--   5. Each unfinished drive's sync state, queue and line are reset, so its
--      backfill starts again from the beginning. Drives finished before
--      `since` are kept.
-- It keeps the drive_sync_runs history, the file snapshots and the audit_log.
--
-- Run it in one transaction. It ends with ROLLBACK, so a run shows the
-- counts and changes nothing; change the last line to COMMIT to apply.

BEGIN;

CREATE TEMP TABLE bf_params ON COMMIT DROP AS
SELECT timestamptz '2026-12-08 00:30:59+00' AS since,
       uuid 'dcd5d8e3-0000-4000-a000-000000000001' AS sys;

-- Accounts the backfills ran for.
CREATE TEMP TABLE bf_accounts ON COMMIT DROP AS
SELECT DISTINCT r.account_id
FROM drive_sync_runs r, bf_params p
WHERE r.mode = 'bootstrap' AND r.requested_at >= p.since;

CREATE TEMP TABLE bf_new_campaigns ON COMMIT DROP AS
SELECT c.id
FROM campaigns c, bf_params p
WHERE c.created_by = p.sys AND c.created_at >= p.since
  AND c.account_id IN (SELECT account_id FROM bf_accounts);

-- Fields a person changed after the line: never restored over.
CREATE TEMP TABLE bf_camp_people ON COMMIT DROP AS
SELECT DISTINCT ch.campaign_id, ch.office_id, ch.property
FROM campaign_changes ch, bf_params p
WHERE ch.changed_at >= p.since AND ch.changed_by <> p.sys;

CREATE TEMP TABLE bf_acct_people ON COMMIT DROP AS
SELECT DISTINCT ch.account_id, ch.office_id, ch.property
FROM account_changes ch, bf_params p
WHERE ch.changed_at >= p.since AND ch.changed_by <> p.sys;

-- The value before the backfill's first change, per field.
CREATE TEMP TABLE bf_camp_restore ON COMMIT DROP AS
SELECT DISTINCT ON (ch.campaign_id, ch.office_id, ch.property)
       ch.campaign_id, ch.office_id, ch.property,
       ch.previous_value_text AS prev_text, ch.previous_value_date AS prev_date
FROM campaign_changes ch
JOIN campaigns c ON c.id = ch.campaign_id, bf_params p
WHERE ch.changed_by = p.sys AND ch.changed_at >= p.since
  AND c.account_id IN (SELECT account_id FROM bf_accounts)
  AND ch.campaign_id NOT IN (SELECT id FROM bf_new_campaigns)
  AND NOT EXISTS (SELECT 1 FROM bf_camp_people x
                  WHERE x.campaign_id = ch.campaign_id
                    AND x.office_id IS NOT DISTINCT FROM ch.office_id
                    AND x.property = ch.property)
ORDER BY ch.campaign_id, ch.office_id, ch.property, ch.changed_at;

CREATE TEMP TABLE bf_acct_restore ON COMMIT DROP AS
SELECT DISTINCT ON (ch.account_id, ch.office_id, ch.property)
       ch.account_id, ch.office_id, ch.property,
       ch.previous_value_text AS prev_text, ch.previous_value_uuid AS prev_uuid
FROM account_changes ch, bf_params p
WHERE ch.changed_by = p.sys AND ch.changed_at >= p.since
  AND ch.account_id IN (SELECT account_id FROM bf_accounts)
  AND NOT EXISTS (SELECT 1 FROM bf_acct_people x
                  WHERE x.account_id = ch.account_id
                    AND x.office_id IS NOT DISTINCT FROM ch.office_id
                    AND x.property = ch.property)
ORDER BY ch.account_id, ch.office_id, ch.property, ch.changed_at;

CREATE TEMP TABLE bf_new_ideas ON COMMIT DROP AS
SELECT i.id
FROM ideas i, bf_params p
WHERE i.created_at >= p.since
  AND EXISTS (SELECT 1 FROM idea_changes ic
              WHERE ic.idea_id = i.id AND ic.changed_by = p.sys);

-- ── Report: what this run would do ──────────────────────────────────────
SELECT 'accounts in scope' AS item, count(*) AS n FROM bf_accounts
UNION ALL SELECT 'campaigns to delete', count(*) FROM bf_new_campaigns
UNION ALL SELECT 'campaign fields to restore', count(*) FROM bf_camp_restore
UNION ALL SELECT 'account fields to restore', count(*) FROM bf_acct_restore
UNION ALL SELECT 'campaign fields a person also changed (kept)', count(*) FROM bf_camp_people
UNION ALL SELECT 'account fields a person also changed (kept)', count(*) FROM bf_acct_people
UNION ALL SELECT 'ideas to delete', count(*) FROM bf_new_ideas
UNION ALL SELECT 'ideas changed but older (kept, not restored)', count(DISTINCT ic.idea_id)
  FROM idea_changes ic, bf_params p
  WHERE ic.changed_by = p.sys AND ic.changed_at >= p.since
    AND ic.idea_id NOT IN (SELECT id FROM bf_new_ideas)
UNION ALL SELECT 'staff assignments on campaigns to delete', count(*)
  FROM staff_campaigns WHERE campaign_id IN (SELECT id FROM bf_new_campaigns)
UNION ALL SELECT 'forward-sync runs since the line (their writes are included)', count(*)
  FROM drive_sync_runs r, bf_params p
  WHERE r.mode = 'forward' AND r.status = 'completed' AND r.started_at >= p.since
    AND r.account_id IN (SELECT account_id FROM bf_accounts);

-- Properties this script restores. Anything else listed here is NOT restored.
SELECT 'campaign' AS entity, property, office_id IS NOT NULL AS office, count(*) AS n
FROM bf_camp_restore GROUP BY 1, 2, 3
UNION ALL
SELECT 'account', property, office_id IS NOT NULL, count(*)
FROM bf_acct_restore GROUP BY 1, 2, 3
ORDER BY 1, 2, 3;

-- ── 1. Restore fields on records that already existed ──────────────────
-- One UPDATE per field, so each row gets every one of its fields back.

UPDATE campaigns c SET status_markdown = r.prev_text
FROM bf_camp_restore r
WHERE r.campaign_id = c.id AND r.office_id IS NULL AND r.property = 'status_markdown';

UPDATE campaigns c SET status_sensitive_markdown = r.prev_text
FROM bf_camp_restore r
WHERE r.campaign_id = c.id AND r.office_id IS NULL AND r.property = 'status_sensitive_markdown';

UPDATE campaigns c SET status = coalesce(r.prev_text, c.status)
FROM bf_camp_restore r
WHERE r.campaign_id = c.id AND r.office_id IS NULL AND r.property = 'status';

UPDATE campaigns c SET budget = r.prev_text::numeric
FROM bf_camp_restore r
WHERE r.campaign_id = c.id AND r.office_id IS NULL AND r.property = 'budget';

UPDATE campaigns c SET awarded_at = r.prev_date
FROM bf_camp_restore r
WHERE r.campaign_id = c.id AND r.office_id IS NULL AND r.property = 'awarded_at';

UPDATE campaigns c SET live_at = r.prev_date
FROM bf_camp_restore r
WHERE r.campaign_id = c.id AND r.office_id IS NULL AND r.property = 'live_at';

UPDATE campaigns c SET ends_at = r.prev_date
FROM bf_camp_restore r
WHERE r.campaign_id = c.id AND r.office_id IS NULL AND r.property = 'ends_at';

UPDATE campaign_offices c SET status_markdown = r.prev_text
FROM bf_camp_restore r
WHERE r.campaign_id = c.campaign_id AND r.office_id = c.office_id AND r.property = 'status_markdown';

UPDATE campaign_offices c SET status_sensitive_markdown = r.prev_text
FROM bf_camp_restore r
WHERE r.campaign_id = c.campaign_id AND r.office_id = c.office_id AND r.property = 'status_sensitive_markdown';

UPDATE campaign_offices c SET awarded_at = r.prev_date
FROM bf_camp_restore r
WHERE r.campaign_id = c.campaign_id AND r.office_id = c.office_id AND r.property = 'awarded_at';

UPDATE campaign_offices c SET live_at = r.prev_date
FROM bf_camp_restore r
WHERE r.campaign_id = c.campaign_id AND r.office_id = c.office_id AND r.property = 'live_at';

UPDATE campaign_offices c SET ends_at = r.prev_date
FROM bf_camp_restore r
WHERE r.campaign_id = c.campaign_id AND r.office_id = c.office_id AND r.property = 'ends_at';

UPDATE accounts a SET status_markdown = r.prev_text
FROM bf_acct_restore r
WHERE r.account_id = a.id AND r.office_id IS NULL AND r.property = 'status_markdown';

UPDATE account_offices a SET status_markdown = r.prev_text
FROM bf_acct_restore r
WHERE r.account_id = a.account_id AND r.office_id = a.office_id AND r.property = 'status_markdown';

UPDATE accounts a SET status_sensitive_markdown = r.prev_text
FROM bf_acct_restore r
WHERE r.account_id = a.id AND r.office_id IS NULL AND r.property = 'status_sensitive_markdown';

UPDATE account_offices a SET status_sensitive_markdown = r.prev_text
FROM bf_acct_restore r
WHERE r.account_id = a.account_id AND r.office_id = a.office_id AND r.property = 'status_sensitive_markdown';

-- The backfill's change rows on those records (a person's fields keep theirs).
DELETE FROM campaign_changes ch
USING bf_camp_restore r, bf_params p
WHERE ch.campaign_id = r.campaign_id AND ch.office_id IS NOT DISTINCT FROM r.office_id
  AND ch.property = r.property AND ch.changed_by = p.sys AND ch.changed_at >= p.since;

DELETE FROM account_changes ch
USING bf_acct_restore r, bf_params p
WHERE ch.account_id = r.account_id AND ch.office_id IS NOT DISTINCT FROM r.office_id
  AND ch.property = r.property AND ch.changed_by = p.sys AND ch.changed_at >= p.since;

-- ── 2. Campaigns the backfill created ───────────────────────────────────
DELETE FROM access_grants
WHERE resource_type = 'campaign' AND resource_id IN (SELECT id FROM bf_new_campaigns);

DELETE FROM drive_change_proposals WHERE campaign_id IN (SELECT id FROM bf_new_campaigns);
DELETE FROM drive_scan_logs WHERE campaign_id IN (SELECT id FROM bf_new_campaigns);
DELETE FROM drive_file_snapshots WHERE campaign_id IN (SELECT id FROM bf_new_campaigns);
DELETE FROM campaign_changes WHERE campaign_id IN (SELECT id FROM bf_new_campaigns);
-- campaign_offices, campaign_pieces, staff_campaigns and the rest cascade.
DELETE FROM campaigns WHERE id IN (SELECT id FROM bf_new_campaigns);

-- ── 3. Office rows the backfill created that are now empty ─────────────
-- Only rows on a record whose fields this script just restored: the office
-- row was there for the backfill's write alone. An office row a person made
-- (a campaign put in an office, with nothing else on it yet) is never
-- touched: 2026-12-08's run deleted two such rows before this was narrowed,
-- and they were put back.
DELETE FROM campaign_offices co USING bf_params p
WHERE co.created_at >= p.since
  AND EXISTS (SELECT 1 FROM bf_camp_restore r
              WHERE r.campaign_id = co.campaign_id AND r.office_id = co.office_id)
  AND NOT EXISTS (SELECT 1 FROM campaign_changes ch
                  WHERE ch.campaign_id = co.campaign_id AND ch.changed_by <> p.sys
                    AND ch.changed_at >= p.since)
  AND co.status_markdown IS NULL AND co.status_sensitive_markdown IS NULL
  AND co.awarded_at IS NULL AND co.live_at IS NULL AND co.ends_at IS NULL
  AND co.status IS NULL AND co.budget IS NULL;

DELETE FROM account_offices ao USING bf_params p
WHERE ao.created_at >= p.since
  AND EXISTS (SELECT 1 FROM bf_acct_restore r
              WHERE r.account_id = ao.account_id AND r.office_id = ao.office_id)
  AND NOT EXISTS (SELECT 1 FROM account_changes ch
                  WHERE ch.account_id = ao.account_id AND ch.changed_by <> p.sys
                    AND ch.changed_at >= p.since
                    AND ch.office_id IS NOT DISTINCT FROM ao.office_id)
  AND ao.status_markdown IS NULL AND ao.status_sensitive_markdown IS NULL
  AND ao.account_exec_staff_id IS NULL
  AND ao.primary_contact_name IS NULL AND ao.primary_contact_email IS NULL;

-- ── 4. Ideas the backfill created (their changes cascade) ──────────────
DELETE FROM ideas WHERE id IN (SELECT id FROM bf_new_ideas);

-- The backfill runs' file snapshots are kept: they are the audit of what was read.

-- ── 5. Reset unfinished drives ──────────────────────────────────────────
-- Needs UB migration 20261208160000_drive_backfill_file_lists (the queue and
-- the line, D53).
DELETE FROM account_drive_backfill_file_lists q
USING account_drives d, bf_params p
WHERE q.account_drive_id = d.id
  AND d.account_id IN (SELECT account_id FROM bf_accounts)
  AND (d.bootstrap_completed_at IS NULL OR d.bootstrap_completed_at >= p.since);

UPDATE account_drives d SET
  bootstrap_cursor = NULL, bootstrap_completed_at = NULL, bootstrap_files = NULL,
  backfill_line = NULL, structure_classification = NULL, last_run_at = NULL,
  last_synced_at = NULL, forward_cursor_at = NULL
FROM bf_params p
WHERE d.account_id IN (SELECT account_id FROM bf_accounts)
  AND (d.bootstrap_completed_at IS NULL OR d.bootstrap_completed_at >= p.since);

-- ── Check after ─────────────────────────────────────────────────────────
SELECT 'backfill change rows left' AS item, count(*) AS n
FROM campaign_changes ch, bf_params p
WHERE ch.changed_by = p.sys AND ch.changed_at >= p.since
UNION ALL SELECT 'backfill campaigns left', count(*)
FROM campaigns c, bf_params p WHERE c.created_by = p.sys AND c.created_at >= p.since
UNION ALL SELECT 'drives with a cursor', count(*)
FROM account_drives WHERE bootstrap_cursor IS NOT NULL;

ROLLBACK;  -- change to COMMIT to apply
