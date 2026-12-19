-- The scheduled digest has no user yet when it looks for the users that have action items, so
-- under app.job = 'sweep' it may only read; every change is made under the owner's id.
CREATE POLICY job_lookup ON "notify"."action_item" FOR SELECT
  USING (current_setting('app.job', true) = 'sweep');
