import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../live.js", import.meta.url), "utf8");
const context = vm.createContext({ AbortController, DOMException, URLSearchParams, setTimeout, clearTimeout });
vm.runInContext(source, context);
const { NativeClient, TopicSession } = context.LDLive;

function windowFixture() {
  const listeners = new Set(), sent = [];
  const target = {
    location: new URL("https://linux.do/"),
    addEventListener(type, fn) { if (type === "message") listeners.add(fn); },
    removeEventListener(type, fn) { if (type === "message") listeners.delete(fn); },
    postMessage(message, origin) { sent.push({ message, origin }); }
  };
  const emit = (data, source = target, origin = target.location.origin) => {
    for (const listener of listeners) listener({ data, source, origin });
  };
  const response = (request, result, error) => emit({
    type: "linux-do-reader:native-response",
    clientId: request.clientId,
    requestId: request.requestId,
    ok: !error,
    result,
    error
  });
  return { target, sent, emit, response, listeners };
}

test("the bridge client verifies source, origin, client/request ids and accepts structured native errors", async () => {
  const f = windowFixture(), client = new NativeClient({ window: f.target });
  const pending = client.context();
  const request = f.sent[0].message;
  const event = { type: "linux-do-reader:native-response", clientId: request.clientId, requestId: request.requestId, ok: true, result: { user: null } };
  f.emit(event, {});
  f.emit(event, f.target, "https://evil.example");
  f.emit({ ...event, clientId: "other" });
  assert.equal(client.pending.size, 1);
  f.response(request, null, { code: "NATIVE_UNAVAILABLE", message: "native unavailable", status: 503 });
  await assert.rejects(pending, error => error.message === "native unavailable" && error.status === 503);
  client.close();
  assert.equal(f.listeners.size, 0);
});

test("bridge rejects non-home actions and supports fire-and-forget cancelReply", async () => {
  const f = windowFixture(), client = new NativeClient({ window: f.target });
  client.cancelReply(123);
  client.cancelReply(-1);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].message.action, "cancel-reply");
  assert.deepEqual(JSON.parse(JSON.stringify(f.sent[0].message.payload)), { topicId: 123 });
  assert.equal(f.sent[0].message.requestId, undefined);
  f.target.location = new URL("https://linux.do/topic/123");
  await assert.rejects(client.reply({ id: 123 }), /首页/);
  await assert.rejects(client.context(), /首页/);
  client.close();
});

test("closing the client cancels pending native replies without publishing or replaying anything", async () => {
  const f = windowFixture(), client = new NativeClient({ window: f.target });
  const promise = client.reply({ id: 123 }, { id: 102, post_number: 2 });
  client.close();
  await assert.rejects(promise, error => error.name === "AbortError");
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[0].message.action, "reply");
  assert.equal(f.sent[0].message.payload.quote, undefined);
  assert.equal(f.sent[1].message.action, "dispose");
  assert.equal(client.pending.size, 0);
  client.cancelReply(123);
  assert.equal(f.sent.length, 2);
});

test("reply forwards optional quote payload without altering standard 2-arg replies", async () => {
  const f = windowFixture(), client = new NativeClient({ window: f.target });
  const quote = { text: "quoted line", full: true };
  const p = client.reply({ id: 123 }, { id: 102, post_number: 2 }, quote);
  assert.equal(f.sent[0].message.action, "reply");
  assert.deepEqual(JSON.parse(JSON.stringify(f.sent[0].message.payload.quote)), quote);
  f.response(f.sent[0].message, { opened: true });
  assert.deepEqual(await p, { opened: true });
  client.close();
});

test("native client contains no live polling, TopicSession, MessageBus subscription, presence write, or read tracking", () => {
  assert.equal(TopicSession, undefined);
  assert.doesNotMatch(source, /TopicSession|fetch\s*\(|setInterval\s*\(|MessageBus|presence|track_visit|\/timings|markRead|\bwatch\s*\(|\bunwatch\s*\(/);
});
