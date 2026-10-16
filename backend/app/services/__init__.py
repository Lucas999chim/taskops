"""Run lifecycle services.

Two locks stay separate:

- ``trigger_dag`` is the user/API concurrency lock. A conflict commits an
  append-only ``trigger_rejected`` audit and raises ``ConcurrencyConflict``.
- ``claim_next_job`` is the worker job-claim lock. It moves one queued run to
  running and stores ``worker_id`` plus ``heartbeat_at``. It does not read
  ``concurrency`` and does not write ``trigger_rejected``.
- ``recover_stale_runs`` marks a running run failed when its heartbeat is older
  than the configured timeout. With requeue enabled it returns that run to the
  queue once first. It is not the trigger lock and it is not Clear.
- ``clear_run`` reopens one terminal run on the same id. It is not either lock.
- ``execute_claimed_run`` runs bash, sql_execute, ssh, python, timedelta, and branch after a claim. It is not a lock.
"""
