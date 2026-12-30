-- Large corrections need two different people. The rule lives here so that no code path can skip it.

ALTER TABLE breaks
  ADD COLUMN value_cents      bigint CHECK (value_cents >= 0), -- money out of place; null when none is
  ADD COLUMN approvals_needed int NOT NULL DEFAULT 1 CHECK (approvals_needed IN (1, 2)),
  ADD COLUMN round            int NOT NULL DEFAULT 1;          -- goes up when a rejected break is reopened

-- Breaks found before this rule have no value recorded, so treat them as large.
UPDATE breaks SET approvals_needed = 2 WHERE status IN ('open', 'rejected') AND fix->>'kind' = 'post';

-- Who said yes. The primary key means one person counts once per round.
CREATE TABLE signoffs (
  break_id  int  NOT NULL REFERENCES breaks,
  round     int  NOT NULL,
  signed_by text NOT NULL CHECK (signed_by <> ''),
  signed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (break_id, round, signed_by)
);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON signoffs
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

-- An approval is what allows corrections to be posted, so it must have its sign-offs first.
CREATE FUNCTION check_signoffs() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  needed  int;
  signers text[];
BEGIN
  SELECT b.approvals_needed, array_agg(s.signed_by) INTO needed, signers
  FROM breaks b LEFT JOIN signoffs s ON s.break_id = b.id AND s.round = b.round
  WHERE b.id = NEW.break_id GROUP BY b.id;
  IF NOT coalesce(NEW.approved_by = ANY (signers), false) OR cardinality(signers) < needed THEN
    RAISE EXCEPTION 'break % is not signed off (it needs % people)', NEW.break_id, needed
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER approvals_need_signoffs BEFORE INSERT ON approvals
  FOR EACH ROW EXECUTE FUNCTION check_signoffs();

-- Nobody can make a break easier to approve after it was found.
CREATE FUNCTION forbid_easier_approval() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.approvals_needed < OLD.approvals_needed OR NEW.round < OLD.round
     OR NEW.value_cents IS DISTINCT FROM OLD.value_cents OR NEW.fix IS DISTINCT FROM OLD.fix THEN
    RAISE EXCEPTION 'the facts of break % cannot be changed', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER breaks_keep_their_facts BEFORE UPDATE ON breaks
  FOR EACH ROW EXECUTE FUNCTION forbid_easier_approval();
