-- Durable delayed retries and finer node statuses ("retrying", "waiting_for_provider", "using_fallback").
-- Additive only: both columns are nullable, existing rows are unchanged.
ALTER TABLE "NodeExecution" ADD COLUMN "retryAt" TIMESTAMPTZ(3);
ALTER TABLE "NodeExecution" ADD COLUMN "statusDetail" TEXT;
