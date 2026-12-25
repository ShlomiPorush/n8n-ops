-- rollout: downtime
UPDATE "access_requests" SET "email_sent_at" = NULL WHERE "status" = 'pending';
