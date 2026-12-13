import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  documentIsVisible,
  subscribeDocumentVisibility,
  useDocumentVisible,
  type VisibilityDocument,
} from "@/lib/useDocumentVisible";

class FakeDocument {
  visibilityState: DocumentVisibilityState = "visible";
  private listeners = new Set<() => void>();

  addEventListener(type: string, listener: () => void) {
    if (type === "visibilitychange") this.listeners.add(listener);
  }

  removeEventListener(type: string, listener: () => void) {
    if (type === "visibilitychange") this.listeners.delete(listener);
  }

  setVisibility(state: DocumentVisibilityState) {
    this.visibilityState = state;
    for (const listener of [...this.listeners]) listener();
  }

  get listenerCount(): number {
    return this.listeners.size;
  }
}

function asDocument(fake: FakeDocument): VisibilityDocument {
  return fake as unknown as VisibilityDocument;
}

describe("documentIsVisible", () => {
  it("treats a missing document as visible for SSR and Node tests", () => {
    expect(documentIsVisible(null)).toBe(true);
  });

  it("reads the live visibilityState", () => {
    const fake = new FakeDocument();
    expect(documentIsVisible(asDocument(fake))).toBe(true);
    fake.visibilityState = "hidden";
    expect(documentIsVisible(asDocument(fake))).toBe(false);
    fake.visibilityState = "visible";
    expect(documentIsVisible(asDocument(fake))).toBe(true);
  });
});

describe("subscribeDocumentVisibility", () => {
  it("reports hidden and visible changes and unsubscribes cleanly", () => {
    const fake = new FakeDocument();
    const seen: boolean[] = [];
    const stop = subscribeDocumentVisibility((visible) => seen.push(visible), asDocument(fake));

    fake.setVisibility("hidden");
    fake.setVisibility("visible");
    expect(seen).toEqual([false, true]);

    stop();
    expect(fake.listenerCount).toBe(0);
    fake.setVisibility("hidden");
    expect(seen).toEqual([false, true]);
  });

  it("is a no-op without a document", () => {
    const stop = subscribeDocumentVisibility(() => {
      throw new Error("must not fire without a document");
    }, null);
    expect(() => stop()).not.toThrow();
  });
});

describe("useDocumentVisible", () => {
  it("renders as visible without a document", () => {
    function Probe() {
      const visible = useDocumentVisible();
      return createElement("span", null, visible ? "visible" : "hidden");
    }

    expect(renderToString(createElement(Probe))).toBe("<span>visible</span>");
  });
});
