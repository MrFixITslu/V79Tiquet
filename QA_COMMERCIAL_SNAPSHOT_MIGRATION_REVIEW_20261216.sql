-- Tiquet isolated review only. Apply after planning outbox base table exists.
-- Existing historical events remain NULL; never infer missing financial terms.
ALTER TABLE tiquet_planning_outbox ADD COLUMN IF NOT EXISTS commercial_snapshot JSONB;
