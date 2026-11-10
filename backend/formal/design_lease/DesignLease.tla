---- MODULE DesignLease ----
\* Design Draft soft lock. One task, two browser tabs.
\* One server step is one call of design_lock._decide.
\* YouOpenArchive is onScope in frontend/lib/designLease.ts returning archive and release.
\* Checked with TLC: NoDirectSteal, ArchiveIsQuiet, AtMostOneEditor.
\* A live holder is a single tab key. Expiry and leaving both return the lease to free.
\* There is no action that moves the holder from one tab to the other.
\* Opening an archived version releases the lease and never claims.

EXTENDS Integers, FiniteSets

Tabs == {"a", "b"}

VARIABLES holder, prev, aliceView, bobView
vars == <<holder, prev, aliceView, bobView>>

View(t) == IF t = "a" THEN aliceView ELSE bobView

TypeOK ==
  /\ holder \in {"none"} \cup Tabs
  /\ prev \in {"none"} \cup Tabs
  /\ aliceView \in {"draft", "archive"}
  /\ bobView \in {"draft", "archive"}

Init ==
  /\ holder = "none"
  /\ prev = "none"
  /\ aliceView = "draft"
  /\ bobView = "draft"

Remember == prev' = holder

\* you try to edit the draft
YouClaim(t) ==
  /\ View(t) = "draft"
  /\ \/ /\ holder \in {"none", t}
        /\ holder' = t
     \/ /\ holder \notin {"none", t}
        /\ UNCHANGED holder
  /\ Remember
  /\ UNCHANGED <<aliceView, bobView>>

\* you leave the draft, or you click the release control, which leaves the page
YouLeave(t) ==
  /\ View(t) = "draft"
  /\ holder' = IF holder = t THEN "none" ELSE holder
  /\ Remember
  /\ UNCHANGED <<aliceView, bobView>>

\* the heartbeat stops and the lease expires
TheLeaseExpires ==
  /\ holder # "none"
  /\ holder' = "none"
  /\ Remember
  /\ UNCHANGED <<aliceView, bobView>>

\* you save. Only the live holder can. This does not change who holds the lease.
YouSave(t) ==
  /\ View(t) = "draft"
  /\ holder = t
  /\ Remember
  /\ UNCHANGED <<holder, aliceView, bobView>>

\* a script saves while nobody is editing
AScriptSaves ==
  /\ holder = "none"
  /\ Remember
  /\ UNCHANGED <<holder, aliceView, bobView>>

\* you publish or archive. The holder may. A free lease is borrowed for this step and not kept.
YouPublish(t) ==
  /\ View(t) = "draft"
  /\ holder \in {t, "none"}
  /\ Remember
  /\ UNCHANGED <<holder, aliceView, bobView>>

\* you open an archived version. If you held the lease, you release it. You do not claim.
YouOpenArchive(t) ==
  /\ View(t) = "draft"
  /\ holder' = IF holder = t THEN "none" ELSE holder
  /\ Remember
  /\ IF t = "a" THEN
       /\ aliceView' = "archive"
       /\ UNCHANGED bobView
     ELSE
       /\ bobView' = "archive"
       /\ UNCHANGED aliceView

\* you return from an archived version to the draft. Claiming is a later step.
YouOpenDraft(t) ==
  /\ View(t) = "archive"
  /\ IF t = "a" THEN
       /\ aliceView' = "draft"
       /\ UNCHANGED bobView
     ELSE
       /\ bobView' = "draft"
       /\ UNCHANGED aliceView
  /\ Remember
  /\ UNCHANGED holder

Next ==
  \/ \E t \in Tabs :
       YouClaim(t) \/ YouLeave(t) \/ YouSave(t) \/ YouPublish(t)
         \/ YouOpenArchive(t) \/ YouOpenDraft(t)
  \/ TheLeaseExpires
  \/ AScriptSaves

Spec == Init /\ [][Next]_vars

\* The holder changes only by a claim from free, or by a release or an expiry back to free.
NoDirectSteal ==
  holder = prev \/ holder = "none" \/ prev = "none"

\* An archived view does not hold the lease.
ArchiveIsQuiet ==
  /\ (aliceView = "archive" => holder # "a")
  /\ (bobView = "archive" => holder # "b")

\* At most one tab is the editor.
AtMostOneEditor ==
  Cardinality({ t \in Tabs : View(t) = "draft" /\ holder = t }) <= 1

====
