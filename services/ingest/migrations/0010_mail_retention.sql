-- The retention sweep lists which users have archived mail, then works one user at a time.
CREATE POLICY mail_retention_owners ON "ingest"."raw_email" FOR SELECT
  USING (current_setting('app.mail_retention', true) = 'sweep');
