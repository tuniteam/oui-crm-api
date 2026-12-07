-- SPEC-25 D4: server time of the cancellation of an activity.
ALTER TABLE "activities" ADD COLUMN "cancelled_at" TIMESTAMP(3);

-- Backfill: the latest "activity.cancel" entry of the audit log. A cancellation without trace stays NULL.
UPDATE "activities" a
SET "cancelled_at" = l.at
FROM (
  SELECT "object_id", MAX("created_at") AS at
  FROM "audit_logs"
  WHERE "action" = 'activity.cancel'
  GROUP BY "object_id"
) l
WHERE a."status" = 'CANCELLED' AND l."object_id" = a."id";
