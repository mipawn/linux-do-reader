import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../native.js", import.meta.url), "utf8");
const plain = value => JSON.parse(JSON.stringify(value));
const settle = () => new Promise(resolve => setImmediate(resolve));

class Record {
  constructor(data = {}) { Object.assign(this, data); }
  get(key) { return key.split(".").reduce((value, part) => value?.[part], this); }
  set(key, value) { this[key] = value; }
  setProperties(data) { Object.assign(this, data); }
  getProperties(...keys) { return Object.fromEntries(keys.map(key => [key, this.get(key)])); }
}

function evented() {
  const handlers = new Map();
  return {
    handlers,
    on(name, callback) { const list = handlers.get(name) || []; list.push(callback); handlers.set(name, list); },
    off(name, callback) { handlers.set(name, (handlers.get(name) || []).filter(item => item !== callback)); },
    trigger(name, ...args) { for (const callback of [...(handlers.get(name) || [])]) callback(...args); }
  };
}

function fixture(options = {}) {
  const outputs = [], lookups = [], moduleRequests = [], draftGets = [], opened = [], records = [];
  const listeners = new Map();
  const navigation = evented();
  navigation.addEventListener = navigation.on;
  const appEvents = evented(), router = evented();
  const styleValues = new Map(), hydratedRecords = new Map();
  const document = {
    documentElement: { style: {
      setProperty(key, value) { styleValues.set(key, value); },
      removeProperty(key) { styleValues.delete(key); },
      getPropertyValue(key) { return styleValues.get(key) || ""; }
    } },
    querySelector(selector) { return selector === "button.login-button" ? options.loginControl : null; },
    getElementById(id) {
      if (id !== "data-preloaded") return null;
      if (options.preloadedAttr) return { textContent: "", dataset: { preloaded: JSON.stringify(options.preloadedAttr) } };
      return options.preloaded ? { textContent: JSON.stringify(options.preloaded) } : null;
    }
  };
  const window = {
    location: { origin: options.origin || "https://linux.do", pathname: options.pathname || "/" },
    navigation,
    addEventListener(name, callback) { const list = listeners.get(name) || []; list.push(callback); listeners.set(name, list); },
    postMessage(value, origin) { outputs.push({ value: plain(value), origin }); }
  };
  const store = {
    createRecord(type, data) {
      const key = `${type}:${data.id}`;
      const existing = options.nativeHydration && data.id && hydratedRecords.get(key);
      if (existing) {
        // Discourse Store._hydrate mutates attrs/munge output: unchanged fields
        // (draft_key included) are deleted before existing.setProperties().
        const id = data.id;
        delete data.id;
        for (const field of Object.keys(data)) if (existing[field] === data[field]) delete data[field];
        existing.setProperties(data);
        data.id = id;
        records.push({ type, data, result: existing });
        return existing;
      }
      const result = new Record(data);
      if (type === "topic") result.postStream = { updateFromJson(json) { this.data = json; } };
      if (data.id) hydratedRecords.set(key, result);
      records.push({ type, data, result });
      return result;
    }
  };
  const Composer = { REPLY: "reply", OPEN: "open", DRAFT: "draft", CLOSED: "closed", FULLSCREEN: "fullscreen", SAVING: "saving", isEditDraft: value => value.action === "edit" };
  const composer = {
    model: options.model,
    set(key, value) { this[key] = value; },
    async open(opts) {
      if (!opts.draftKey) throw new Error("composer opened without a proper draft key");
      opened.push(opts);
      appEvents.trigger("composer:will-open");
      if (options.cancelOpen) return;
      this.skipJumpOnSave = opts.skipJumpOnSave;
      this.model = new Record({ ...opts.draft, topic: opts.topic, post: opts.post, action: opts.draft?.action || opts.action, draftKey: opts.draftKey,
        draftSequence: opts.draftSequence, reply: opts.draft?.reply ?? opts.reply ?? opts.quote ?? "", composeState: "open", composerHeight: "255px" });
      this.model.setReplyTo = function (postNumber, user) { this.setProperties({ reply_to_post_number: postNumber ?? null, reply_to_user: postNumber ? user : null }); };
      if (!opts.draft) this.model.setReplyTo(opts.post?.post_number, opts.post && { id: opts.post.user_id, username: opts.post.username });
      document.documentElement.style.setProperty("--composer-height", this.model.composerHeight);
    },
    openIfDraft() {
      if (this.model?.composeState !== Composer.DRAFT) return false;
      this.model.set("composeState", Composer.OPEN);
      document.documentElement.style.setProperty("--composer-height", this.model.composerHeight);
      return true;
    },
    save(...args) { if (options.nativeSave) return Reflect.apply(options.nativeSave, this, args); throw new Error("bridge must never save or post"); },
    close() { throw new Error("bridge must not silently close a dirty draft"); }
  };
  const Draft = {
    async get(key) {
      draftGets.push(key);
      return options.draftResponse ? await options.draftResponse(key) : { draft: null, draft_sequence: 5 };
    },
    clear() { throw new Error("bridge must never delete a draft"); },
    save() { throw new Error("bridge must never save a draft"); }
  };
  const services = {
    "service:current-user": Object.hasOwn(options, "user") ? options.user : new Record({ id: 7, username: "patrick", avatar_template: "/avatar/{size}.png", email: "private@example.test", csrf: "do-not-leak" }),
    "service:site": new Record({ categories: [{ id: 2, name: "开发", slug: "development", color: "0088CC", read_restricted: true, internal_secret: "not-public" }], top_tags: [{ id: 3, name: "js", count: 9, secret: "not-public" }] }),
    "service:site-settings": { site_archived: options.siteArchived || false, ...options.siteSettings },
    "service:app-events": appEvents,
    "service:router": router,
    "service:store": store,
    "service:composer": options.noComposer ? null : composer
  };
  const owner = { lookup(name) { lookups.push(name); return services[name]; } };
  const modules = {
    "discourse/lib/get-owner": { getOwnerWithFallback: () => options.noOwner ? undefined : owner },
    "discourse/lib/preload-store": { default: { get: key => options.preloadValues?.[key] } },
    "discourse/models/composer": { default: Composer },
    "discourse/models/draft": { default: options.noDraft ? {} : Draft },
    ...(options.emojiModule ? { "pretty-text/emoji": options.emojiModule } : {}),
    ...(options.getUrlModule ? { "discourse/lib/get-url": options.getUrlModule } : {}),
    ...(options.quoteModule ? { "discourse/lib/quote": options.quoteModule } : {})
  };
  window.require = name => { moduleRequests.push(name); if (!modules[name]) throw new Error("unknown module"); return modules[name]; };
  if (options.globalOwner) window.Discourse = { __container__: owner };
  if (options.globalBus) window.MessageBus = bus;
  const context = vm.createContext({ window, document, location: window.location, URL, console });
  vm.runInContext(source, context);
  let requestId = 0;
  const dispatch = async (name, value) => { await Promise.all((listeners.get(name) || []).map(callback => callback(value))); };
  async function request(action, payload, extra = {}) {
    const id = extra.requestId ?? ++requestId;
    const message = { type: "linux-do-reader:native-request", clientId: extra.clientId || "reader-client", requestId: id, action, payload };
    if (extra.fireAndForget) delete message.requestId;
    await dispatch("message", { source: extra.source || window, origin: extra.origin || "https://linux.do", data: message });
    return outputs.map(item => item.value).findLast(item => item.type === "linux-do-reader:native-response" && item.requestId === id && item.clientId === message.clientId);
  }
  const events = () => outputs.map(item => item.value).filter(item => item.type === "linux-do-reader:native-event");
  return { window, document, context, appEvents, router, navigation, services, composer, store, opened, records, draftGets,
    outputs, lookups, moduleRequests, listeners, dispatch, request, events };
}

const topic = (extra = {}) => ({ id: 123, title: "讨论", draft_key: "topic_123", draft_sequence: 5, details: { can_create_post: true }, post_stream: { stream: [10, 12], posts: [] }, ...extra });
const floor = (extra = {}) => ({ id: 12, topic_id: 123, post_number: 2, username: "author", user_id: 8, avatar_template: "/avatar.png", post_type: 1, ...extra });

// These tests intentionally stub the already running site services. No browser,
// Discourse endpoint, external post, second poller or workspace build is needed.

test("context only exposes preload/service metadata without email, CSRF, presence, or MessageBus work", async () => {
  const f = fixture();
  const response = await f.request("context");
  assert.equal(response.ok, true);
  assert.equal(response.result.user.username, "patrick");
  assert.equal("presenceEnabled" in response.result, false);
  assert.deepEqual(response.result.tags, [{ id: 3, name: "js", count: 9 }]);
  assert.equal(response.result.categories[0].id, 2);
  assert.equal(response.result.categories[0].read_restricted, true);
  assert.doesNotMatch(JSON.stringify(response), /private@example|do-not-leak|internal_secret|not-public/);
  assert.equal(f.lookups.includes("service:presence"), false);
  assert.equal(f.lookups.includes("service:message-bus"), false);
  assert.equal(f.draftGets.length, 0);
  assert.ok(f.outputs.every(item => item.origin === "https://linux.do"));
  assert.doesNotMatch(source, /\b(?:fetch|setInterval|setTimeout|XMLHttpRequest)\s*\(/);
});

test("preload fallback reads both script textContent and data-preloaded attribute without consuming preload data", async () => {
  for (const preloadedOption of [
    { preloaded: {
      currentUser: JSON.stringify({ id: 5, username: "cached", email: "private", authenticity_token: "secret" }),
      site: JSON.stringify({ categories: [{ id: 6, name: "分享" }], top_tags: ["linux"] })
    } },
    { preloadedAttr: {
      currentUser: JSON.stringify({ id: 5, username: "cached", email: "private", authenticity_token: "secret" }),
      site: JSON.stringify({ categories: [{ id: 6, name: "分享" }], top_tags: ["linux"] })
    } }
  ]) {
    const f = fixture({ noOwner: true, ...preloadedOption });
    const a = await f.request("context"), b = await f.request("context");
    assert.equal(a.result.user.username, "cached");
    assert.deepEqual(a.result, b.result);
    assert.deepEqual(a.result.tags, [{ name: "linux" }]);
    assert.doesNotMatch(JSON.stringify(a), /email|authenticity_token|secret/);
  }
});

test("origin/source validation and one-time installation reject foreign page messages", async () => {
  const f = fixture();
  for (const extra of [{ origin: "https://example.com" }, { origin: "http://linux.do" }, { source: {} }]) assert.equal(await f.request("context", undefined, extra), undefined);
  assert.equal(f.outputs.length, 0);
  vm.runInContext(source, f.context);
  assert.equal(f.listeners.get("message").length, 1);
  const foreign = fixture({ origin: "https://example.com" });
  assert.equal(foreign.listeners.size, 0);
});

test("only the exact homepage permits context and reply", async () => {
  for (const pathname of ["/t/123", "/topic/123", "/topic", "/latest", "/c/4", "/tag/linux", "/u/patrick", "/login", "//"]) {
    const f = fixture({ pathname });
    for (const action of ["context", "reply"]) {
      const response = await f.request(action, { topic: topic(), post: floor() });
      assert.equal(response.ok, false, pathname);
      assert.equal(response.error.code, "NOT_HOMEPAGE", pathname);
    }
    assert.equal(f.opened.length, 0);
    assert.equal(f.draftGets.length, 0);
  }
});

test("reply builds native Topic/Post and opens REPLY with server draft identity and skipJumpOnSave", async () => {
  const f = fixture();
  const response = await f.request("reply", { topic: topic(), post: floor() });
  assert.equal(response.ok, true);
  assert.equal(response.result.opened, true);
  assert.equal(f.draftGets.length, 1);
  assert.equal(f.draftGets[0], "topic_123");
  const opts = f.opened[0];
  assert.equal(opts.action, "reply");
  assert.equal(opts.draftKey, "topic_123");
  assert.equal(opts.draftSequence, 5);
  assert.equal(opts.skipJumpOnSave, true);
  assert.ok(opts.topic instanceof Record);
  assert.ok(opts.post instanceof Record);
  assert.equal(opts.post.post_number, 2);
  assert.equal(opts.post.topic, opts.topic);
  assert.equal(opts.topic.postStream.data.stream[1], 12);
  assert.equal(f.window.location.pathname, "/");
});

test("cached Discourse hydration cannot consume reply identity when reopening after native close", async () => {
  const calls = [];
  const f = fixture({ nativeHydration: true, nativeSave(force, opts) { calls.push({ force, opts }); return opts; } });
  const originalSave = f.composer.save;
  const payload = { topic: topic(), post: floor() }, snapshot = plain(payload);
  assert.equal((await f.request("reply", payload)).result.opened, true);
  const firstModel = f.composer.model, firstTopic = firstModel.topic;
  // Native save-and-close has already preserved its draft and sets model=null.
  // Simulate only the close lifecycle, never submit or delete any draft.
  f.composer.model = null;
  f.document.documentElement.style.removeProperty("--composer-height");
  assert.equal((await f.request("reply", payload)).result.opened, true);
  assert.notEqual(f.composer.model, firstModel);
  assert.equal(f.composer.model.topic, firstTopic, "native identity-map record is reused");
  assert.equal(f.records.filter(record => record.type === "topic").at(-1).data.draft_key, undefined, "mock genuinely consumes unchanged draft identity");
  assert.deepEqual(payload, snapshot, "native hydration owns a copy, not request attrs");
  assert.deepEqual(f.opened.map(opts => [opts.draftKey, opts.draftSequence]), [["topic_123", 5], ["topic_123", 5]]);
  assert.deepEqual(f.draftGets, ["topic_123", "topic_123"]);
  assert.equal(f.document.documentElement.style.getPropertyValue("--composer-height"), "255px");
  assert.equal(calls.length, 0, "opening and reopening never submits");
  assert.equal(f.composer.save(false, { jump: true }).jump, false);
  assert.equal(calls.length, 1, "reopening does not nest old save guards");
  await f.request("dispose", {});
  assert.equal(f.composer.save, originalSave);
});

test("collapsed native replies use openIfDraft to restore height, body and save protection", async () => {
  const f = fixture({ nativeSave(_force, opts) { return opts; } });
  await f.request("reply", { topic: topic(), post: floor() });
  const model = f.composer.model;
  model.setProperties({ reply: "private unsaved body", whisper: true, composeState: "draft", composerHeight: "410px" });
  f.document.documentElement.style.setProperty("--composer-height", "40px");
  const response = await f.request("reply", { topic: topic(), post: floor({ id: 13, post_number: 3 }) });
  assert.equal(response.result.opened, true);
  assert.equal(f.composer.model, model);
  assert.equal(model.reply, "private unsaved body");
  assert.equal(model.whisper, true);
  assert.equal(model.composeState, "open");
  assert.equal(f.document.documentElement.style.getPropertyValue("--composer-height"), "410px");
  assert.equal(model.reply_to_post_number, 3);
  assert.equal(model.reply_to_user.username, "author");
  assert.equal(model.reply_to_user.id, 8);
  assert.equal(f.opened.length, 1);
  assert.equal(f.draftGets.length, 1);
  assert.equal(f.composer.save(false, { jump: true }).jump, false);
  assert.doesNotMatch(JSON.stringify(response), /private unsaved body/);
  await f.request("reply", { topic: topic() });
  assert.equal(model.post, null);
  assert.equal(model.reply_to_post_number, null);
  assert.equal(model.reply_to_user, null);
  assert.equal(model.reply, "private unsaved body");
});

test("unsupported collapsed lifecycle fails without changing the native draft or target", async () => {
  const f = fixture();
  await f.request("reply", { topic: topic(), post: floor() });
  const model = f.composer.model, oldPost = model.post;
  model.setProperties({ reply: "keep original", composeState: "draft" });
  f.composer.openIfDraft = undefined;
  const response = await f.request("reply", { topic: topic(), post: floor({ id: 13, post_number: 3 }) });
  assert.equal(response.error.code, "COMPOSER_UNSUPPORTED");
  assert.equal(model.composeState, "draft");
  assert.equal(model.post, oldPost);
  assert.equal(model.reply, "keep original");
  assert.equal(f.opened.length, 1);
  assert.equal(f.draftGets.length, 1);
});

test("persisted reply drafts keep native registered fields and targets for future autosave", async () => {
  const data = { action: "reply", reply: "private saved body", whisper: true, typingTime: 23,
    reply_to_post_number: 6, reply_to_user: { id: 9, username: "saved-author" }, pluginField: { keep: true } };
  const f = fixture({ draftResponse: async () => ({ draft: JSON.stringify(data), draft_sequence: 11 }) });
  const response = await f.request("reply", { topic: topic(), post: floor() });
  assert.equal(response.result.opened, true);
  assert.deepEqual(plain(f.opened[0].draft), data);
  assert.equal(f.composer.model.reply_to_post_number, 6, "restoration never silently changes a saved draft's target");
  assert.equal(f.composer.model.typingTime, 23);
  assert.deepEqual(plain(f.composer.model.pluginField), { keep: true });
  assert.equal(f.composer.model.draftSequence, 11);
  assert.doesNotMatch(JSON.stringify(response), /private saved body|saved-author|pluginField/);
});

test("fullscreen same-topic replies remain fullscreen and retain the unsaved body", async () => {
  const f = fixture();
  await f.request("reply", { topic: topic(), post: floor() });
  const model = f.composer.model;
  model.setProperties({ composeState: "fullscreen", reply: "fullscreen draft" });
  const response = await f.request("reply", { topic: topic(), post: floor({ id: 13, post_number: 3 }) });
  assert.equal(response.result.opened, true);
  assert.equal(model.composeState, "fullscreen");
  assert.equal(model.reply, "fullscreen draft");
  assert.equal(f.opened.length, 1);
});

test("reply to the first floor is native topic-level reply, not reply_to_post_number 1", async () => {
  const f = fixture();
  await f.request("reply", { topic: topic(), post: floor({ id: 10, post_number: 1 }) });
  assert.equal(f.opened[0].post, undefined);
  assert.equal(f.records.filter(record => record.type === "post").length, 0);
});

test("login uses the actual native control and never guesses a composer or save API", async () => {
  let clicked = 0;
  const f = fixture({ user: null, loginControl: { click() { clicked++; } } });
  const response = await f.request("reply", { topic: topic(), post: floor() });
  assert.equal(response.result.login, true);
  assert.equal(response.result.opened, false);
  assert.equal(clicked, 1);
  assert.equal(f.opened.length, 0);
  assert.equal(f.draftGets.length, 0);
  const missing = fixture({ user: null });
  assert.equal((await missing.request("reply", { topic: topic() })).error.code, "LOGIN_REQUIRED");
});

test("permissions fail closed, while server-authorized replies to closed or archived topics remain allowed", async () => {
  for (const extra of [{ closed: true }, { archived: true }, {}]) {
    const f = fixture();
    const response = await f.request("reply", { topic: topic({ ...extra, details: {} }), post: floor() });
    assert.equal(response.error.code, "REPLY_FORBIDDEN");
    assert.equal(f.opened.length, 0);
    assert.equal(f.draftGets.length, 0);
  }
  const authorized = fixture();
  assert.equal((await authorized.request("reply", { topic: topic({ closed: true, archived: true }), post: floor() })).result.opened, true);
  const readOnly = fixture({ siteArchived: true });
  assert.equal((await readOnly.request("reply", { topic: topic() })).error.code, "SITE_ARCHIVED");
});

test("invalid topic, floor, draft identity and hidden or deleted posts cannot open composer", async () => {
  for (const payload of [
    { topic: topic({ id: -1 }) }, { topic: topic({ draft_key: "" }) }, { topic: topic({ draft_sequence: null }) },
    { topic: topic(), post: floor({ topic_id: 124 }) }, { topic: topic(), post: floor({ post_number: -1 }) },
    { topic: topic(), post: floor({ deleted_at: "2026-11-01" }) }, { topic: topic(), post: floor({ hidden: true }) }
  ]) {
    const f = fixture();
    assert.equal((await f.request("reply", payload)).ok, false);
    assert.equal(f.opened.length, 0);
    assert.equal(f.draftGets.length, 0);
  }
});

test("persisted native reply drafts are restored privately and the native service owns dirty-draft confirmation", async () => {
  const f = fixture({ draftResponse: async () => ({ draft: JSON.stringify({ action: "reply", reply: "private original draft", whisper: true }), draft_sequence: 8 }) });
  const response = await f.request("reply", { topic: topic(), post: floor() });
  assert.equal(response.result.opened, true);
  assert.equal(f.opened[0].reply, "private original draft");
  assert.equal(f.opened[0].draftSequence, 8);
  assert.equal(f.opened[0].whisper, true);
  assert.doesNotMatch(JSON.stringify(response), /private original draft/);
  const old = new Record({ topic: new Record({ id: 124 }), action: "reply", reply: "unsaved original", anyDirty: true, composeState: "open" });
  const canceled = fixture({ model: old, cancelOpen: true });
  const kept = await canceled.request("reply", { topic: topic(), post: floor() });
  assert.equal(kept.result.opened, false);
  assert.equal(canceled.composer.model, old);
  assert.equal(old.reply, "unsaved original");
});

test("an already-open reply changes only the native floor target and retains the unsaved body", async () => {
  const original = new Record({ topic: new Record(topic()), action: "reply", draftKey: "topic_123", reply: "keep my body", composeState: "draft" });
  const f = fixture({ model: original });
  const response = await f.request("reply", { topic: topic(), post: floor() });
  assert.equal(response.result.opened, true);
  assert.equal(f.composer.model, original);
  assert.equal(original.reply, "keep my body");
  assert.equal(original.post.post_number, 2);
  assert.equal(f.composer.skipJumpOnSave, true);
  assert.equal(f.opened.length, 0);
  assert.equal(f.draftGets.length, 0);
});

test("malformed drafts and missing draft API never delete, overwrite or save native drafts", async () => {
  for (const options of [{ noDraft: true }, { draftResponse: async () => ({ draft: "not JSON" }) }, { draftResponse: async () => ({ draft: JSON.stringify({ action: "other", reply: "keep" }) }) }]) {
    const f = fixture(options);
    assert.equal((await f.request("reply", { topic: topic(), post: floor() })).ok, false);
    assert.equal(f.opened.length, 0);
  }
});

test("429 during explicit native draft load stops immediately without any retry", async () => {
  const f = fixture({ draftResponse: async () => { throw { status: 429, responseText: "private response" }; } });
  const response = await f.request("reply", { topic: topic(), post: floor() });
  await settle();
  assert.equal(response.error.status, 429);
  assert.equal(response.error.requestSource, "draft");
  assert.equal(f.draftGets.length, 1);
  assert.equal(f.opened.length, 0);
  assert.doesNotMatch(JSON.stringify(response), /private response/);
});

test("native editor errors are classified as editor work rather than mislabeled draft reads", async () => {
  const f = fixture();
  f.composer.open = async () => { throw { status: 429, responseText: "private editor response" }; };
  const response = await f.request("reply", { topic: topic(), post: floor() });
  assert.equal(response.error.status, 429);
  assert.equal(response.error.requestSource, "composer");
  assert.equal(f.draftGets.length, 1);
  assert.equal(f.opened.length, 0);
  assert.doesNotMatch(JSON.stringify(response), /private editor response/);
});

test("leaving home while loading a draft cancels opening, and concurrent clicks cannot open two composers", async () => {
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const f = fixture({ draftResponse: async () => { await blocked; return { draft: null, draft_sequence: 5 }; } });
  const first = f.request("reply", { topic: topic(), post: floor() });
  await settle();
  const second = await f.request("reply", { topic: topic(), post: floor({ id: 13, post_number: 3 }) });
  assert.equal(second.error.code, "COMPOSER_BUSY");
  f.window.location.pathname = "/topic/123";
  f.router.trigger("routeDidChange");
  release();
  assert.equal((await first).error.code, "LEFT_HOMEPAGE");
  assert.equal(f.draftGets.length, 1);
  assert.equal(f.opened.length, 0);
});

test("owned save guard retains native checks and force while preserving jump:false across save(true) recursion", async () => {
  const calls = [], result = {};
  const f = fixture({ nativeSave(force, opts, tail) {
    calls.push({ self: this, force, opts, tail });
    if (this.permissionDenied) return "permission denied";
    if (this.slowModeBlocked) return "slow mode";
    if (!force) return this.save(true); // Official homepage recursion drops opts.
    return result;
  } });
  const original = f.composer.save;
  await f.request("reply", { topic: topic(), post: floor() });
  assert.equal(calls.length, 0, "opening never submits anything");
  assert.notEqual(f.composer.save, original);
  const opts = { jump: true, keep: {} }, tail = {};
  assert.equal(f.composer.save(false, opts, tail), result);
  assert.deepEqual(calls.map(call => call.force), [false, true]);
  assert.ok(calls.every(call => call.self === f.composer && call.opts.jump === false));
  assert.equal(calls[0].opts.keep, opts.keep);
  assert.equal(calls[0].tail, tail);
  assert.equal(opts.jump, true, "do not mutate the caller's options");
  f.composer.permissionDenied = true;
  assert.equal(f.composer.save(false, opts), "permission denied");
  assert.equal(calls.at(-1).force, false, "never force past native permission checks");
  f.composer.permissionDenied = false;
  f.composer.slowModeBlocked = true;
  assert.equal(f.composer.save(false, opts), "slow mode");
  assert.equal(calls.at(-1).force, false);
});

test("save guard passes other contexts, models and paths the original argument identities", async () => {
  const calls = [], sentinel = {};
  const f = fixture({ nativeSave(...args) { calls.push({ self: this, args }); return sentinel; } });
  await f.request("reply", { topic: topic(), post: floor() });
  const guard = f.composer.save, ownedModel = f.composer.model, opts = { jump: true }, tail = {};
  const otherContext = { model: ownedModel };
  assert.equal(guard.call(otherContext, false, opts, tail), sentinel);
  assert.equal(calls.at(-1).self, otherContext);
  assert.equal(calls.at(-1).args[1], opts);
  f.composer.model = new Record({ topic: new Record({ id: 124 }) });
  guard.call(f.composer, false, opts, tail);
  assert.equal(calls.at(-1).args[1], opts);
  f.composer.model = ownedModel;
  f.window.location.pathname = "/topic/123"; // Even before route cleanup fires.
  guard.call(f.composer, false, opts, tail);
  assert.equal(calls.at(-1).args[1], opts);
  assert.equal(calls.at(-1).args[2], tail);
});

test("save guard is restored by every owned cleanup without closing or clearing native drafts", async () => {
  for (const mode of ["cancel-reply", "dispose", "will-open", "pagehide", "route"]) {
    const f = fixture();
    const descriptor = Object.getOwnPropertyDescriptor(f.composer, "save");
    await f.request("reply", { topic: topic(), post: floor() });
    const model = f.composer.model;
    model.reply = "private unsaved draft";
    if (mode === "cancel-reply") await f.request("cancel-reply", { topicId: 123 });
    if (mode === "dispose") await f.request("dispose", {});
    if (mode === "will-open") { f.composer.model = new Record({ topic: new Record({ id: 124 }) }); f.appEvents.trigger("composer:will-open"); }
    if (mode === "pagehide") await f.dispatch("pagehide", {});
    if (mode === "route") { f.window.location.pathname = "/t/123"; f.router.trigger("routeDidChange"); }
    assert.deepEqual(Object.getOwnPropertyDescriptor(f.composer, "save"), descriptor, mode);
    if (mode !== "will-open") assert.equal(f.composer.model, model, mode);
    assert.equal(model.reply, "private unsaved draft", mode);
  }
});

test("existing plugin save behavior stays in the chain and a later wrapper is never overwritten", async () => {
  const calls = [];
  const f = fixture({ nativeSave(force, opts) { calls.push({ force, opts }); return opts; } });
  const native = f.composer.save;
  let pluginCalls = 0;
  const plugin = function (...args) { pluginCalls++; return Reflect.apply(native, this, args); };
  f.composer.save = plugin;
  await f.request("reply", { topic: topic(), post: floor() });
  const owned = f.composer.save;
  assert.equal(owned.call(f.composer, true, { jump: true }).jump, false);
  assert.equal(pluginCalls, 1);
  const later = function (...args) { return Reflect.apply(owned, this, args); };
  Object.defineProperty(f.composer, "save", { value: later, configurable: false, writable: false });
  await f.request("dispose", {});
  assert.equal(f.composer.save, later);
  const opts = { jump: true };
  assert.equal(f.composer.save(false, opts), opts, "delegated inactive guard is transparent");
  assert.equal(calls.at(-1).opts, opts);
  assert.equal(pluginCalls, 2);
});

test("dispose is fire-and-forget/off-home and scoped to one client's owned composer", async () => {
  const f = fixture();
  const original = f.composer.save;
  await f.request("reply", { topic: topic(), post: floor() }, { clientId: "a" });
  const guarded = f.composer.save, model = f.composer.model;
  await f.request("dispose", {}, { clientId: "b" });
  assert.equal(f.composer.save, guarded);
  f.window.location.pathname = "/t/123";
  assert.equal(await f.request("dispose", {}, { clientId: "a", fireAndForget: true }), undefined);
  assert.equal(f.composer.save, original);
  assert.equal(f.composer.model, model);
});

test("disposing on the homepage cancels a late Draft.get", async () => {
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const f = fixture({ draftResponse: async () => { await blocked; return { draft: null, draft_sequence: 5 }; } });
  const response = f.request("reply", { topic: topic(), post: floor() });
  await settle();
  await f.request("dispose", {}, { fireAndForget: true });
  release();
  assert.equal((await response).error.code, "REPLY_CANCELLED");
  assert.equal(f.window.location.pathname, "/");
  assert.equal(f.opened.length, 0);
  assert.equal(f.draftGets.length, 1);
});

test("cancel-reply only cancels that client's pending reply to the same topic", async () => {
  for (const matching of [true, false]) {
    let release;
    const blocked = new Promise(resolve => { release = resolve; });
    const f = fixture({ draftResponse: async () => { await blocked; return { draft: null, draft_sequence: 5 }; } });
    const reply = f.request("reply", { topic: topic(), post: floor() });
    await settle();
    await f.request("dispose", {}, { clientId: "other-client" });
    await f.request("cancel-reply", { topicId: matching ? 123 : 124 });
    release();
    const response = await reply;
    assert.equal(response.ok, !matching);
    if (matching) assert.equal(response.error.code, "REPLY_CANCELLED");
    assert.equal(f.opened.length, matching ? 0 : 1);
  }
});

test("a disposed old reply cannot clear a newer client's in-flight operation or open later", async () => {
  let releaseOld;
  const oldDraft = new Promise(resolve => { releaseOld = resolve; });
  const f = fixture({ draftResponse: async key => key === "topic_123" ? await oldDraft : { draft: null, draft_sequence: 5 } });
  const oldReply = f.request("reply", { topic: topic(), post: floor() }, { clientId: "old" });
  await settle();
  await f.request("dispose", {}, { clientId: "old" });
  const fresh = await f.request("reply", { topic: topic({ id: 124, draft_key: "topic_124" }), post: floor({ topic_id: 124 }) }, { clientId: "fresh" });
  assert.equal(fresh.result.opened, true);
  releaseOld({ draft: null, draft_sequence: 5 });
  assert.equal((await oldReply).error.code, "REPLY_CANCELLED");
  assert.equal(f.opened.length, 1);
  assert.equal(f.composer.model.topic.id, 124);
  const guard = f.composer.save;
  await f.request("dispose", {}, { clientId: "old" });
  assert.equal(f.composer.save, guard);
});

test("cancellation is checked after native composer.open without deleting its native model", async () => {
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const f = fixture(), originalOpen = f.composer.open, originalSave = f.composer.save;
  f.composer.open = async function (opts) { await blocked; return Reflect.apply(originalOpen, this, [opts]); };
  const reply = f.request("reply", { topic: topic(), post: floor() });
  await settle();
  await f.request("dispose", {});
  release();
  assert.equal((await reply).error.code, "REPLY_CANCELLED");
  assert.equal(f.composer.save, originalSave);
  assert.ok(f.composer.model, "do not close or clear a native editor that has already opened");
});

test("genuine native jqXHR server-wait headers report cooldown milliseconds without retry or private response data", async () => {
  const serverDate = new Date("2026-11-18T12:00:00Z");
  for (const status of [429, 502, 503, 504]) for (const headers of [
    { "Retry-After": "1.5", Date: serverDate.toUTCString(), expected: 1500 },
    { "Retry-After": new Date(serverDate.getTime() + 25000).toUTCString(), Date: serverDate.toUTCString(), expected: 25000 }
  ]) {
    const f = fixture({ draftResponse: async () => { throw { jqXHR: { status, responseText: "private", getResponseHeader: key => headers[key] } }; } });
    const now = Date.now();
    const response = await f.request("reply", { topic: topic(), post: floor() });
    assert.equal(response.error.status, status);
    assert.equal(response.error.retryAfter, headers.expected);
    assert.ok(response.error.retryAt >= now + headers.expected);
    assert.ok(response.error.retryAt <= Date.now() + headers.expected);
    assert.doesNotMatch(JSON.stringify(response), /private|responseText/);
    assert.equal(f.draftGets.length, 1);
    assert.equal(f.opened.length, 0);
  }
});

test("control characters cannot create ambiguous client keys", async () => {
  const f = fixture();
  assert.equal(await f.request("context", {}, { clientId: "a\u0000b" }), undefined);
  assert.equal(f.outputs.length, 0);
});

test("a protected native save method fails before draft loading or opening", async () => {
  const f = fixture();
  Object.defineProperty(f.composer, "save", { value: f.composer.save, configurable: false, writable: false });
  assert.equal((await f.request("reply", { topic: topic(), post: floor() })).ok, false);
  assert.equal(f.draftGets.length, 0);
  assert.equal(f.opened.length, 0);
});

test("an already saving native composer is never hydrated, retargeted or reopened", async () => {
  const model = new Record({ topic: new Record(topic()), action: "reply", draftKey: "topic_123", post: new Record(floor()), reply: "native submission", isSaving: true });
  const f = fixture({ model });
  const originalPost = model.post;
  const response = await f.request("reply", { topic: topic(), post: floor({ id: 15, post_number: 3 }) });
  assert.equal(response.error.code, "COMPOSER_BUSY");
  assert.equal(f.composer.model, model);
  assert.equal(model.post, originalPost);
  assert.equal(model.reply, "native submission");
  assert.equal(f.records.length, 0);
  assert.equal(f.draftGets.length, 0);
  assert.equal(f.opened.length, 0);
});

test("a late owned will-open hook does not remove jump protection, while another model releases it", async () => {
  const f = fixture({ nativeSave(force, opts) { return opts; } });
  await f.request("reply", { topic: topic(), post: floor() });
  const guarded = f.composer.save;
  f.appEvents.trigger("composer:will-open");
  assert.equal(f.composer.save, guarded);
  assert.equal(f.composer.save(true, { jump: true }).jump, false);
  f.composer.model = new Record({ topic: new Record({ id: 124 }), post: new Record({ id: 99 }) });
  const options = { jump: true };
  assert.equal(f.composer.save(false, options), options);
  assert.notEqual(f.composer.save, guarded);
});

test("explicit topic cleanup cancels a late Draft without touching another client or topic", async () => {
  for (const [clientId, topicId, cancelled] of [["reader-client", 123, true], ["other-client", 123, false], ["reader-client", 124, false], ["reader-client", undefined, false]]) {
    let release;
    const blocked = new Promise(resolve => { release = resolve; });
    const f = fixture({ draftResponse: async () => { await blocked; return { draft: null, draft_sequence: 5 }; } });
    const opening = f.request("reply", { topic: topic(), post: floor() });
    await settle();
    await f.request("cancel-reply", { topicId }, { clientId, fireAndForget: true });
    release();
    const response = await opening;
    assert.equal(response.ok, !cancelled);
    if (cancelled) assert.equal(response.error.code, "REPLY_CANCELLED");
    assert.equal(f.opened.length, cancelled ? 0 : 1);
    assert.equal(f.window.location.pathname, "/");
  }
});

test("a new client reusing the same native reply model acquires its own guard that old disposal cannot remove", async () => {
  const f = fixture({ nativeSave(_force, options) { return options; } });
  const original = f.composer.save;
  await f.request("reply", { topic: topic(), post: floor() }, { clientId: "old" });
  const oldGuard = f.composer.save, model = f.composer.model;
  model.reply = "keep this native draft";
  await f.request("reply", { topic: topic(), post: floor({ id: 13, post_number: 3 }) }, { clientId: "fresh" });
  const freshGuard = f.composer.save;
  assert.notEqual(freshGuard, oldGuard);
  assert.equal(f.composer.model, model);
  assert.equal(model.reply, "keep this native draft");
  await f.request("dispose", {}, { clientId: "old" });
  assert.equal(f.composer.save, freshGuard);
  assert.equal(f.composer.save(true, { jump: true }).jump, false);
  await f.request("dispose", {}, { clientId: "fresh" });
  assert.equal(f.composer.save, original);
});

test("native Draft CF challenge returns CF_CHALLENGE without cooldown or leaking responseText", async () => {
  const cases = [
    { status: 429, headers: { "cf-mitigated": "challenge", "content-type": "text/html" }, responseText: "<html>PRIVATE_SECRET_HTML</html>" },
    { status: 403, headers: { "content-type": "text/html" }, responseText: "<html><script>window._cf_chl_opt={};</script>PRIVATE_SECRET_HTML</html>" }
  ];
  for (const item of cases) {
    const f = fixture({
      draftResponse: async () => {
        throw {
          jqXHR: {
            status: item.status,
            responseText: item.responseText,
            getResponseHeader: key => item.headers[key] ?? item.headers[key.toLowerCase()] ?? null
          }
        };
      }
    });
    const response = await f.request("reply", { topic: topic(), post: floor() });
    assert.equal(response.ok, false);
    assert.equal(response.error.code, "CF_CHALLENGE");
    assert.equal(response.error.challenge, true);
    assert.equal(response.error.status, item.status);
    assert.equal(response.error.retryAfter, undefined);
    assert.equal(response.error.retryAt, undefined);
    assert.match(response.error.message, /Cloudflare 人机验证/);
    assert.doesNotMatch(JSON.stringify(response), /PRIVATE_SECRET_HTML|responseText/);
    assert.equal(f.opened.length, 0);
  }
});

test("quoting OP uses opts.quote and keeps topic-level reply without post record", async () => {
  const nativeCalls = [];
  const f = fixture({
    quoteModule: {
      buildQuote(target, contents, opts) {
        nativeCalls.push({ target: plain(target), contents, opts: plain(opts) });
        return `[quote="${target.username}, post:${target.post_number}, topic:${target.topic_id}, full:true"]\n${contents}\n[/quote]\n\n`;
      }
    }
  });
  const op = floor({ id: 10, post_number: 1, username: "op_author", name: "OP Name" });
  const response = await f.request("reply", { topic: topic(), post: op, quote: { text: "first post text", full: true } });
  assert.equal(response.ok, true);
  assert.equal(response.result.opened, true);
  assert.equal(nativeCalls.length, 1);
  assert.equal(nativeCalls[0].target.username, "op_author");
  assert.equal(nativeCalls[0].opts.full, true);
  assert.equal(f.opened[0].post, undefined);
  assert.equal(f.records.filter(record => record.type === "post").length, 0);
  assert.equal(f.opened[0].quote, '[quote="op_author, post:1, topic:123, full:true"]\nfirst post text\n[/quote]\n\n');
  assert.doesNotMatch(JSON.stringify(response), /first post text/);
});

test("quoting a reply floor falls back to canonical BBCode and honors nested quote overrides", async () => {
  const f = fixture();
  const response = await f.request("reply", {
    topic: topic(),
    post: floor({ id: 12, post_number: 2, username: "author" }),
    quote: { text: "nested line", username: "inner_user", post: 9, topic: 456 }
  });
  assert.equal(response.ok, true);
  assert.equal(f.opened[0].post.post_number, 2);
  assert.equal(f.opened[0].quote, '[quote="inner_user, post:9, topic:456"]\nnested line\n[/quote]\n\n');
});

test("quoting with existing server reply draft appends quote and preserves draft fields, while edit draft conflicts", async () => {
  const replyDraft = {
    action: "reply", reply: "existing draft line", whisper: true, typingTime: 19,
    reply_to_post_number: 4, pluginField: { keep: true }
  };
  const f = fixture({ draftResponse: async () => ({ draft: JSON.stringify(replyDraft), draft_sequence: 12 }) });
  const response = await f.request("reply", {
    topic: topic(),
    post: floor(),
    quote: { text: "appended quote" }
  });
  assert.equal(response.ok, true);
  assert.equal(f.opened[0].quote, undefined);
  assert.match(f.opened[0].reply, /^existing draft line\n\n\[quote="author, post:2, topic:123"\]\nappended quote\n\[\/quote\]\n\n$/);
  assert.equal(f.opened[0].draft.reply, f.opened[0].reply);
  assert.equal(f.opened[0].draft.whisper, true);
  assert.equal(f.opened[0].draft.typingTime, 19);
  assert.deepEqual(plain(f.opened[0].draft.pluginField), { keep: true });
  assert.doesNotMatch(JSON.stringify(response), /existing draft line|appended quote/);

  const editConflict = fixture({ draftResponse: async () => ({ draft: JSON.stringify({ action: "edit", reply: "editing old post" }), draft_sequence: 3 }) });
  const conflictRes = await editConflict.request("reply", { topic: topic(), post: floor(), quote: { text: "quote" } });
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.error.code, "DRAFT_CONFLICT");
  assert.equal(editConflict.opened.length, 0);
});

test("quoting into an already open or collapsed same-topic composer inserts quote without retargeting reply", async () => {
  const inserted = [];
  const f = fixture();
  f.appEvents.on("composer:insert-block", text => inserted.push(text));
  await f.request("reply", { topic: topic(), post: floor({ id: 12, post_number: 2 }) });
  const model = f.composer.model;
  model.setProperties({ reply: "unsaved work" });

  // Open state: triggers composer:insert-block and keeps reply_to_post_number at 2.
  const openRes = await f.request("reply", {
    topic: topic(),
    post: floor({ id: 15, post_number: 5, username: "other" }),
    quote: { text: "selected from #5" }
  });
  assert.equal(openRes.ok, true);
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0], '[quote="other, post:5, topic:123"]\nselected from #5\n[/quote]\n\n');
  assert.equal(model.post.post_number, 2);
  assert.equal(model.reply_to_post_number, 2);
  assert.equal(f.opened.length, 1);

  // Collapsed draft state: appends to model.reply, calls openIfDraft, keeps reply target 2.
  model.setProperties({ composeState: "draft", composerHeight: "360px" });
  f.document.documentElement.style.setProperty("--composer-height", "40px");
  const draftRes = await f.request("reply", {
    topic: topic(),
    post: floor({ id: 16, post_number: 6, username: "sixth" }),
    quote: { text: "selected from #6" }
  });
  assert.equal(draftRes.ok, true);
  assert.equal(model.composeState, "open");
  assert.equal(f.document.documentElement.style.getPropertyValue("--composer-height"), "360px");
  assert.match(model.reply, /^unsaved work\n\n\[quote="sixth, post:6, topic:123"\]\nselected from #6\n\[\/quote\]\n\n$/);
  assert.equal(model.post.post_number, 2);
  assert.equal(model.reply_to_post_number, 2);
  assert.equal(f.opened.length, 1);
});

test("invalid quote payloads fail before draft load or composer open", async () => {
  for (const payload of [
    { topic: topic(), post: null, quote: { text: "hello" } },
    { topic: topic(), post: floor(), quote: { text: "   \n  " } },
    { topic: topic(), post: floor(), quote: { text: "a".repeat(16001) } },
    { topic: topic(), post: floor(), quote: { text: "ok", username: "bad user" } },
    { topic: topic(), post: floor(), quote: { text: "ok", post: -1 } },
    { topic: topic(), post: floor(), quote: { text: "ok", topic: 0 } },
    { topic: topic(), post: floor({ deleted_at: "2026-11-01" }), quote: { text: "ok" } },
    { topic: topic(), post: floor({ hidden: true }), quote: { text: "ok" } }
  ]) {
    const f = fixture();
    const res = await f.request("reply", payload);
    assert.equal(res.ok, false);
    assert.equal(f.draftGets.length, 0);
    assert.equal(f.opened.length, 0);
  }
});

test("context exposes allowlisted emoji settings and custom emojis from preload or pretty-text/emoji", async () => {
  // Preload customEmoji keeps only allowlisted fields and drops creator/internal metadata.
  const preloadedCtx = fixture({
    siteSettings: {
      emoji_set: "twemoji",
      enable_emoji: true,
      discourse_reactions_reaction_for_like: "heart",
      discourse_reactions_enabled_reactions: "heart|tieba_087|bili_057",
      discourse_reactions_allow_any_emoji: false,
      secret_setting: "do-not-leak"
    },
    preloadValues: {
      customEmoji: [
        { name: "tieba_087", url: "https://cdn3.ldstatic.com/tieba.png", group: "贴吧", created_by: "not-public" },
        { name: "TIEBA_087", url: "https://cdn3.ldstatic.com/dup.png", group: "dup" },
        { name: "bili_057", url: "https://cdn3.ldstatic.com/bili.png", group: "b站" }
      ]
    }
  });
  const preRes = await preloadedCtx.request("context");
  assert.equal(preRes.ok, true);
  assert.deepEqual(preRes.result.siteSettings, {
    emoji_set: "twemoji",
    enable_emoji: true,
    discourse_reactions_reaction_for_like: "heart",
    discourse_reactions_enabled_reactions: "heart|tieba_087|bili_057",
    discourse_reactions_allow_any_emoji: false
  });
  assert.deepEqual(preRes.result.customEmoji, [
    { name: "tieba_087", url: "https://cdn3.ldstatic.com/tieba.png", group: "贴吧" },
    { name: "bili_057", url: "https://cdn3.ldstatic.com/bili.png", group: "b站" }
  ]);
  assert.doesNotMatch(JSON.stringify(preRes), /do-not-leak|not-public|created_by|secret_setting/);

  // Missing #data-preloaded and PreloadStore.customEmoji falls back to pretty-text/emoji without network calls.
  const builtOpts = [];
  const urls = new Map([
    ["tieba_087", "https://cdn3.ldstatic.com/original/tieba_087.png?v=16"],
    ["bili_057", "https://cdn3.ldstatic.com/original/bili_057.png?v=16"]
  ]);
  const runtimeCtx = fixture({
    siteSettings: {
      emoji_set: "twemoji",
      enable_emoji: true,
      discourse_reactions_reaction_for_like: "heart",
      discourse_reactions_enabled_reactions: "heart|+1|tieba_087|bili_057"
    },
    emojiModule: {
      emojiSearch: () => ["heart", "+1", "tieba_087"],
      isCustomEmoji: name => urls.has(name),
      buildEmojiUrl: (name, opts) => { builtOpts.push({ name, opts }); return urls.get(name) || null; }
    },
    getUrlModule: { getURLWithCDN: value => value }
  });
  const rtRes = await runtimeCtx.request("context");
  assert.equal(rtRes.ok, true);
  assert.deepEqual(rtRes.result.customEmoji, [
    { name: "tieba_087", url: "https://cdn3.ldstatic.com/original/tieba_087.png?v=16", group: "自定义" },
    { name: "bili_057", url: "https://cdn3.ldstatic.com/original/bili_057.png?v=16", group: "自定义" }
  ]);
  assert.equal(builtOpts[0].opts.emojiSet, "twemoji");
  assert.equal(runtimeCtx.draftGets.length, 0);
});
