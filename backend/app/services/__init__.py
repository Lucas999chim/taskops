"""Run lifecycle services.

Two locks stay separate:

- ``trigger_dag`` is the user/API single_run lock. A conflict commits an
  append-only ``trigger_rejected`` audit and raises ``SingleRunConflict``.
- ``claim_next_job`` is the worker job-claim lock. It moves one queued run to
  running. It does not read ``single_run`` and does not write ``trigger_rejected``.
- ``clear_run`` reopens one terminal run on the same id. It is not either lock.
- ``execute_claimed_run`` runs bash, sql_execute, ssh, python, and timedelta after a claim. It is not a lock.
"""
