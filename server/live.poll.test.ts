import { test } from "node:test";
import assert from "node:assert/strict";
import { act, createElement } from "react";

// The project has no DOM library, so this is just enough of one for react-dom to mount into.
class FakeNode {
  nodeType: number;
  nodeName: string;
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  ownerDocument: unknown;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  style = { setProperty() {} };
  textContent = "";
  constructor(name: string, type = 1, owner?: unknown) {
    this.nodeName = this.tagName = name.toUpperCase();
    this.nodeType = type;
    this.ownerDocument = owner;
  }
  get firstChild() { return this.childNodes[0] ?? null; }
  appendChild(c: FakeNode) { c.parentNode = this; this.childNodes.push(c); return c; }
  insertBefore(c: FakeNode, before: FakeNode) { c.parentNode = this; this.childNodes.splice(this.childNodes.indexOf(before), 0, c); return c; }
  removeChild(c: FakeNode) { this.childNodes.splice(this.childNodes.indexOf(c), 1); c.parentNode = null; return c; }
  setAttribute() {}
  removeAttribute() {}
  addEventListener() {}
  removeEventListener() {}
}

const doc: any = new FakeNode("#document", 9);
doc.createElement = (name: string) => new FakeNode(name, 1, doc);
doc.createElementNS = (_ns: string, name: string) => new FakeNode(name, 1, doc);
doc.createTextNode = () => new FakeNode("#text", 3, doc);
doc.documentElement = doc.createElement("html");
Object.assign(globalThis, { window: globalThis, document: doc, HTMLIFrameElement: class {}, IS_REACT_ACT_ENVIRONMENT: true });

test("the Live view re-polls /api/live every few seconds until it is closed", async (t) => {
  const { createRoot } = await import("react-dom/client");
  const { Live, LIVE_POLL_MS } = await import("../web/src/components/Live.js");
  assert.ok(LIVE_POLL_MS >= 2_000 && LIVE_POLL_MS <= 10_000, `${LIVE_POLL_MS}ms is not "every few seconds"`);

  t.mock.timers.enable({ apis: ["setInterval"] });
  const asked: string[] = [];
  // Never answers, so the page stays in its first state and only the timer drives it.
  t.mock.method(globalThis, "fetch", (url: string) => {
    asked.push(url);
    return new Promise<Response>(() => {});
  });

  const root = createRoot(doc.createElement("div"));
  await act(async () => root.render(createElement(Live, { onOpen: () => {} })));
  assert.deepEqual(asked, ["/api/live"], "asks as soon as the page opens");

  t.mock.timers.tick(LIVE_POLL_MS - 1);
  assert.equal(asked.length, 1, "does not ask again early");
  t.mock.timers.tick(1);
  assert.equal(asked.length, 2, "asks again after one interval");
  t.mock.timers.tick(LIVE_POLL_MS);
  assert.deepEqual(asked, ["/api/live", "/api/live", "/api/live"]);

  await act(async () => root.unmount());
  t.mock.timers.tick(LIVE_POLL_MS * 3);
  assert.equal(asked.length, 3, "stops asking once the page is closed");
});
