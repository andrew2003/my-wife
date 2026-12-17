-- The event announcing a receipt is kept with it until it has been published (MW-397).
ALTER TABLE "ingest"."receipt" ADD COLUMN "pending_event" jsonb;
CREATE INDEX "receipt_pending_event_idx" ON "ingest"."receipt" ("seq")
  WHERE "pending_event" IS NOT NULL;

-- The retry has no user: it may read only the rows that still owe an event.
CREATE POLICY outbox_lookup ON "ingest"."receipt" FOR SELECT
  USING ("pending_event" IS NOT NULL AND current_setting('app.outbox', true) = 'pending');
