import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSelfReport, type Socket } from "./network.js";

const ME = 4242;

test("an outbound internet socket for our own pid is reported in outbound", () => {
  const socks: Socket[] = [
    { pid: ME, command: "node", protocol: "TCP", name: "192.168.1.5:50000->93.184.216.34:443", state: "ESTABLISHED" },
  ];
  const r = buildSelfReport(socks, ME);
  assert.equal(r.pid, ME);
  assert.equal(r.outbound.length, 1);
  assert.equal(r.outbound[0].remote, "93.184.216.34");
  assert.equal(r.outbound[0].port, 443);
});

test("other processes' sockets are ignored", () => {
  const socks: Socket[] = [
    { pid: ME + 1, command: "other", protocol: "TCP", name: "10.0.0.2:5000->93.184.216.34:443", state: "ESTABLISHED" },
  ];
  assert.deepEqual(buildSelfReport(socks, ME).outbound, []);
});

test("loopback connections and listeners are not outbound", () => {
  const socks: Socket[] = [
    { pid: ME, command: "node", protocol: "TCP", name: "127.0.0.1:5000->127.0.0.1:6000", state: "ESTABLISHED" },
    { pid: ME, command: "node", protocol: "TCP", name: "127.0.0.1:7777", state: "LISTEN" },
  ];
  const r = buildSelfReport(socks, ME);
  assert.deepEqual(r.outbound, []);
  assert.deepEqual(r.listening, ["TCP port 7777"]);
});
