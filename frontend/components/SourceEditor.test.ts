import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";

import { openPlaceholder } from "@/components/SourceEditor";

function editorState(doc: string): EditorState {
  return EditorState.create({ doc });
}

describe("SourceEditor openPlaceholder", () => {
  it("matches an unfinished placeholder on the current line", () => {
    const doc = "SELECT '{{ var. }}'";
    const pos = doc.indexOf("var.") + "var.".length;
    expect(openPlaceholder(editorState(doc), pos)).toEqual({
      from: doc.indexOf("{{"),
      to: doc.indexOf("}}") + 2,
      query: " var.",
    });
  });

  it("stops scanning when a newline appears before the cursor", () => {
    const doc = "-- {{ var.\nSELECT 1";
    expect(openPlaceholder(editorState(doc), doc.length)).toBeNull();
  });

  it("does not treat a closing delimiter on a later line as the end of the placeholder", () => {
    const doc = "{{ xcom.n1.\n}}";
    const pos = doc.indexOf("\n");
    expect(openPlaceholder(editorState(doc), pos)).toEqual({
      from: 0,
      to: pos,
      query: " xcom.n1.",
    });
  });
});
