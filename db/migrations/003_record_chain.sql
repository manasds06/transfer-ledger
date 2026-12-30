-- The append-only triggers stop mistakes, but someone with full database access could switch them off.
-- This chain makes such a change visible: every ledger entry and audit line gets a hash that also
-- covers the hash before it, so altering, removing or inserting a record breaks every later link.

CREATE TABLE record_chain (
  transfer_id int   NOT NULL REFERENCES transfers,
  seq         int   NOT NULL CHECK (seq > 0),
  source      text  NOT NULL CHECK (source IN ('entry', 'audit')),
  source_id   int   NOT NULL,
  hash        bytea NOT NULL,
  PRIMARY KEY (transfer_id, seq),
  UNIQUE (source, source_id)
);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON record_chain
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

-- Everything that matters about one record, as text. Times are numbers so that the
-- session's time zone cannot change the result. Null if the record is gone.
CREATE FUNCTION record_content(source text, source_id int) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE source
    WHEN 'entry' THEN (
      SELECT jsonb_build_array(e.transfer_id, e.broker, e.kind, e.memo, e.message_id, e.reverses_id, e.approval_id,
        extract(epoch FROM e.occurred_at), extract(epoch FROM e.created_at),
        (SELECT jsonb_agg(jsonb_build_array(p.account, p.asset, p.amount)
                          ORDER BY p.account COLLATE "C", p.asset COLLATE "C")
         FROM postings p WHERE p.entry_id = e.id))::text
      FROM entries e WHERE e.id = source_id)
    WHEN 'audit' THEN (
      SELECT jsonb_build_array(a.transfer_id, a.break_id, a.actor, a.action, a.detail,
        extract(epoch FROM a.sim_at), extract(epoch FROM a.recorded_at))::text
      FROM audit_log a WHERE a.id = source_id)
  END
$$;

CREATE FUNCTION link_hash(previous bytea, source text, source_id int) RETURNS bytea LANGUAGE sql STABLE AS $$
  SELECT sha256(previous || convert_to(source || ' ' || source_id || ' ' || record_content(source, source_id), 'UTF8'))
$$;

-- The link before the first one, so that no two transfers start the same way.
CREATE FUNCTION chain_start(transfer int) RETURNS bytea LANGUAGE sql IMMUTABLE AS $$
  SELECT sha256(convert_to('transfer ' || transfer, 'UTF8'))
$$;

CREATE FUNCTION add_to_chain(transfer int, new_source text, new_id int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE last record_chain;
BEGIN
  PERFORM 1 FROM transfers WHERE id = transfer FOR UPDATE; -- one writer at a time, so the chain cannot fork
  SELECT * INTO last FROM record_chain WHERE transfer_id = transfer ORDER BY seq DESC LIMIT 1;
  INSERT INTO record_chain VALUES (transfer, coalesce(last.seq, 0) + 1, new_source, new_id,
    link_hash(coalesce(last.hash, chain_start(transfer)), new_source, new_id));
END $$;

-- Records that already exist join in the order they were written.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT transfer_id, 'entry' AS source, id, created_at AS at FROM entries
           UNION ALL SELECT transfer_id, 'audit', id, recorded_at FROM audit_log
           ORDER BY transfer_id, at, source, id
  LOOP
    PERFORM add_to_chain(r.transfer_id, r.source, r.id);
  END LOOP;
END $$;

CREATE FUNCTION chain_new_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM add_to_chain(NEW.transfer_id, TG_ARGV[0], NEW.id);
  RETURN NULL;
END $$;
CREATE TRIGGER joins_chain AFTER INSERT ON audit_log
  FOR EACH ROW EXECUTE FUNCTION chain_new_record('audit');
-- An entry joins at commit, once its postings are in place.
CREATE CONSTRAINT TRIGGER joins_chain AFTER INSERT ON entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION chain_new_record('entry');

-- Recomputes the whole chain for one transfer. `problem` is null when nothing has been altered.
CREATE FUNCTION verify_chain(transfer int, OUT links int, OUT problem text, OUT head text) LANGUAGE plpgsql STABLE AS $$
DECLARE
  link     record_chain;
  previous bytea := chain_start(transfer);
BEGIN
  links := 0;
  FOR link IN SELECT * FROM record_chain WHERE transfer_id = transfer ORDER BY seq LOOP
    IF link.seq <> links + 1 THEN
      problem := format('link %s is missing', links + 1);
      RETURN;
    END IF;
    IF link.hash IS DISTINCT FROM link_hash(previous, link.source, link.source_id) THEN
      problem := format('%s %s was altered or removed', link.source, link.source_id);
      RETURN;
    END IF;
    links := link.seq;
    previous := link.hash;
  END LOOP;
  head := encode(previous, 'hex');

  SELECT format('%s %s was added without joining the chain', r.source, r.id) INTO problem
  FROM (SELECT 'entry' AS source, id FROM entries WHERE transfer_id = transfer
        UNION ALL SELECT 'audit', id FROM audit_log WHERE transfer_id = transfer) r
  WHERE NOT EXISTS (SELECT 1 FROM record_chain c WHERE c.source = r.source AND c.source_id = r.id)
  LIMIT 1;
END $$;
