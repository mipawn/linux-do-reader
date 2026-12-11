import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const source = name => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
const plain = value => JSON.parse(JSON.stringify(value));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const dataKey = value => value.replace(/-([a-z])/g, (_, char) => char.toUpperCase());

// Independent DOM fixture: exercises the actual reader, without a browser or
// network. No live forum request can escape the recording change/request stubs.
class Node {
  constructor(tag = "div", className = "") {
    this.tagName = tag.toUpperCase(); this.className = className; this.children = []; this.parentNode = null;
    this.attributes = new Map(); this.listeners = new Map(); this._text = ""; this.hidden = false;
    this.scrollTop = 0; this.clientHeight = 600; this.scrollHeight = 1800; this.clientTop = 0;
    this.dataset = new Proxy({}, { set(target, name, value) { target[name] = String(value); return true; } });
    this.style = { setProperty() {}, removeProperty() {}, getPropertyValue: () => "" };
    this.classList = {
      contains: name => this.className.split(/\s+/).includes(name),
      add: (...names) => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...names])].join(" "); },
      remove: (...names) => { this.className = this.className.split(/\s+/).filter(name => !names.includes(name)).join(" "); },
      toggle: (name, force) => { const add = force ?? !this.classList.contains(name); this.classList[add ? "add" : "remove"](name); return add; }
    };
  }
  get textContent() { return this._text + this.children.map(child => child instanceof Node ? child.textContent : String(child)).join(""); }
  set textContent(value) { this.replaceChildren(String(value)); }
  get childNodes() { return this.children; }
  get parentElement() { return this.parentNode; }
  get isConnected() { return !!this._connected || !!this.parentNode?.isConnected; }
  get firstElementChild() { return this.children.find(child => child instanceof Node) || null; }
  append(...children) { for (const child of children) { if (child instanceof Node) { child.remove(); child.parentNode = this; } this.children.push(child); } }
  prepend(...children) { for (const child of children) if (child instanceof Node) { child.remove(); child.parentNode = this; } this.children.unshift(...children); }
  replaceChildren(...children) { for (const child of this.children) if (child instanceof Node) child.parentNode = null; this.children = []; this._text = ""; this.append(...children); }
  replaceWith(node) { const parent = this.parentNode; if (!parent) return; const index = parent.children.indexOf(this); this.remove(); node.remove(); parent.children.splice(index, 0, node); node.parentNode = parent; }
  remove() { if (this.parentNode) { const index = this.parentNode.children.indexOf(this); if (index >= 0) this.parentNode.children.splice(index, 1); } this.parentNode = null; }
  contains(node) { return this === node || this.children.some(child => child instanceof Node && child.contains(node)); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); if (name === "id") this.id = String(value); if (name === "class") this.className = String(value); if (name.startsWith("data-")) this.dataset[dataKey(name.slice(5))] = value; }
  getAttribute(name) { if (name === "id") return this.id ?? null; if (name === "class") return this.className; if (name.startsWith("data-")) return this.dataset[dataKey(name.slice(5))] ?? null; return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); }
  addEventListener(type, listener) { this.listeners.set(type, [...(this.listeners.get(type) || []), listener]); }
  dispatchEvent(event) { for (const listener of this.listeners.get(event.type) || []) listener(event); return true; }
  focus() { if (this.disabled) return; let root = this; while (root.parentNode) root = root.parentNode; root.activeElement = this; }
  scrollIntoView() {}
  getBoundingClientRect() { return { top: 0, left: 0, bottom: 40, right: 600, width: 600, height: 40 }; }
  matches(selector) {
    const name = selector.match(/^([a-z]+)/i)?.[1]; if (name && this.tagName !== name.toUpperCase()) return false;
    const id = selector.match(/#([\w-]+)/)?.[1]; if (id && this.id !== id) return false;
    for (const [, name] of selector.matchAll(/\.([\w-]+)/g)) if (!this.classList.contains(name)) return false;
    for (const [, name, value] of selector.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)) {
      const actual = this.getAttribute(name); if (actual === null || value !== undefined && actual !== value) return false;
    }
    return true;
  }
  closest(selector) { for (let node = this; node; node = node.parentNode) if (selector.split(",").some(part => node.matches(part.trim()))) return node; return null; }
  querySelectorAll(selector) {
    const alternatives = selector.split(",").map(part => part.trim().split(/\s+/));
    const matches = [], stack = [...this.children].reverse();
    while (stack.length) {
      const node = stack.pop(); if (!(node instanceof Node)) continue; stack.push(...[...node.children].reverse());
      if (alternatives.some(parts => {
        if (!node.matches(parts.at(-1))) return false;
        let ancestor = node.parentNode, index = parts.length - 2;
        while (index >= 0 && ancestor) { if (ancestor.matches(parts[index])) index--; ancestor = ancestor.parentNode; }
        return index < 0;
      })) matches.push(node);
    }
    return matches;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

const post = (floor, extra = {}) => ({ id: 100 + floor, topic_id: 123, post_number: floor, username: `user${floor}`,
  user_id: 10 + floor, cooked: `<p>body${floor}</p>`, created_at: "2026-11-18T01:00:00Z", ...extra });
const boost = (id, userId = 9, extra = {}) => ({ id, cooked: "<p>前排</p>", user: { id: userId, username: `u${userId}` }, ...extra });
const enabled = "heart|+1|laughing|open_mouth|clap|confetti_ball|hugs|distorted_face|tieba_087|bili_057";
function fixture({ posts = [post(1), post(2)], user = { id: 7 }, settings = {}, data = {}, request, change, cooked, confirm = true, savedSort, storage = new Map(), storageWriteError } = {}) {
  const root = new Node("root"); root._connected = true;
  const shell = new Node("div", "shell"), toolbar = new Node(), actions = new Node(), reading = new Node(), scroll = new Node();
  actions.id = "reading-actions"; reading.id = "reading"; scroll.id = "read-scroll";
  toolbar.append(actions); scroll.append(reading); shell.append(toolbar, scroll); root.append(shell);
  const menu = new Node(); menu.id = "menu"; menu.hidden = true; root.append(menu);
  const topic = { id: 123, title: "Title", slug: "topic", posts_count: posts.length, chunk_size: 20,
    tags: [], details: { can_create_post: true, notification_level: 1 }, ...data };
  const detail = { data: topic, posts: new Map(posts.map(value => [value.id, value])), stream: posts.map(value => value.id),
    attempted: new Set(posts.map(value => value.id)), collapsed: new Set(), sort: "oldest", controller: new AbortController(), retryAt: 0 };
  const calls = { changes: [], requests: [], notifications: [], confirms: [] };
  const forum = {
    safeURL(value) { return typeof value === "string" && value ? new URL(value, "https://linux.do") : null; },
    dateLabel: value => value || "", topicPath: (topic, floor) => `/t/topic/${topic.id}${floor ? `/${floor}` : ""}`,
    tagInfo: tag => typeof tag === "string" ? { name: tag, slug: tag } : tag,
    cooked(value) { if (cooked) return cooked(value); const node = new Node("div", "cooked"); node.textContent = value; return node; },
    async request(path, options) { calls.requests.push([path, options]); return request ? request(path, options) : {}; },
    async change(path, method, body) { calls.changes.push({ path, method, body: body === undefined ? null : plain(body) }); return change ? change(path, method, body) : {}; },
    requestQueue: { cooldown: () => 0, busyError: () => new Error("原站限流") }
  };
  const preloaded = new Node("script"); preloaded.textContent = JSON.stringify({
    siteSettings: JSON.stringify({ emoji_set: "twemoji", enable_emoji: true, discourse_reactions_reaction_for_like: "heart",
      discourse_reactions_enabled_reactions: enabled, discourse_reactions_allow_any_emoji: false, ...settings }),
    customEmoji: JSON.stringify([{ name: "bili_057", group: "b站", url: "https://cdn3.ldstatic.com/b.png" }])
  });
  const location = new URL("https://linux.do/");
  const document = { readyState: "loading", hidden: false, createElement: tag => new Node(tag), addEventListener() {},
    getElementById: id => id === "data-preloaded" ? preloaded : null };
  const window = { location, addEventListener() {}, removeEventListener() {}, confirm(message) { calls.confirms.push(message); return confirm; } };
  const localStorage = {
    getItem: key => key === "ldr-native-tree:sort" ? savedSort ?? null : (storage.get(key) ?? null),
    setItem: (key, value) => {
      if (storageWriteError) throw storageWriteError;
      storage.set(key, String(value));
    }
  };
  const context = vm.createContext({ URL, URLSearchParams, Intl, AbortController, DOMException, setTimeout, clearTimeout, Event, Node, Element: Node,
    document, window, location, localStorage,
    innerWidth: 1440, innerHeight: 900, performance: { now: () => 0 }, LDForum: forum,
    __root: root, __detail: detail, __user: user, __calls: calls });
  for (const name of ["navigation.js", "discussions.js", "scrolling.js", "polls.js"]) vm.runInContext(source(name), context);
  const script = source("reader.js").replace("  const requestedAtStart = requestedURL();", `
    root = __root; host = __root; topicRequest = __detail.controller;
    state.onScreen = true; state.selected = __detail.data; state.detail = __detail; state.user = __user;
    state.rows = [__detail.data];
    updateSteps = renderList = renderFilters = closeSidebar = sizeReader = resetReplyPager = scheduleRecovery = () => {};
    notify = message => __calls.notifications.push(message);
    globalThis.readerTest = { state, renderReading, clicked, keydown, openMenu, closeMenu, populateMenu, canBoost,
      reactionAllowed, toggleReaction, submitBoost, deleteBoost, boostRaw, boostStats, insertBoostEmoji,
      updateBoostComposer, interactionPointer, clearInteractionTimers, initialReplySort, changeReplySort,
      getSavedTopicSort, saveTopicSort, topicSortStorageKey, topicReplyCount, topicRow, openUserCard, userCardCache };
    const requestedAtStart = false;
  `);
  vm.runInContext(script, context);
  const api = context.readerTest;
  return { api, calls, detail, root, menu, storage, render: () => api.renderReading(),
    card: floor => root.querySelector(`[data-post-number="${floor}"]`),
    click: target => api.clicked({ target, preventDefault() {} }),
    key: (target, key, extra = {}) => {
      const event = { target, key, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; }, ...extra };
      api.keydown(event); return event;
    },
    pointer: (type, target, extra = {}) => api.interactionPointer({ type, target, pointerType: "mouse", relatedTarget: null, ...extra }) };
}

// Rule evidence: actual Linux.do require() classes, provided by lead, show an
// empty-post boost-action-button and a boosts-list tail button using can_boost.
// They do NOT impose a whole-post one-boost restriction. The 50-per-post setting
// remains server-owned; a serialized false must never be overridden by counts.
test("topic and reply entries remain available alongside other people's boosts", () => {
  const f = fixture({ posts: [post(1, { can_boost: true, boosts: [boost(1), boost(2)] }),
    post(2, { can_boost: true, boosts: [boost(3)] }), post(3, { can_boost: true, boosts: [] })] }); f.render();
  for (const floor of [1, 2, 3]) assert.equal(f.card(floor).querySelectorAll('[data-action="boost-compose"]').length, 1);
  assert.ok(f.card(1).querySelector('.post-boosts .boost-add [data-action="boost-compose"]'));
  assert.ok(f.card(2).querySelector('.post-boosts .boost-add [data-action="boost-compose"]'));
  assert.ok(f.card(3).querySelector('.post-boost-actions [data-action="boost-compose"]'));
  assert.equal(f.calls.changes.length, 0); assert.equal(f.calls.requests.length, 0);
});

test("authoritative false, missing permission and unavailable floors never gain a boost entry", async () => {
  const f = fixture({ posts: [post(1, { can_boost: false, boosts: Array.from({ length: 50 }, (_, i) => boost(i)) }),
    post(2, { boosts: [] }), post(3, { can_boost: true, deleted: true }), post(4, { can_boost: true, hidden: true })] }); f.render();
  assert.equal(f.root.querySelectorAll('[data-action="boost-compose"]').length, 0);
  for (const floor of [1, 2, 3, 4]) await f.api.submitBoost(floor);
  assert.equal(f.calls.changes.length, 0);
});

test("submit appends my boost without replacing others, and only explicit submit writes", async () => {
  const f = fixture({ posts: [post(1, { can_boost: true, boosts: [boost(1)] })], change: () => boost(77, 7, { can_delete: true }) }); f.render();
  f.click(f.card(1).querySelector('[data-action="boost-compose"]'));
  assert.ok(f.menu.querySelector("#boost-editor")); assert.equal(f.calls.changes.length, 0);
  f.menu.querySelector("#boost-editor").append("沙发"); await f.api.submitBoost(1);
  assert.deepEqual(f.calls.changes, [{ path: "/discourse-boosts/posts/101/boosts.json", method: "POST", body: { raw: "沙发" } }]);
  assert.deepEqual(plain(f.detail.posts.get(101).boosts.map(item => item.id)), [1, 77]);
  assert.equal(f.detail.posts.get(101).can_boost, false);
  assert.equal(f.card(1).querySelector('[data-action="boost-compose"]'), null);
});

test("deleting my boost restores my entry even when other people's boosts remain", async () => {
  const f = fixture({ posts: [post(1, { can_boost: false, boosts: [boost(1), boost(2, 7, { can_delete: true })] })] }); f.render();
  await f.api.deleteBoost(2);
  assert.equal(f.detail.posts.get(101).can_boost, true);
  assert.deepEqual(f.detail.posts.get(101).boosts.map(item => item.id), [1]);
  assert.ok(f.card(1).querySelector('.post-boosts [data-action="boost-compose"]'));
  assert.equal(f.calls.confirms.length, 0);
  assert.deepEqual(f.calls.changes, [{ path: "/discourse-boosts/boosts/2.json", method: "DELETE", body: null }]);
});

test("deleting someone else's boost requires explicit permission and confirmation and does not grant can_boost", async () => {
  for (const [permission, confirm] of [[false, true], [true, false], [true, true]]) {
    const f = fixture({ posts: [post(1, { can_boost: false, boosts: [boost(1, 9, { can_delete: permission })] })], confirm }); f.render();
    await f.api.deleteBoost(1);
    assert.equal(f.calls.changes.length, permission && confirm ? 1 : 0);
    assert.equal(f.detail.posts.get(101).can_boost, false);
    assert.equal(f.card(1).querySelector('[data-action="boost-compose"]'), null);
  }
});

test("reaction picker uses the native configured ten reactions, not arbitrary reactions used by others", () => {
  const f = fixture({ posts: [post(1, { reactions: [{ id: "alien", count: 2 }], current_user_reaction: { id: "+1", can_undo: true } })],
    data: { valid_reactions: ["alien"] } }); f.render();
  f.key(f.card(1).querySelector('.reaction-action[data-action="react"]'), "ArrowDown");
  assert.deepEqual(f.menu.querySelectorAll(".reaction-choice").map(choice => choice.dataset.value), enabled.split("|"));
  assert.equal(f.menu.querySelector(".reaction-choice.checked").dataset.value, "+1");
  assert.equal(f.menu.querySelector('[data-value="bili_057"] img').src, "https://cdn3.ldstatic.com/b.png");
  assert.equal(f.calls.changes.length, 0);
});

test("author identity, archived topic and authoritative like/undo permissions gate both UI and writes", async () => {
  const own = fixture({ posts: [post(1, { user_id: 7 })] }); own.render();
  assert.equal(own.root.querySelector('[data-action="react"]'), null); await own.api.toggleReaction(1, "heart"); assert.equal(own.calls.changes.length, 0);
  for (const options of [{ data: { archived: true } }, { posts: [post(1, { actions_summary: [{ id: 2, can_act: false, can_undo: false }] })] },
    { posts: [post(1, { current_user_reaction: { id: "+1", can_undo: false } })] }]) {
    const f = fixture(options); f.render();
    assert.ok(f.card(1).querySelector('[data-action="react"]').disabled);
    assert.equal(f.card(1).querySelector('[data-action="react-picker"]'), null);
    assert.equal(f.key(f.card(1).querySelector('.reaction-action[data-action="react"]'), "ArrowDown").defaultPrevented, undefined);
    assert.equal(f.api.state.openMenu, null);
    f.api.openMenu("reactions", f.card(1).querySelector('[data-action="react"]'), { post: f.detail.posts.get(101) });
    assert.ok(f.menu.querySelectorAll(".reaction-choice").every(choice => choice.disabled));
    await f.api.toggleReaction(1, "heart"); assert.equal(f.calls.changes.length, 0);
  }
});

test("current custom reaction is cancelled by the main button, and switching preserves one user total", async () => {
  const f = fixture({ posts: [post(1, { reactions: [{ id: "+1", count: 2 }, { id: "heart", count: 3 }], reaction_users_count: 5,
    current_user_reaction: { id: "+1", can_undo: true } })] }); f.render();
  f.click(f.card(1).querySelector('.post-actions [data-action="react"]')); await delay(0);
  assert.equal(f.calls.changes[0].path, "/discourse-reactions/posts/101/custom-reactions/%2B1/toggle.json");
  assert.equal(f.detail.posts.get(101).current_user_reaction, null); assert.equal(f.detail.posts.get(101).reaction_users_count, 4);
  await f.api.toggleReaction(1, "heart"); await f.api.toggleReaction(1, "clap");
  assert.equal(f.detail.posts.get(101).reaction_users_count, 5);
  assert.equal(f.detail.posts.get(101).current_user_reaction.id, "clap");
});

test("hover opens a picker without stealing focus or writing, and timers cannot outlive detail", async t => {
  const f = fixture(); f.render(); t.after(() => f.api.clearInteractionTimers());
  const main = f.card(1).querySelector('.post-actions [data-action="react"]');
  const other = f.card(2).querySelector('.post-actions [data-action="react"]'); other.focus();
  f.pointer("pointerover", main); await delay(130);
  assert.equal(f.api.state.openMenu.name, "reactions"); assert.equal(f.root.activeElement, other); assert.equal(f.calls.changes.length, 0);
  f.api.closeMenu(); f.pointer("pointerover", main); f.api.clearInteractionTimers(); await delay(130);
  assert.equal(f.api.state.openMenu, null);
  f.pointer("pointerover", main); f.api.state.detail = null; await delay(130);
  assert.equal(f.api.state.openMenu, null);
});

test("hover leaving for ordinary body closes after delay, while entering the popup keeps it open", async t => {
  const f = fixture(); f.render(); t.after(() => f.api.clearInteractionTimers());
  const main = f.card(1).querySelector('.post-actions [data-action="react"]');
  const body = f.card(1).querySelector(".cooked");
  f.pointer("pointerover", main); await delay(130);
  f.pointer("pointerout", main, { relatedTarget: body });
  f.pointer("pointerover", body, { relatedTarget: main }); await delay(530);
  assert.equal(f.api.state.openMenu, null);
  f.pointer("pointerover", main); await delay(130);
  f.pointer("pointerout", main, { relatedTarget: f.menu });
  f.pointer("pointerover", f.menu, { relatedTarget: main }); await delay(530);
  assert.equal(f.api.state.openMenu.name, "reactions"); assert.equal(f.calls.changes.length, 0);
});

test("both empty-post and existing-boost buttons support desktop delayed hover without writing", async t => {
  const f = fixture({ posts: [post(1, { can_boost: true, boosts: [] }), post(2, { can_boost: true, boosts: [boost(1)] })] }); f.render();
  t.after(() => f.api.clearInteractionTimers());
  for (const floor of [1, 2]) {
    const trigger = f.card(floor).querySelector('[data-action="boost-compose"]');
    f.pointer("pointerover", trigger); await delay(230);
    assert.equal(f.api.state.openMenu.name, "boost"); assert.ok(f.menu.querySelector("#boost-editor"));
    assert.equal(f.calls.changes.length, 0); f.api.closeMenu();
  }
});

test("touch short tap reacts; long press opens the picker and suppresses only its trailing click", async t => {
  const f = fixture(); f.render(); t.after(() => f.api.clearInteractionTimers());
  let main = f.card(1).querySelector('.post-actions [data-action="react"]');
  f.pointer("pointerdown", main, { pointerType: "touch", clientX: 10, clientY: 10 });
  f.pointer("pointerup", main, { pointerType: "touch" }); f.click(main); await delay(0);
  assert.equal(f.calls.changes.length, 1);
  main = f.card(1).querySelector('.post-actions [data-action="react"]');
  f.pointer("pointerdown", main, { pointerType: "touch", clientX: 10, clientY: 10 }); await delay(430);
  f.pointer("pointerup", main, { pointerType: "touch" }); f.click(main);
  assert.equal(f.api.state.openMenu.name, "reactions"); assert.equal(f.calls.changes.length, 1);
  f.click(f.menu.querySelector('[data-value="clap"]')); await delay(0);
  assert.equal(f.calls.changes.length, 2);
});

test("moving or cancelling a touch prevents a scroll gesture from opening the picker", async t => {
  const f = fixture(); f.render(); t.after(() => f.api.clearInteractionTimers());
  const main = f.card(1).querySelector('.post-actions [data-action="react"]');
  for (const type of ["pointermove", "pointercancel"]) {
    f.pointer("pointerdown", main, { pointerType: "touch", clientX: 10, clientY: 10 });
    f.pointer(type, main, { pointerType: "touch", clientX: 50, clientY: 50 }); await delay(430);
    assert.equal(f.api.state.openMenu, null); assert.equal(f.calls.changes.length, 0);
  }
});

test("emoji insertion matches native spacing and 16-visible/5-emoji caps; IME Enter never publishes", () => {
  const f = fixture({ posts: [post(1, { can_boost: true })] }); f.render();
  f.click(f.card(1).querySelector('[data-action="boost-compose"]')); const editor = f.menu.querySelector("#boost-editor");
  editor.append("前排"); f.api.insertBoostEmoji(editor, "bili_057");
  assert.equal(f.api.boostRaw(editor), "前排 :bili_057:");
  assert.deepEqual(plain(f.api.boostStats(f.api.boostRaw(editor))), { visible: 4, emoji: 1 });
  editor.textContent = "一".repeat(15); f.api.insertBoostEmoji(editor, "bili_057"); assert.equal(f.api.boostRaw(editor), "一".repeat(15));
  editor.textContent = ":bili_057:".repeat(5); f.api.insertBoostEmoji(editor, "bili_057"); assert.equal(editor.querySelectorAll("img").length, 0);
  editor.dispatchEvent({ type: "keydown", key: "Enter", isComposing: true, preventDefault() { throw new Error("must not intercept IME confirmation"); } });
  assert.equal(f.calls.changes.length, 0);
});

test("failed boost preserves others and can_boost, pauses once, and revalidates the draft instead of enabling every button", async () => {
  const f = fixture({ posts: [post(1, { can_boost: true, boosts: [boost(1)] })],
    change: () => { throw Object.assign(new Error("原站限流"), { status: 429 }); } }); f.render();
  f.click(f.card(1).querySelector('[data-action="boost-compose"]')); const editor = f.menu.querySelector("#boost-editor");
  editor.append("一".repeat(17)); await f.api.submitBoost(1); assert.equal(f.calls.changes.length, 0);
  editor.textContent = ":bili_057:".repeat(5); await f.api.submitBoost(1);
  assert.equal(f.calls.changes.length, 1); assert.match(f.calls.notifications.at(-1), /限流/);
  assert.deepEqual(f.detail.posts.get(101).boosts.map(item => item.id), [1]); assert.equal(f.detail.posts.get(101).can_boost, true);
  assert.equal(f.menu.querySelector('[data-action="boost-submit"]').disabled, false);
  assert.equal(f.menu.querySelector('[data-action="boost-emoji"]').disabled, true);
});

test("clicking before a scheduled hover opens does not close or resurrect its menu later", async t => {
  const f = fixture({ posts: [post(1, { can_boost: true })] }); f.render(); t.after(() => f.api.clearInteractionTimers());
  const trigger = f.card(1).querySelector('[data-action="boost-compose"]');
  f.pointer("pointerover", trigger); f.click(trigger); await delay(230);
  assert.equal(f.api.state.openMenu.name, "boost");
  f.pointer("pointerover", trigger); f.click(trigger); await delay(230);
  assert.equal(f.api.state.openMenu, null); assert.equal(f.calls.changes.length, 0);
});

test("boost composer clicks toggle its menu without writes", () => {
  const f = fixture({ posts: [post(1, { can_boost: true })] }); f.render();
  const trigger = f.card(1).querySelector('[data-action="boost-compose"]');
  f.click(trigger); assert.equal(f.api.state.openMenu.name, "boost");
  f.click(trigger); assert.equal(f.api.state.openMenu, null);
  assert.equal(f.calls.changes.length, 0);
});

test("only the main reaction button remains, with an accessible keyboard picker", () => {
  const f = fixture(); f.render();
  const toggle = f.card(1).querySelector('.reaction-action[data-action="react"]');
  assert.equal(f.root.querySelector('[data-action="react-picker"]'), null);
  assert.equal(f.card(1).querySelectorAll(".reaction-action").length, 1);
  assert.equal(toggle.getAttribute("aria-keyshortcuts"), "ArrowDown");
  toggle.focus();
  const event = f.key(toggle.firstElementChild, "ArrowDown");
  assert.equal(event.defaultPrevented, true); assert.equal(event.stopped, true);
  assert.equal(f.api.state.openMenu.name, "reactions");
  assert.equal(f.api.state.openMenu.trigger, toggle);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.ok(f.menu.contains(f.root.activeElement));
  f.key(toggle, "ArrowDown");
  assert.equal(f.api.state.openMenu.name, "reactions", "holding down never toggles the menu closed");
  f.key(f.root.activeElement, "Escape");
  assert.equal(f.api.state.openMenu, null);
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(f.root.activeElement, toggle);
  assert.equal(f.calls.changes.length, 0); assert.equal(f.calls.requests.length, 0);
});

test("keyboard picker ignores modifiers, IME, unrelated targets and closed or busy readers", () => {
  const f = fixture(); f.render();
  const toggle = f.card(1).querySelector('.reaction-action[data-action="react"]');
  for (const extra of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }, { isComposing: true }]) {
    assert.equal(f.key(toggle, "ArrowDown", extra).defaultPrevented, undefined);
    assert.equal(f.api.state.openMenu, null);
  }
  assert.equal(f.key(f.card(1), "ArrowDown").defaultPrevented, undefined);
  f.detail.reactionBusyFloors = new Set([1]);
  assert.equal(f.key(toggle, "ArrowDown").defaultPrevented, undefined);
  f.detail.reactionBusyFloors.clear(); f.api.state.onScreen = false;
  assert.equal(f.key(toggle, "ArrowDown").defaultPrevented, undefined);
  assert.equal(f.api.state.openMenu, null); assert.equal(f.calls.changes.length, 0);
});

test("disabled emoji selection does not advertise or open a keyboard picker", () => {
  const f = fixture({ settings: { enable_emoji: false } }); f.render();
  const toggle = f.card(1).querySelector('.reaction-action[data-action="react"]');
  assert.equal(toggle.getAttribute("aria-haspopup"), null);
  assert.equal(toggle.getAttribute("aria-keyshortcuts"), null);
  assert.equal(f.key(toggle, "ArrowDown").defaultPrevented, undefined);
  assert.equal(f.api.state.openMenu, null); assert.equal(f.calls.changes.length, 0);
});


test("initial reply order defaults to oldest regardless of native or site preference while honoring explicit sort", () => {
  const native = fixture({ savedSort: "new", settings: { nested_replies_default_sort: "top" } });
  assert.equal(native.api.initialReplySort(), "oldest");
  assert.equal(native.api.initialReplySort("/t/topic/123?sort=old"), "oldest");
  assert.equal(native.api.initialReplySort("/t/topic/123?sort=new"), "newest");
  assert.equal(native.api.initialReplySort("/t/topic/123?sort=top"), "top");
  assert.equal(native.api.initialReplySort("/t/topic/123?sort=__proto__"), "oldest");
  assert.equal(fixture({ settings: { nested_replies_default_sort: "top" } }).api.initialReplySort(), "oldest");
  assert.equal(fixture({ savedSort: "constructor" }).api.initialReplySort(), "oldest");
  assert.equal(native.calls.requests.length, 0); assert.equal(native.calls.changes.length, 0);
});

test("explicit reader order persists per topic without affecting other topics or native preference", () => {
  const f = fixture({ savedSort: "new", settings: { nested_replies_default_sort: "newest" } }); f.render();
  f.api.changeReplySort("top");
  assert.equal(f.detail.sort, "top");
  assert.equal(f.api.initialReplySort(null, 123), "top");
  assert.equal(f.api.initialReplySort(null, 456), "oldest");
  assert.equal(f.api.initialReplySort(), "oldest");
  f.api.changeReplySort("newest");
  assert.equal(f.detail.sort, "newest");
  assert.equal(f.api.initialReplySort(null, 123), "newest");
  assert.equal(f.api.initialReplySort(null, 456), "oldest");
  assert.equal(f.api.initialReplySort("/t/topic/123?sort=top", 123), "top");
  assert.equal(f.storage.has("ldr-native-tree:sort"), false);
});

test("topic sort LRU cache persists across reloads, promotes on read, evicts oldest, and handles storage failures", () => {
  const storage = new Map();
  const first = fixture({ storage });
  first.render();
  first.api.changeReplySort("newest");
  assert.equal(first.storage.get(first.api.topicSortStorageKey), JSON.stringify([[123, "newest"]]));

  // Reloading in a fresh reader instance restores topic 123's saved sort while leaving others at oldest.
  const reloaded = fixture({ storage });
  assert.equal(reloaded.api.initialReplySort(null, 123), "newest");
  assert.equal(reloaded.api.initialReplySort(null, 999), "oldest");

  // Eviction and touch-on-read preserve insertion/access order even with non-ascending integer topic IDs.
  const lruStorage = new Map();
  const lru = fixture({ storage: lruStorage });
  lru.api.saveTopicSort(500, "top", 3);
  lru.api.saveTopicSort(10, "newest", 3);
  lru.api.saveTopicSort(300, "top", 3);
  assert.equal(lru.api.getSavedTopicSort(500, 3), "top");
  lru.api.saveTopicSort(10, "oldest", 3);
  lru.api.saveTopicSort(42, "newest", 3);
  assert.deepEqual(JSON.parse(lruStorage.get(lru.api.topicSortStorageKey)), [[500, "top"], [10, "oldest"], [42, "newest"]]);
  assert.equal(lru.api.getSavedTopicSort(300, 3), null);

  // Corrupted storage entries are ignored safely.
  const corrupted = fixture({ storage: new Map([[first.api.topicSortStorageKey, "{broken"]]) });
  assert.equal(corrupted.api.initialReplySort(null, 123), "oldest");
  const dirty = fixture({ storage: new Map([[first.api.topicSortStorageKey, JSON.stringify([["__proto__", "top"], [-5, "top"], [8, "bad"], [9, "top"], [9, "newest"]])]]) });
  assert.equal(dirty.api.initialReplySort(null, 9), "newest");
  assert.equal(dirty.api.initialReplySort(null, 8), "oldest");

  // Storage quota/write errors fall back cleanly to in-memory LRU without throwing.
  const memoryOnly = fixture({ storageWriteError: new Error("QuotaExceededError") });
  memoryOnly.api.saveTopicSort(77, "top");
  assert.equal(memoryOnly.api.initialReplySort(null, 77), "top");
});

test("topic counts remain visible with labels, zero views and a missing original post", () => {
  const f = fixture({ posts: [post(2)], data: { posts_count: 3, reply_count: 0, views: 0 } }); f.render();
  assert.equal(f.root.querySelector("#topic-view-count").textContent, "0浏览量");
  assert.equal(f.root.querySelector("#topic-reply-count").textContent, "2回复");
  assert.equal(f.root.querySelectorAll("#topic-metrics").length, 1);
  assert.equal(f.api.topicReplyCount({ posts_count: undefined, reply_count: 7 }), 7);
  assert.equal(f.api.topicReplyCount({ posts_count: NaN }, { posts_count: 5 }), 4);
  assert.equal(f.api.topicReplyCount({}), null);
  const unknown = fixture({ data: { posts_count: undefined, reply_count: undefined } }); unknown.render();
  assert.equal(unknown.root.querySelector("#topic-reply-count"), null);
  assert.equal(unknown.root.querySelector(".reply-count").textContent, "—");
  assert.match(unknown.root.querySelector(".reply-footer").textContent, /总数暂不可用/);
});

const samplePoll = (name = "poll1", extra = {}) => ({ name, title: "统计", type: "regular", status: "open", results: "always", voters: 65,
  options: [{ id: "a", html: "已掉", votes: 10 }, { id: "b", html: "未掉", votes: 55 }], ...extra });

test("actual reader renders polls on available first and reply floors and routes explicit vote clicks", async () => {
  const f = fixture({ posts: [post(1, { polls: [samplePoll()] }), post(2, { polls: [samplePoll("reply")] }),
    post(3, { hidden: true, polls: [samplePoll("hidden")] }), post(4, { user_deleted: true, polls: [samplePoll("deleted")] })],
    change: (path, method, body) => ({ poll: samplePoll(body.poll_name, { voters: 66 }) }) }); f.render();
  assert.equal(f.root.querySelectorAll(".ld-poll").length, 2);
  const widget = f.card(1).querySelector(".ld-poll");
  assert.equal(widget.querySelector(".poll-voters").textContent, "65 人参与");
  f.click(widget.querySelector('[data-action="poll-option"]')); await delay(0);
  assert.deepEqual(f.calls.changes, [{ path: "/polls/vote", method: "PUT", body: { post_id: 101, poll_name: "poll1", options: ["a"] } }]);
  assert.equal(f.detail.posts.get(101).polls[0].voters, 66);
  assert.equal(f.root.querySelectorAll(".ld-poll").length, 2);
});

test("reader results toggles are read-only and hidden polls cannot leak result rows", () => {
  const f = fixture({ posts: [post(1, { polls: [samplePoll()] }), post(2, { polls: [samplePoll("hidden-results", { results: "staff_only" })] })] }); f.render();
  f.click(f.card(1).querySelector('[data-action="poll-results"]'));
  assert.equal(f.card(1).querySelectorAll(".poll-result").length, 2);
  assert.equal(f.card(2).querySelectorAll(".poll-result").length, 0);
  assert.equal(f.calls.changes.length, 0); assert.equal(f.calls.requests.length, 0);
});

const sampleCardPayload = (username = "neo", extra = {}) => ({
  badges: [
    { id: 10, name: "常驻居民", description: "连续访问", badge_type_id: 2, image_url: "https://linux.do/badges/10.png" },
    { id: 11, name: "热心助人", description: "获得多次点赞", badge_type_id: 1 }
  ],
  user_badges: [
    { id: 101, badge_id: 10 },
    { id: 102, badge_id: 11 }
  ],
  user: {
    id: 42,
    username,
    name: "Neo",
    avatar_template: "/u/{size}.png",
    title: "开源爱好者",
    trust_level: 3,
    bio_excerpt: "<p>Hello Linux.do</p>",
    location: "Shanghai",
    website: "https://example.com",
    website_name: "example.com",
    featured_topic: { id: 88, title: "置顶主题", slug: "pinned" },
    status: { emoji: "rocket", description: "写代码中" },
    created_at: "2024-01-01T00:00:00Z",
    last_posted_at: "2026-11-18T00:00:00Z",
    last_seen_at: "2026-11-19T00:00:00Z",
    time_read: 7200,
    badge_count: 5,
    gamification_score: 1200,
    featured_user_badge_ids: [101, 102],
    ...extra
  }
});

test("clicking OP, reply, and boost avatars opens the user card, caches results, and toggles closed", async () => {
  const f = fixture({
    posts: [
      post(1, { username: "opuser", name: "OP User", trust_level: 2, boosts: [boost(1, 9, { user: { id: 9, username: "neo", name: "Neo", trust_level: 3, avatar_template: "/u/{size}.png" } })] }),
      post(2, { username: "replyuser", name: "Reply User", trust_level: 1 })
    ],
    request: async path => {
      if (path === "/u/opuser/card.json?include_post_count_for=123") return sampleCardPayload("opuser", { name: "OP User" });
      if (path === "/u/replyuser/card.json?include_post_count_for=123") return sampleCardPayload("replyuser", { name: "Reply User" });
      if (path === "/u/neo/card.json?include_post_count_for=123") return sampleCardPayload("neo");
      return {};
    }
  });
  f.render();

  const opAvatar = f.root.querySelector('.article-header .post-author [data-action="user-card"]');
  assert.ok(opAvatar);
  f.click(opAvatar);
  assert.equal(f.api.state.openMenu.name, "user-card");
  assert.equal(f.menu.hidden, false);
  await delay(0);
  const opRequests = f.calls.requests.filter(([p]) => p === "/u/opuser/card.json?include_post_count_for=123");
  assert.equal(opRequests.length, 1);
  assert.equal(opRequests[0][1].referrer, "/t/topic/123");
  assert.match(f.menu.textContent, /OP User/);
  assert.match(f.menu.textContent, /@opuser/);
  assert.match(f.menu.textContent, /常驻居民/);
  assert.match(f.menu.textContent, /写代码中/);
  assert.equal(f.menu.querySelector(".user-card-footer a")?.href, "https://linux.do/u/opuser");

  // Re-clicking the same avatar toggles closed; re-opening uses the cache without another request.
  f.click(opAvatar);
  assert.equal(f.api.state.openMenu, null);
  assert.equal(f.menu.hidden, true);
  f.click(opAvatar);
  assert.equal(f.api.state.openMenu.name, "user-card");
  assert.equal(f.calls.requests.filter(([p]) => p === "/u/opuser/card.json?include_post_count_for=123").length, 1);

  // Reply avatar opens reply user's card.
  const replyAvatar = f.card(2).querySelector('.post-author [data-action="user-card"]');
  f.click(replyAvatar);
  await delay(0);
  assert.equal(f.calls.requests.filter(([p]) => p === "/u/replyuser/card.json?include_post_count_for=123").length, 1);
  assert.match(f.menu.textContent, /@replyuser/);

  // Clicking the boost bubble (text or avatar) opens the boost user's card.
  const boostChip = f.card(1).querySelector('.boost[data-action="user-card"]');
  assert.ok(boostChip);
  f.click(boostChip.querySelector(".boost-text"));
  await delay(0);
  assert.equal(f.calls.requests.filter(([p]) => p === "/u/neo/card.json?include_post_count_for=123").length, 1);
  assert.match(f.menu.textContent, /@neo/);
});

test("inline boost links and delete buttons do not open the user card", async () => {
  const f = fixture({
    posts: [post(1, { boosts: [boost(1, 7, { can_delete: true })] })]
  });
  f.render();
  const boostChip = f.card(1).querySelector(".boost");
  const a = new boostChip.constructor("a", "");
  a.href = "https://linux.do/t/topic/1";
  a.textContent = "链接";
  boostChip.querySelector(".boost-text").append(a);

  f.click(a);
  assert.equal(f.api.state.openMenu, null);
  assert.equal(f.calls.requests.length, 0);

  f.click(boostChip.querySelector('[data-action="delete-boost"]'));
  await delay(0);
  assert.equal(f.api.state.openMenu, null);
  assert.equal(f.calls.requests.length, 0);
  assert.equal(f.calls.changes.length, 1);
  assert.equal(f.calls.changes[0].method, "DELETE");
});

test("switching or closing aborts stale user card requests and ignores late responses", async () => {
  let resolveFirst, signalFirst;
  const f = fixture({
    posts: [
      post(1, { username: "slowuser" }),
      post(2, { username: "fastuser" })
    ],
    request: async (path, options) => {
      if (path === "/u/slowuser/card.json?include_post_count_for=123") {
        signalFirst = options.signal;
        return new Promise(resolve => { resolveFirst = resolve; });
      }
      return sampleCardPayload("fastuser", { name: "Fast User" });
    }
  });
  f.render();

  f.click(f.root.querySelector('.article-header .post-author [data-action="user-card"]'));
  assert.equal(signalFirst.aborted, false);
  f.click(f.card(2).querySelector('.post-author [data-action="user-card"]'));
  assert.equal(signalFirst.aborted, true);
  await delay(0);
  assert.match(f.menu.textContent, /Fast User/);

  resolveFirst(sampleCardPayload("slowuser", { name: "Slow User" }));
  await delay(0);
  assert.match(f.menu.textContent, /Fast User/);
  assert.doesNotMatch(f.menu.textContent, /Slow User/);
  assert.equal(f.api.userCardCache.has("slowuser"), false);
});

test("user card error and Cloudflare challenge states render retry and verify actions", async () => {
  let failMode = "challenge";
  const f = fixture({
    posts: [post(1, { username: "erruser" })],
    request: async () => {
      if (failMode === "challenge") throw Object.assign(new Error("需要 Cloudflare 验证"), { status: 403, challenge: true });
      if (failMode === "network") throw new Error("原站暂时不可用");
      return sampleCardPayload("erruser", { name: "Recovered User" });
    }
  });
  f.render();

  f.click(f.root.querySelector('.article-header .post-author [data-action="user-card"]'));
  await delay(0);
  assert.match(f.menu.textContent, /需要 Cloudflare 验证/);
  assert.equal(f.menu.querySelector(".user-card-actions a")?.href, "https://linux.do/u/erruser");
  assert.ok(f.menu.querySelector('[data-action="user-card-retry"]'));

  failMode = "ok";
  f.click(f.menu.querySelector('[data-action="user-card-retry"]'));
  await delay(0);
  assert.match(f.menu.textContent, /Recovered User/);
});

test("deleted, unavailable, and invalid-username authors never render interactive avatar triggers", () => {
  const f = fixture({
    posts: [
      post(1, { user_deleted: true, username: "gone" }),
      post(2, { hidden: true, username: "hidden" }),
      post(3, { username: "bad name" })
    ]
  });
  f.render();
  assert.equal(f.root.querySelectorAll('[data-action="user-card"]').length, 0);
});

test("topic list avatar opens user card without opening topic, while modifier clicks remain native", async () => {
  const f = fixture({
    request: async () => sampleCardPayload("listauthor", { name: "List Author" })
  });
  const row = f.api.topicRow({
    id: 999,
    title: "Topic Title",
    slug: "topic-title",
    posts_count: 2,
    views: 10,
    tags: [],
    author: { username: "listauthor", trust_level: 2, avatar_template: "/u/{size}.png" }
  });
  f.root.append(row);

  const trigger = row.querySelector('[data-action="user-card"]');
  assert.ok(trigger);
  assert.equal(trigger.getAttribute("role"), "button");

  const normalEvent = { target: trigger, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  f.api.clicked(normalEvent);
  assert.equal(normalEvent.defaultPrevented, true);
  assert.equal(f.api.state.openMenu.name, "user-card");
  await delay(0);
  assert.equal(f.calls.requests[0][0], "/u/listauthor/card.json");
  assert.equal(f.calls.requests[0][1].referrer, undefined);
  assert.match(f.menu.textContent, /List Author/);

  // Modifier click does not open the user card or prevent native link navigation.
  f.api.closeMenu();
  const modEvent = { target: trigger, ctrlKey: true, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  f.api.clicked(modEvent);
  assert.equal(modEvent.defaultPrevented, false);
  assert.equal(f.api.state.openMenu, null);
});

test("topic list chips display topic access level after category and before tags without duplication", () => {
  const f = fixture();
  const categories = [
    { id: 4, name: "开发调优", slug: "develop", color: "33FFFF", read_restricted: false },
    { id: 40, name: "开发调优", slug: "develop-lv2", color: "33FFFF", parent_category_id: 4, read_restricted: true },
    { id: 36, name: "福利羊毛", slug: "welfare", color: "E45735", read_restricted: false },
    { id: 360, name: "福利羊毛, Lv3", slug: "welfare-lv3", color: "E45735", parent_category_id: 36, read_restricted: true },
    { id: 11, name: "搞七捻三", slug: "gossip", color: "3AB54A", read_restricted: false },
    { id: 110, name: "Lv1", slug: "lv1", color: "3AB54A", parent_category_id: 11, read_restricted: true },
    { id: 45, name: "深海幽域", slug: "deep-sea", color: "45B7D1", read_restricted: true },
    { id: 99, name: "silver2", slug: "solve1", color: "808281", read_restricted: false }
  ];
  for (const cat of categories) f.api.state.categories.set(cat.id, cat);

  const renderRow = (id, category_id, extra = {}) => f.api.topicRow({
    id,
    title: `Topic ${id}`,
    slug: `topic-${id}`,
    category_id,
    posts_count: 2,
    views: 10,
    tags: ["ai"],
    author: { username: "author", avatar_template: "/u/{size}.png" },
    ...extra
  });

  // 1. Public category renders no level badge.
  const publicRow = renderRow(1, 4);
  assert.equal(publicRow.querySelector(".topic-level"), null);

  // 2. Slug-encoded subcategory renders category -> Lv2 badge -> tag.
  const lv2Row = renderRow(2, 40);
  const lv2Chips = lv2Row.querySelector(".chips");
  assert.equal(lv2Chips.children.length, 3);
  assert.equal(lv2Chips.children[0].className, "category");
  assert.equal(lv2Chips.children[0].textContent, "开发调优");
  assert.equal(lv2Chips.children[1].className, "topic-level topic-level-2");
  assert.equal(lv2Chips.children[1].textContent, "Lv2");
  assert.equal(lv2Chips.children[2].className, "tag");

  // 3. Name-suffixed subcategory deduplicates category label and renders Lv3 badge.
  const lv3Row = renderRow(3, 360);
  assert.equal(lv3Row.querySelector(".category").textContent, "福利羊毛");
  assert.equal(lv3Row.querySelector(".topic-level.topic-level-3").textContent, "Lv3");

  // 4. Pure-level subcategory falls back to parent category name + Lv1 badge.
  const lv1Row = renderRow(4, 110);
  assert.equal(lv1Row.querySelector(".category").textContent, "搞七捻三");
  assert.equal(lv1Row.querySelector(".topic-level.topic-level-1").textContent, "Lv1");

  // 5. Restricted category without lv token renders generic restricted badge.
  const restrictedRow = renderRow(5, 45);
  assert.equal(restrictedRow.querySelector(".category").textContent, "深海幽域");
  assert.equal(restrictedRow.querySelector(".topic-level.topic-level-restricted").textContent, "受限");

  // 6. Direct topic.required_trust_level renders matching level badge even on public category.
  const directRow = renderRow(6, 4, { required_trust_level: 3 });
  assert.equal(directRow.querySelector(".topic-level.topic-level-3").textContent, "Lv3");

  // 7. Word-boundary guard prevents false positives on solve1 / silver2.
  const guardRow = renderRow(7, 99);
  assert.equal(guardRow.querySelector(".topic-level"), null);
});
