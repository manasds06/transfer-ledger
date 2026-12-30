-- The ledger, transfers and messaging. Migrations are applied in order, once each (see src/db.ts).
-- Amounts are integers in the asset's smallest unit. Positive = debit, negative = credit.

-- ---------------------------------------------------------------- the ledger

CREATE TABLE assets (
  symbol   text PRIMARY KEY,
  name     text NOT NULL,
  kind     text NOT NULL CHECK (kind IN ('cash', 'share')),
  decimals int  NOT NULL CHECK (decimals BETWEEN 0 AND 8)
);

INSERT INTO assets VALUES
  ('CAD', 'Canadian dollars',           'cash',  2),
  ('ALDR', 'Alder Rail (made up)',       'share', 4),
  ('BRCH', 'Birch Energy (made up)',     'share', 4),
  ('CEDR', 'Cedar Index Fund (made up)', 'share', 4),
  ('DOGW', 'Dogwood Foods (made up)',    'share', 4);

CREATE TABLE transfers (
  id            int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_name text NOT NULL,
  state         text NOT NULL DEFAULT 'REQUESTED' CHECK (state IN
    ('REQUESTED', 'ACCEPTED', 'LIST_CONFIRMED', 'DELIVERING', 'RECONCILING', 'COMPLETED')),
  waiting_since timestamptz NOT NULL,          -- when it entered this state, or last retried
  sim_now       timestamptz NOT NULL,          -- this transfer's simulated clock
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE accounts (
  broker text NOT NULL CHECK (broker IN ('northgate', 'harbour')),
  type   text NOT NULL CHECK (type IN ('custody', 'customer', 'clearing')),
  PRIMARY KEY (broker, type)
);

INSERT INTO accounts
SELECT broker, type
FROM (VALUES ('northgate'), ('harbour')) b(broker),
     (VALUES ('custody'), ('customer'), ('clearing')) t(type);

-- A problem reconciliation found, with the fix it proposes.
CREATE TABLE breaks (
  id          int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transfer_id int  NOT NULL REFERENCES transfers,
  type        text NOT NULL CHECK (type IN ('MISSING_POSITION', 'DUPLICATE_MESSAGE',
                'WRONG_QUANTITY', 'LATE_DIVIDEND', 'STUCK_TRANSFER', 'UNEXPLAINED')),
  asset       text REFERENCES assets,
  fingerprint text NOT NULL,                   -- hash of the facts and the proposed fix
  explanation jsonb NOT NULL,                  -- title, reason, evidence
  fix         jsonb,                           -- null when there is no automatic fix
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'rejected', 'fixed', 'cleared')),
  detected_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX one_live_break_per_fingerprint
  ON breaks (transfer_id, fingerprint) WHERE status IN ('open', 'rejected');

-- One row per approved break. The primary key makes a second approval impossible.
CREATE TABLE approvals (
  break_id    int PRIMARY KEY REFERENCES breaks,
  approved_by text NOT NULL CHECK (approved_by <> ''),
  approved_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE entries (
  id              int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transfer_id     int  NOT NULL REFERENCES transfers,
  broker          text NOT NULL CHECK (broker IN ('northgate', 'harbour')),
  kind            text NOT NULL CHECK (kind IN
    ('opening', 'dividend', 'delivery_out', 'delivery_in', 'correction', 'reversal')),
  memo            text NOT NULL,
  message_id      uuid UNIQUE,                 -- a message is booked at most once
  reverses_id     int UNIQUE REFERENCES entries, -- an entry is reversed at most once
  approval_id     int REFERENCES approvals,
  occurred_at     timestamptz NOT NULL,        -- simulated time
  created_at      timestamptz NOT NULL DEFAULT now(),
  created_in_tx   xid8 NOT NULL DEFAULT pg_current_xact_id(),
  UNIQUE (id, broker),
  CHECK ((kind = 'reversal') = (reverses_id IS NOT NULL)),
  CHECK ((kind IN ('correction', 'reversal')) = (approval_id IS NOT NULL)),
  CHECK (kind NOT IN ('delivery_in', 'dividend') OR message_id IS NOT NULL)
);
CREATE INDEX ON entries (transfer_id);

CREATE TABLE postings (
  entry_id int    NOT NULL,
  broker   text   NOT NULL,
  account  text   NOT NULL,
  asset    text   NOT NULL REFERENCES assets,
  amount   bigint NOT NULL CHECK (amount <> 0),
  PRIMARY KEY (entry_id, account, asset),
  FOREIGN KEY (entry_id, broker) REFERENCES entries (id, broker),
  FOREIGN KEY (broker, account)  REFERENCES accounts (broker, type)
);

-- Postings can only be written by the transaction that wrote their entry.
CREATE FUNCTION check_posting_is_with_its_entry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT created_in_tx FROM entries WHERE id = NEW.entry_id) IS DISTINCT FROM pg_current_xact_id() THEN
    RAISE EXCEPTION 'entry % is already closed', NEW.entry_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER postings_with_entry BEFORE INSERT ON postings
  FOR EACH ROW EXECUTE FUNCTION check_posting_is_with_its_entry();

-- Runs at commit, once the entry and all of its postings are in place.
CREATE FUNCTION check_entry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM postings WHERE entry_id = NEW.id) THEN
    RAISE EXCEPTION 'entry % has no postings', NEW.id USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM postings WHERE entry_id = NEW.id GROUP BY asset HAVING sum(amount) <> 0) THEN
    RAISE EXCEPTION 'entry % does not balance', NEW.id USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.reverses_id IS NOT NULL THEN
    IF (SELECT (transfer_id, broker) FROM entries WHERE id = NEW.reverses_id)
         IS DISTINCT FROM (NEW.transfer_id, NEW.broker)
       OR EXISTS (
         SELECT account, asset FROM postings WHERE entry_id IN (NEW.id, NEW.reverses_id)
         GROUP BY account, asset HAVING sum(amount) <> 0)
    THEN
      RAISE EXCEPTION 'entry % does not exactly reverse entry %', NEW.id, NEW.reverses_id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER entry_is_valid AFTER INSERT ON entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_entry();

-- Current balances, always derived from postings.
CREATE VIEW balances AS
SELECT e.transfer_id, p.broker, p.account, p.asset, sum(p.amount)::bigint AS amount
FROM postings p JOIN entries e ON e.id = p.entry_id
GROUP BY e.transfer_id, p.broker, p.account, p.asset;

-- ---------------------------------------------------------------- messaging

-- What each firm sent (its outbox).
CREATE TABLE messages (
  id          uuid PRIMARY KEY,
  transfer_id int  NOT NULL REFERENCES transfers,
  sender      text NOT NULL,
  recipient   text NOT NULL,
  type        text NOT NULL,
  payload     jsonb NOT NULL,
  sent_at     timestamptz NOT NULL
);
CREATE INDEX ON messages (transfer_id);

-- The simulated network. One message can be on the wire more than once, or arrive altered.
CREATE TABLE wire (
  id          int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  message_id  uuid NOT NULL REFERENCES messages,
  transfer_id int  NOT NULL REFERENCES transfers,
  payload     jsonb NOT NULL,
  arrives_at  timestamptz NOT NULL,
  status      text NOT NULL CHECK (status IN ('queued', 'delivered', 'lost'))
);
CREATE INDEX ON wire (transfer_id, status, arrives_at);

-- What was received and acted on. The primary key makes handling idempotent.
CREATE TABLE inbox (
  message_id  uuid PRIMARY KEY,
  transfer_id int  NOT NULL REFERENCES transfers,
  recipient   text NOT NULL,
  type        text NOT NULL,
  payload     jsonb NOT NULL,
  received_at timestamptz NOT NULL
);
CREATE INDEX ON inbox (transfer_id);

-- Faults the demo or the evaluation asked for. The reconciler cannot read this.
CREATE TABLE faults (
  id          int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transfer_id int  NOT NULL REFERENCES transfers,
  type        text NOT NULL,
  target      jsonb NOT NULL,
  asset       text,                            -- filled in when it takes effect
  status      text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'applied'))
);
CREATE INDEX ON faults (transfer_id);

-- ---------------------------------------------------------------- audit trail

CREATE TABLE audit_log (
  id          int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transfer_id int  NOT NULL REFERENCES transfers,
  break_id    int  REFERENCES breaks,
  actor       text NOT NULL CHECK (actor <> ''),
  action      text NOT NULL,
  detail      text NOT NULL DEFAULT '',
  sim_at      timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ON audit_log (transfer_id);

-- ---------------------------------------------------------------- append-only

CREATE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['entries', 'postings', 'approvals', 'audit_log'] LOOP
    EXECUTE format('CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON %I
                    FOR EACH STATEMENT EXECUTE FUNCTION forbid_change()', t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------- the reconciler's view

-- Detection reads its input as this role, so it cannot see faults, the wire or the outbox.
DO $$
BEGIN
  CREATE ROLE reconciler NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END $$;
GRANT SELECT ON transfers, entries, postings TO reconciler;
