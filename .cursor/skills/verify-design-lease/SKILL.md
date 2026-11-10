---
name: verify-design-lease
description: Check the Design Draft editing lease for a stolen hold, a save by a spectator, or an archive view that takes the lease. Use when you change design_lock.py, designLease.ts, the design-lock routes, or backend/formal/design_lease.
---

# Check the Design draft lease

A second person must not take a live editing lease. A spectator must not save. Opening an archived version must not hold the lease. If one of those breaks, two people can edit one draft, or a save lands while someone else is editing.

## What this checks

The server rule is `_decide` in `backend/app/services/design_lock.py`. One step in the check is one call of that function. The keys are the tab lease keys. Lapsed means `expires_at` is at or before now, which `_observe` computes. `_no_live_holder` is the publish and archive borrow, and the keyed save that is refused when the lease is free.

The two-tab story, including an archived version that never claims, is `backend/formal/design_lease/DesignLease.tla`. `YouClaim`, `YouLeave`, `YouSave`, `YouPublish`, `YouOpenArchive`, and `TheLeaseExpires` are the steps. `aliceView` and `bobView` are the version menu. That menu is `leaseStep` and `onScope` in `frontend/lib/designLease.ts`.

## Run the check

From `backend`, run:

```
python3 -m pytest tests/test_design_lease_model.py
```

A pass means every call of `_decide` for two keys, and expiry of a live hold, keeps the lease with its holder or frees it. The pass does not cover the whole product.

When you change those steps, read the TLA result with `/statechart`. The spec, the config, and the view are in `backend/formal/design_lease/`. A pytest pass is not a pass of the two-tab chart.

## A failure you can see

A claim that gives away a lease someone else still holds fails with `live lease moved from a to b on _Claim(key='b', username='bob')`. That line came from editing `_decide` so the other key received a live hold, then running the command above. The edit was removed. The check passes again.

If the pytest fails and the product change is intentional, update `_decide` and `tests/test_design_lease_model.py` together. Then read the TLA model with `/statechart`. If the pytest fails and the change is not intentional, the step it names is the counterexample. Fix `_decide`. Do not weaken the assertion to make the run pass.

If `/statechart` draws a break and the pytest passes, the TLA model and `_decide` have drifted. Trust `_decide` for one step. Trust the chart for two tabs only after the model matches the function again.

## Left out

Connection seats, formal run concurrency, the worker run heartbeat, and more than two tabs. The pytest does not run the React hook. The client rule that an archive view releases the lease is the TLA action `YouOpenArchive`, matched to `onScope`.

## Keep the check in step with the code

The lease code this check describes was last confirmed at `85c570a3ff9cfe42c32d30805c81381191047d0e`. That commit contains `design_lock.py` and `designLease.ts`. Move the commit forward only after you run the pytest and, when the steps changed, confirm with `/statechart` that the model still describes the code.

The files are `backend/app/services/design_lock.py`, `frontend/lib/designLease.ts`, `backend/tests/test_design_lease_model.py`, and `backend/formal/design_lease/`.

After a change that did not re-run this check, use `/maintain-formal-verification-skill`.
