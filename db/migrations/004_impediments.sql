-- Some investments cannot move, so the customer has to choose what happens to them.

INSERT INTO assets VALUES
  ('ELMF', 'Elm Growth Fund (made up)',  'share', 4),
  ('FIRG', 'Fir Term Deposit (made up)', 'share', 4);

ALTER TABLE transfers
  ADD COLUMN account_type text NOT NULL DEFAULT 'NON_REGISTERED'
    CHECK (account_type IN ('NON_REGISTERED', 'TFSA', 'RRSP')),
  DROP CONSTRAINT transfers_state_check,
  ADD CONSTRAINT transfers_state_check CHECK (state IN ('REQUESTED', 'ACCEPTED', 'LIST_CONFIRMED',
    'AWAITING_CUSTOMER', 'DELIVERING', 'RECONCILING', 'COMPLETED', 'CANCELLED'));

ALTER TABLE entries
  DROP CONSTRAINT entries_kind_check,
  ADD CONSTRAINT entries_kind_check CHECK (kind IN
    ('opening', 'dividend', 'sale', 'delivery_out', 'delivery_in', 'correction', 'reversal'));

-- One investment that cannot move: why, what was offered, and what the customer chose.
CREATE TABLE impediments (
  transfer_id int    NOT NULL REFERENCES transfers,
  asset       text   NOT NULL REFERENCES assets,
  amount      bigint NOT NULL CHECK (amount > 0),
  reason      text   NOT NULL CHECK (reason IN ('NORTHGATE_ONLY', 'LOCKED')),
  options     text[] NOT NULL,
  found_at    timestamptz NOT NULL,
  choice      text,
  decided_at  timestamptz,
  PRIMARY KEY (transfer_id, asset),
  CHECK (choice = ANY (options)),
  CHECK ((choice IS NULL) = (decided_at IS NULL))
);

-- The only change allowed is filling in the choice, once.
CREATE FUNCTION impediment_is_decided_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.choice IS NOT NULL
     OR (NEW.transfer_id, NEW.asset, NEW.amount, NEW.reason, NEW.options, NEW.found_at)
        IS DISTINCT FROM (OLD.transfer_id, OLD.asset, OLD.amount, OLD.reason, OLD.options, OLD.found_at) THEN
    RAISE EXCEPTION 'the decision about % in transfer % cannot be changed', OLD.asset, OLD.transfer_id
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER decided_once BEFORE UPDATE ON impediments
  FOR EACH ROW EXECUTE FUNCTION impediment_is_decided_once();
CREATE TRIGGER no_removal BEFORE DELETE OR TRUNCATE ON impediments
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

-- Nothing leaves before the customer has decided, and nothing is sold unless they said so.
CREATE FUNCTION check_customer_agreed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  entry entries;
BEGIN
  SELECT * INTO entry FROM entries WHERE id = NEW.entry_id;
  IF entry.kind = 'delivery_out' AND EXISTS (
    SELECT 1 FROM impediments i WHERE i.transfer_id = entry.transfer_id AND (i.choice IS NULL OR i.choice = 'cancel' OR i.asset = NEW.asset))
  THEN
    RAISE EXCEPTION '% cannot be sent: the customer has not agreed to it', NEW.asset USING ERRCODE = 'check_violation';
  END IF;
  IF entry.kind = 'sale' AND NEW.asset <> 'CAD' AND NOT EXISTS (
    SELECT 1 FROM impediments i WHERE i.transfer_id = entry.transfer_id AND i.asset = NEW.asset AND i.choice = 'sell')
  THEN
    RAISE EXCEPTION '% cannot be sold: the customer has not agreed to it', NEW.asset USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER customer_agreed BEFORE INSERT ON postings
  FOR EACH ROW EXECUTE FUNCTION check_customer_agreed();

-- The reconciler has to know what was meant to stay behind. It still cannot see the faults.
GRANT SELECT ON impediments TO reconciler;
