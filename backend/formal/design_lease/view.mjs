export const title = "Design draft editing lease";

export const state = (v) => ({
  Lease: v.holder === "none" ? "Free" : v.holder === "a" ? "Alice holds the draft" : "Bob holds the draft",
  Alice: v.aliceView === "archive" ? "Viewing an archive" : v.holder === "a" ? "Editing" : "Read only",
  Bob: v.bobView === "archive" ? "Viewing an archive" : v.holder === "b" ? "Editing" : "Read only",
});

export const step = (action) => {
  const name = typeof action === "string" ? action : String(action);
  if (name.includes("YouClaim")) return "you try to edit";
  if (name.includes("YouLeave")) return "you leave the draft";
  if (name.includes("TheLeaseExpires")) return "the lease expires";
  if (name.includes("YouOpenArchive")) return "you open an archived version";
  if (name.includes("YouOpenDraft")) return "you return to the draft";
  return null;
};

export const group = (v) => {
  if (v.aliceView === "archive" || v.bobView === "archive") return "Archive on screen";
  if (v.holder === "none") return "Free";
  return "Someone is editing";
};

export const colors = {
  Free: "teal",
  "Someone is editing": "blue",
  "Archive on screen": "tan",
};
