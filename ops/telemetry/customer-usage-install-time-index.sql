-- Run only against the separately attested telemetry source database owned by
-- the alexg.mov collector, never through the Website migration runner.
-- Check index definitions/validity before running. Do not silently reuse an
-- existing name. Concurrent builds cannot run inside a transaction.
SET lock_timeout = '5s';
SET statement_timeout = '15min';
SET maintenance_work_mem = '256MB';
SET max_parallel_maintenance_workers = 1;
CREATE INDEX CONCURRENTLY sidestream_telemetry_events_install_day_idx
  ON public.sidestream_telemetry_events (install_id_hash, occurred_at);
