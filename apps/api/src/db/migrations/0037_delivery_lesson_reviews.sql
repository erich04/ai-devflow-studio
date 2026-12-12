-- Corrections change eligibility without rewriting a successful job or its receipt.
ALTER TABLE execution_job_events DROP CONSTRAINT execution_job_events_event_type_check;
ALTER TABLE execution_job_events ADD CONSTRAINT execution_job_events_event_type_check CHECK (
  event_type IN ('enqueued','claimed','heartbeat','fenced_rejection','requeued_expired','requeued_failure',
    'failed_timeout','completed','failed','cancelled','lesson_quarantined','lesson_restored')
);
CREATE INDEX execution_lesson_review ON execution_job_events (job_id, id DESC)
  WHERE event_type IN ('lesson_quarantined','lesson_restored');
CREATE INDEX execution_delivery_history ON execution_jobs (org_id, project_id, updated_at DESC, id DESC)
  WHERE status='completed' AND executor_kind='native' AND sandbox_mode='docker' AND payload_json ? 'deliveryDigest';
