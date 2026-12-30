-- Hosted databases do not give out superusers. An ordinary owner has to be a member of the
-- reconciler role before it can switch to it. A superuser always can, so nothing changes there.
DO $$
BEGIN
  IF NOT pg_has_role(current_user, 'reconciler', 'SET') THEN
    EXECUTE format('GRANT reconciler TO %I', current_user);
  END IF;
END $$;
