import { test } from "node:test";
import assert from "node:assert/strict";
import { parseQuarantine } from "./arrivals.js";

test("never-opened quarantine (0x0081, flag 0x40 clear) is not opened", () => {
  const q = parseQuarantine("0081;5f5e1000;Safari;5B0F1D2A-0000-0000-0000-000000000000\n");
  assert.equal(q?.opened, false);
  assert.equal(q?.at, 0x5f5e1000 * 1000);
  assert.equal(q?.agent, "Safari");
});

test("opened quarantine (0x00c1, flag 0x40 set) is opened", () => {
  const q = parseQuarantine("00c1;5f5e1000;Chrome;ABC\n");
  assert.equal(q?.opened, true);
  assert.equal(q?.agent, "Chrome");
});

test("only the 0x40 bit decides opened", () => {
  assert.equal(parseQuarantine("0040;5f5e1000;Safari")?.opened, true);
  assert.equal(parseQuarantine("0001;5f5e1000;Safari")?.opened, false);
  assert.equal(parseQuarantine("0083;5f5e1000;Safari")?.opened, false);
});

test("missing timestamp and agent become undefined", () => {
  const q = parseQuarantine("0081");
  assert.equal(q?.opened, false);
  assert.equal(q?.at, undefined);
  assert.equal(q?.agent, undefined);
});

test("unparseable output yields undefined", () => {
  assert.equal(parseQuarantine(""), undefined);
  assert.equal(parseQuarantine("garbage;1;2"), undefined);
});
