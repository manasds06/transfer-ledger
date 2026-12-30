-- What the work queue needs to cover every transfer, however many there are. The deadline used to
-- be worked out from the audit trail each time, so finding the late ones meant reading everything.

ALTER TABLE transfers
  ADD COLUMN due_at     timestamptz, -- null while no clock is running
  ADD COLUMN settled_at timestamptz; -- when the books first agreed

-- Fill them in for transfers that already exist, by the rules in src/transfer/deadlines.ts.
CREATE FUNCTION pg_temp.clearing_days_after(start timestamptz, days int) RETURNS timestamptz LANGUAGE sql AS $$
  SELECT (day + interval '1 day' - interval '1 second') AT TIME ZONE 'UTC'
  FROM generate_series(date_trunc('day', start AT TIME ZONE 'UTC') + interval '1 day',
                       date_trunc('day', start AT TIME ZONE 'UTC') + interval '30 days', interval '1 day') day
  WHERE extract(isodow FROM day) < 6 AND day::date <> ALL (ARRAY[
    '2026-01-01', '2026-02-16', '2026-04-03', '2026-05-18', '2026-07-01', '2026-08-03', '2026-09-07', '2026-10-12', '2026-12-25', '2026-12-28',
    '2027-01-01', '2027-02-15', '2027-03-26', '2027-05-24', '2027-07-01', '2027-08-02', '2027-09-06', '2027-10-11', '2027-12-27', '2027-12-28']::date[])
  ORDER BY day OFFSET days - 1 LIMIT 1
$$;
UPDATE transfers t SET
  due_at = CASE
    WHEN t.state IN ('AWAITING_CUSTOMER', 'CANCELLED') THEN NULL
    WHEN r.confirmed IS NOT NULL THEN pg_temp.clearing_days_after(r.confirmed, 5)
    WHEN r.accepted IS NOT NULL THEN pg_temp.clearing_days_after(r.accepted, 2)
    ELSE pg_temp.clearing_days_after(coalesce(r.requested, t.waiting_since), 1) END,
  settled_at = r.completed
FROM (
  SELECT t.id,
    min(a.sim_at) FILTER (WHERE a.action = 'transfer_created') AS requested,
    min(a.sim_at) FILTER (WHERE a.detail = 'ACCEPTED') AS accepted,
    max(a.sim_at) FILTER (WHERE a.detail = 'LIST_CONFIRMED') AS confirmed,
    min(a.sim_at) FILTER (WHERE a.detail = 'COMPLETED') AS completed
  FROM transfers t LEFT JOIN audit_log a ON a.transfer_id = t.id AND a.action IN ('transfer_created', 'state_changed')
  GROUP BY t.id
) r WHERE r.id = t.id;

-- Transfers still under way are few, however many have finished.
CREATE INDEX transfers_under_way ON transfers (due_at) WHERE state NOT IN ('COMPLETED', 'CANCELLED');
-- Finding a customer by the start of their name.
CREATE INDEX transfers_by_name ON transfers (lower(customer_name) text_pattern_ops);
