-- Orders: delivery marker for paid digital files (2026-12-22).
--
-- delivered_at means the buyer's delivery email for a PAID digital row was
-- accepted by Resend. It is meaningful only for those rows (kind = 'digital',
-- stripe_session_id not starting 'free_'). The webhook claims it (sets it
-- where it is NULL) before mailing and sets it back to NULL if the customer
-- send fails, so a Stripe retry after a lost insert response still emails the
-- buyer. Originals and free claims: nothing reads it for them.
--
-- The backfill marks rows that already exist as delivered, so replaying an old
-- event does not re-mail an old buyer. It covers every kind = 'digital' row,
-- so existing free claims get stamped too (harmless, nothing reads it for
-- them); free claims made later, and all originals, stay NULL.
--
-- Safe to run before or after the deploy: without the column the webhook
-- falls back to its old behaviour. Re-running does not error, but once the
-- webhook uses the column, NULL on a paid digital row means "not delivered
-- yet", and running the UPDATE again would mark such a row as delivered.
ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ;

UPDATE orders
    SET delivered_at = created_at
    WHERE kind = 'digital' AND delivered_at IS NULL;
