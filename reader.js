(() => {
  if (globalThis.LDReaderReady) return;
  globalThis.LDReaderReady = true;
  const forum = globalThis.LDForum;
  const navigation = globalThis.LDNavigation;
  const extension = globalThis.chrome?.runtime;
  const asset = (name) => extension?.getURL ? extension.getURL(name) : name;

  const modes = new Map([
    ["latest", "最新"], ["new", "新话题"], ["unseen", "未读"], ["hot", "热门"],
    ["top", "排行榜"], ["posted", "我参与的"], ["read", "已读"]
  ]);
  const privateModes = new Set(["new", "unseen", "posted", "read", "bookmarks", "following"]);
  const levels = new Map([[3, "关注"], [2, "跟踪"], [1, "常规"], [0, "静音"]]);
  const themes = new Map([["site", "跟随 Linux.do"], ["light", "浅色"], ["dark", "深色"]]);
  const number = new Intl.NumberFormat("zh-CN", { notation: "compact" });
  const state = {
    view: "latest", category: null, tag: null, query: "", initialFeedPath: null, next: null, listGeneration: 0, rows: [], categories: new Map(), tags: new Map(),
    user: undefined, selected: null, topicBusy: false, detail: null, openMenu: null, sidebarMenu: null, onScreen: false,
    challengeCleared: false, listChallenge: false, topicChallenge: false
  };
  const outletClass = "ld-reader-active";
  let host, root, listRequest, topicRequest, userCardRequest, outlet, modeSwitch, nativeHeader, headerObserver, listPager, replyPager;
  let pendingOpen = false, readerMode = true, originalLocation, originalPosition, contextLoaded = false;
  let nativeClient, contextRequest, imagePreview, polls;
  let recoveryTimer;
  let headerLogo;
  let activeQuote = null, selectingText = false, quoteUpdateTimer = null;
  const pageLoadedAt = Date.now();
  let pageClearedChallenge = false;
  function normalizedSearch(search) {
    const params = new URLSearchParams(search || "");
    params.delete("ld-reader");
    return params.toString();
  }
  const initialDocumentPath = location.pathname;
  const initialDocumentSearch = normalizedSearch(location.search);
  let preloadedFeedConsumed = false;
  const $ = (selector) => root.querySelector(selector);

  function element(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content != null) node.append(content);
    return node;
  }

  function icon(name) {
    const node = element("i", `ic ic-${name}`);
    node.setAttribute("aria-hidden", "true");
    return node;
  }

  function button(label, action, { symbol, className = "", iconOnly = false, value } = {}) {
    const node = element("button", className);
    node.type = "button";
    node.dataset.action = action;
    if (value !== undefined) node.dataset.value = value;
    if (symbol) node.append(icon(symbol));
    if (iconOnly) {
      node.setAttribute("aria-label", label);
      node.title = label;
    } else node.append(label);
    return node;
  }

  function anchor(label, path, className = "", symbol) {
    const node = element("a", className);
    const url = forum.safeURL(path);
    if (url) node.href = url.href;
    node.target = "_blank";
    node.rel = "noopener noreferrer";
    if (symbol) node.append(icon(symbol));
    node.append(label);
    return node;
  }

  function add(parent, ...children) {
    parent.append(...children.filter(child => child != null));
    return parent;
  }

  function date(value, compact = false) {
    const node = element("time", "", forum.dateLabel(value, compact));
    if (value && Number.isFinite(new Date(value).getTime())) {
      node.dateTime = value;
      node.title = forum.dateLabel(value);
    }
    return node;
  }

  function validUsername(value) {
    if (typeof value !== "string") return "";
    const name = value.trim();
    return name && name.length <= 120 && !/[\s/?#\u0000-\u001f\u007f]/.test(name) ? name : "";
  }

  function userCardSeed(user) {
    if (!user || typeof user !== "object") return null;
    const username = validUsername(user.username);
    if (!username) return null;
    return {
      username,
      name: typeof user.name === "string" ? user.name.trim() : "",
      display_username: typeof user.display_username === "string" ? user.display_username.trim() : "",
      avatar_template: typeof user.avatar_template === "string" ? user.avatar_template : null,
      trust_level: Number.isInteger(user.trust_level) ? user.trust_level : null,
      admin: user.admin === true,
      moderator: user.moderator === true
    };
  }

  function imageReferrerPolicy(url) {
    return url?.origin === (forum.siteURL || "https://linux.do") ? "strict-origin-when-cross-origin" : "no-referrer";
  }

  function avatar(user, size = 24, options = {}) {
    const wrap = element("span", "avatar");
    wrap.style.setProperty("--avatar", size + "px");
    const initials = (user?.display_username || user?.username || "?").slice(0, 1).toUpperCase();
    wrap.textContent = initials;
    let color = 0;
    for (const char of user?.username || "") color = (color + char.charCodeAt(0) * 37) % 360;
    wrap.style.setProperty("--hue", color);
    const url = forum.safeURL(user?.avatar_template?.replace("{size}", String(size * 2)));
    if (url?.protocol === "https:") {
      const image = element("img");
      image.alt = "";
      image.width = size;
      image.height = size;
      image.referrerPolicy = imageReferrerPolicy(url);
      image.loading = "lazy";
      image.addEventListener("error", () => image.remove(), { once: true });
      image.src = url.href;
      wrap.append(image);
    }
    if (!options?.interactive) return wrap;
    const username = validUsername(user?.username);
    if (!username) return wrap;
    const trigger = options.nested ? element("span", "avatar-trigger") : element("button", "avatar-trigger");
    if (options.nested) {
      trigger.setAttribute("role", "button");
      trigger.tabIndex = 0;
    } else {
      trigger.type = "button";
    }
    trigger.dataset.action = "user-card";
    trigger.dataset.value = username;
    trigger._readerUser = userCardSeed(user);
    trigger.setAttribute("aria-haspopup", "dialog");
    trigger.setAttribute("aria-expanded", "false");
    trigger.setAttribute("aria-label", `查看 @${username} 的用户面板`);
    trigger.title = `@${username}`;
    trigger.append(wrap);
    return trigger;
  }

  function categoryPill(category, interactive = true, options = {}) {
    if (!category) return null;
    const label = options.label || category.name;
    const node = interactive
      ? button(label, "category", { className: "category", value: category.id })
      : element("span", "category", label);
    const dot = element("i", "category-dot");
    if (/^[a-f\d]{6}$/i.test(category.color)) dot.style.setProperty("--dot", "#" + category.color);
    node.prepend(dot);
    return node;
  }

  const slugLevelPattern = /(?:^|[-_/\s])lv([1-4])(?:$|[-_/\s])/i;
  const nameLevelPattern = /(?:^|[\s,，·/／\-_|(（【])lv\.?\s*([1-4])(?=$|[\s,，·/／\-_|)）】])/i;
  const trailingLevelPattern = /[\s,，·/／\-_|]*(?:[(（【]\s*lv\.?\s*([1-4])\s*[)）】]|lv\.?\s*([1-4]))\s*$/i;

  function parseTrustTier(value, pattern) {
    if (typeof value !== "string" || !value) return null;
    const match = value.match(pattern);
    if (!match) return null;
    const tier = Number(match[1]);
    return tier >= 1 && tier <= 4 ? tier : null;
  }

  function topicAccessLevel(topic) {
    const category = state.categories.get(topic?.category_id);
    const parent = category?.parent_category_id != null ? state.categories.get(category.parent_category_id) : null;
    for (const value of [
      topic?.required_trust_level,
      topic?.minimum_trust_level,
      category?.required_trust_level,
      category?.minimum_trust_level
    ]) {
      if (Number.isInteger(value) && value >= 1 && value <= 4) {
        return { tier: value, label: "Lv" + value, title: "需要 Lv" + value + " 信任等级访问" };
      }
    }
    const tier = parseTrustTier(category?.slug, slugLevelPattern)
      ?? parseTrustTier(category?.name, nameLevelPattern)
      ?? parseTrustTier(parent?.slug, slugLevelPattern)
      ?? parseTrustTier(parent?.name, nameLevelPattern);
    if (tier != null) {
      return { tier, label: "Lv" + tier, title: "需要 Lv" + tier + " 信任等级访问" };
    }
    if (category?.read_restricted === true || parent?.read_restricted === true) {
      return { tier: null, label: "受限", title: "仅限特定等级或权限组访问" };
    }
    return null;
  }

  function topicCategoryDisplay(category, parent, accessLevel) {
    if (!category) return { label: null, showBadge: !!accessLevel };
    if (!accessLevel?.tier) return { label: category.name, showBadge: !!accessLevel };
    const match = typeof category.name === "string" ? category.name.match(trailingLevelPattern) : null;
    if (match && Number(match[1] || match[2]) === accessLevel.tier) {
      const cleaned = category.name.slice(0, match.index).trim();
      if (cleaned) return { label: cleaned, showBadge: true };
      if (parent?.name) return { label: parent.name, showBadge: true };
      return { label: category.name, showBadge: false };
    }
    return { label: category.name, showBadge: true };
  }

  function topicLevelBadge(accessLevel) {
    if (!accessLevel) return null;
    const tone = accessLevel.tier ? "topic-level-" + accessLevel.tier : "topic-level-restricted";
    const node = element("span", "topic-level " + tone, accessLevel.label);
    node.title = accessLevel.title;
    node.setAttribute("aria-label", accessLevel.title);
    return node;
  }

  function tagPill(raw, interactive = true) {
    const tag = forum.tagInfo(raw);
    if (!tag.name) return null;
    const node = interactive ? button(tag.name, "tag", { className: "tag" }) : element("span", "tag", tag.name);
    if (interactive) node._readerTag = tag;
    return node;
  }

  function stat(symbol, label, count, showLabel = false) {
    if (count == null || !Number.isFinite(Number(count)) || Number(count) < 0) return null;
    const node = add(element("span", "stat"), icon(symbol), element("span", "stat-number", number.format(count)));
    if (showLabel) node.append(element("span", "stat-label", label));
    node.title = label + " " + count;
    node.setAttribute("aria-label", node.title);
    return node;
  }

  function topicReplyCount(topic, fallback) {
    for (const source of [topic, fallback]) {
      if (Number.isFinite(source?.posts_count) && source.posts_count >= 1) return source.posts_count - 1;
      if (Number.isFinite(source?.reply_count) && source.reply_count >= 0) return source.reply_count;
    }
    return null;
  }

  function topicMetrics(detail) {
    const summary = element("div", "topic-metrics");
    summary.id = "topic-metrics";
    summary.setAttribute("aria-label", "话题统计");
    const replies = stat("comment", "回复", topicReplyCount(detail.data, state.selected), true);
    if (replies) replies.id = "topic-reply-count";
    const views = stat("eye", "浏览量", detail.data.views ?? state.selected?.views, true);
    if (views) views.id = "topic-view-count";
    add(summary, views, replies, stat("heart", "点赞", detail.data.like_count, true));
    return summary;
  }

  const topicSortStorageKey = "linux-do-reader-topic-sorts";
  const topicSortCacheLimit = 200;
  const replySortValues = new Set(["oldest", "newest", "top"]);
  const memoryTopicSorts = new Map();
  let topicSortStorageFailed = false;

  function validTopicId(value) {
    const id = Number(value);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  }

  function canUseTopicSortStorage() {
    try {
      return typeof localStorage !== "undefined" &&
        typeof localStorage.getItem === "function" &&
        typeof localStorage.setItem === "function";
    } catch { return false; }
  }

  function sanitizeTopicSortEntries(raw, limit = topicSortCacheLimit) {
    if (!Array.isArray(raw)) return [];
    const map = new Map();
    for (const item of raw) {
      if (!Array.isArray(item) || item.length < 2) continue;
      const id = validTopicId(item[0]);
      const sort = item[1];
      if (id == null || !replySortValues.has(sort)) continue;
      map.delete(id);
      map.set(id, sort);
    }
    const entries = [...map.entries()];
    return entries.length > limit ? entries.slice(-limit) : entries;
  }

  function readTopicSortEntries(limit = topicSortCacheLimit) {
    if (!topicSortStorageFailed && canUseTopicSortStorage()) {
      try {
        const raw = localStorage.getItem(topicSortStorageKey);
        if (raw == null || raw === "") return [];
        return sanitizeTopicSortEntries(JSON.parse(raw), limit);
      } catch {}
    }
    const entries = [...memoryTopicSorts.entries()];
    return entries.length > limit ? entries.slice(-limit) : entries;
  }

  function writeTopicSortEntries(entries, limit = topicSortCacheLimit) {
    const trimmed = entries.length > limit ? entries.slice(-limit) : entries;
    memoryTopicSorts.clear();
    for (const [id, sort] of trimmed) memoryTopicSorts.set(id, sort);
    if (!canUseTopicSortStorage()) return;
    try {
      localStorage.setItem(topicSortStorageKey, JSON.stringify(trimmed));
      topicSortStorageFailed = false;
    } catch {
      topicSortStorageFailed = true;
    }
  }

  function getSavedTopicSort(topicId, limit = topicSortCacheLimit) {
    const id = validTopicId(topicId);
    if (id == null) return null;
    const entries = readTopicSortEntries(limit);
    const index = entries.findIndex(([entryId]) => entryId === id);
    if (index < 0) return null;
    const [, sort] = entries[index];
    if (index !== entries.length - 1) {
      entries.splice(index, 1);
      entries.push([id, sort]);
      writeTopicSortEntries(entries, limit);
    }
    return sort;
  }

  function saveTopicSort(topicId, sort, limit = topicSortCacheLimit) {
    const id = validTopicId(topicId);
    if (id == null || !replySortValues.has(sort)) return;
    const entries = readTopicSortEntries(limit).filter(([entryId]) => entryId !== id);
    entries.push([id, sort]);
    writeTopicSortEntries(entries, limit);
  }

  function initialReplySort(path, topicId) {
    const aliases = new Map([["old", "oldest"], ["new", "newest"], ["top", "top"], ["oldest", "oldest"], ["newest", "newest"]]);
    const explicit = path && forum.safeURL(path)?.searchParams.get("sort");
    if (aliases.has(explicit)) return aliases.get(explicit);
    return getSavedTopicSort(topicId) || "oldest";
  }

  function parsePayload(value) {
    if (value == null || typeof value !== "string") return value ?? null;
    try { return JSON.parse(value); } catch { return null; }
  }

  // The original page embeds its site settings and emoji catalogue in one
  // preloaded JSON script. Reading it keeps reactions and boosts offline: no
  // extra request, and custom emoji keep their real upload urls.
  let preloadedOnce;
  let preloadObserver;
  function stopPreloadCapture() {
    preloadObserver?.disconnect();
    preloadObserver = null;
  }
  function preloaded() {
    if (preloadedOnce) return preloadedOnce;
    try {
      const node = document.getElementById?.("data-preloaded");
      const raw = node?.textContent?.trim() ? node.textContent : (node?.dataset?.preloaded || node?.getAttribute?.("data-preloaded"));
      const parsed = parsePayload(raw);
      if (parsed && typeof parsed === "object") {
        preloadedOnce = parsed;
        settingsOnce = null;
        emojiCatalog = null;
        stopPreloadCapture();
      }
    } catch {
      preloadedOnce = null;
    }
    return preloadedOnce || null;
  }
  function startPreloadCapture() {
    if (preloaded() || document.readyState !== "loading") return;
    if (typeof MutationObserver !== "function" || !document.documentElement) return;
    preloadObserver = new MutationObserver(() => { preloaded(); });
    preloadObserver.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  }

  function preloadedFeed(path) {
    if (preloadedFeedConsumed || initialDocumentPath !== "/" || location.pathname !== "/") return null;
    if (normalizedSearch(location.search) !== initialDocumentSearch) return null;
    if (state.view !== "latest" || state.category || state.tag || state.query) return null;
    const store = preloaded();
    if (!store || typeof store !== "object") return null;
    const raw = parsePayload(store.topic_list) || parsePayload(store.topic_list_latest);
    if (!raw || typeof raw !== "object") return null;
    const normalized = raw.topic_list ? raw : Array.isArray(raw.topics) ? { topic_list: raw, users: parsePayload(store.users) || [] } : null;
    if (!normalized) return null;
    let parsed;
    try { parsed = forum.parseTopicList?.(normalized) || null; } catch { return null; }
    if (!parsed?.rows?.length) return null;
    if (parsed.next) {
      try {
        const expectedPath = new URL(path, forum.siteURL).pathname;
        const actualPath = new URL(parsed.next, forum.siteURL).pathname;
        if (actualPath !== expectedPath) return null;
      } catch { return null; }
    }
    preloadedFeedConsumed = true;
    return parsed;
  }

  let settingsOnce;
  function readerSettings() {
    if (settingsOnce) return settingsOnce;
    const pre = parsePayload(preloaded()?.siteSettings);
    const native = state.nativeContext?.siteSettings;
    const hasPre = !!pre && typeof pre === "object";
    const hasNative = !!native && typeof native === "object";
    if (!hasPre && !hasNative) return {};
    settingsOnce = { ...(hasPre ? pre : {}), ...(hasNative ? native : {}) };
    return settingsOnce;
  }

  function mainReactionId() {
    const value = readerSettings().discourse_reactions_reaction_for_like;
    return typeof value === "string" && value ? value : "heart";
  }

  function appendCustomEmojis(catalog, seen, raw) {
    const addEntry = (name, entry) => {
      if (typeof name !== "string" || !name) return;
      const url = typeof entry === "string" ? entry : entry?.url;
      if (typeof url !== "string" || !url) return;
      const key = name.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      catalog.custom.set(key, url);
      const group = typeof entry?.group === "string" && entry.group ? entry.group : "表情";
      catalog.list.push({ name, group, url });
    };
    if (Array.isArray(raw)) {
      for (const emoji of raw) addEntry(emoji?.name, emoji);
    } else if (raw && typeof raw === "object") {
      for (const [name, entry] of Object.entries(raw)) addEntry(name, entry);
    }
  }

  let emojiCatalog;
  function emojiSources() {
    if (emojiCatalog) return emojiCatalog;
    const catalog = { set: "twemoji", custom: new Map(), list: [] };
    const settings = readerSettings();
    if (typeof settings.emoji_set === "string" && /^[a-z0-9_-]+$/i.test(settings.emoji_set)) catalog.set = settings.emoji_set;
    const seen = new Set();
    const store = preloaded();
    appendCustomEmojis(catalog, seen, parsePayload(store?.customEmoji));
    appendCustomEmojis(catalog, seen, state.nativeContext?.customEmoji);
    if (store || state.nativeContext) emojiCatalog = catalog;
    return catalog;
  }

  function emojiSource(id) {
    const name = String(id || "").toLowerCase();
    if (!name) return null;
    const catalog = emojiSources();
    const custom = catalog.custom.get(name);
    if (custom) {
      const url = forum.safeURL(custom);
      return url?.protocol === "https:" ? url.href : null;
    }
    if (!/^[a-z0-9_+-]+$/.test(name)) return null;
    return `/images/emoji/${encodeURIComponent(catalog.set)}/${encodeURIComponent(name)}.png`;
  }

  function emojiImage(id, size = 16, className = "reaction-emoji") {
    const source = emojiSource(id);
    if (!source) return element("span", "reaction-name", `:${id}:`);
    const image = element("img", className);
    image.alt = "";
    image.width = size;
    image.height = size;
    image.loading = "lazy";
    image.referrerPolicy = imageReferrerPolicy(forum.safeURL(source));
    image.src = source;
    image.addEventListener("error", () => {
      image.replaceWith(element("span", "reaction-name", `:${id}:`));
    }, { once: true });
    return image;
  }

  function topicReferrer(detail = state.detail) {
    const source = detail?.data || state.selected;
    return source?.id ? forum.topicPath(source) : null;
  }

  function postByFloor(floor) {
    const detail = state.detail;
    if (!detail || !Number.isSafeInteger(floor)) return null;
    for (const post of detail.posts.values()) if (post.post_number === floor) return post;
    return null;
  }

  function reactionIds(post) {
    const ids = [];
    const seen = new Set();
    const push = id => { if (typeof id === "string" && id && !seen.has(id)) { seen.add(id); ids.push(id); } };
    const configured = readerSettings().discourse_reactions_enabled_reactions;
    const valid = typeof configured === "string" ? configured.split("|") : state.detail?.data?.valid_reactions;
    for (const id of Array.isArray(valid) ? valid : []) push(id);
    const main = mainReactionId();
    if (!seen.has(main)) ids.unshift(main);
    return ids;
  }

  function reactionInteractive(post) {
    return !!post && !post.yours && !(state.user && post.user_id === state.user.id) &&
      globalThis.LDDiscussion.postState(post) === "available";
  }

  function reactionAllowed(post) {
    if (!reactionInteractive(post) || state.detail?.data?.archived || post.topic?.archived) return false;
    if (post.current_user_reaction?.can_undo === false) return false;
    if (!state.user) return !state.detail?.data?.closed && !post.topic?.closed;
    const like = Array.isArray(post.actions_summary) ? post.actions_summary.find(action => Number(action?.id) === 2) : null;
    return !like || like.can_act !== false || like.can_undo === true;
  }

  function reactionSummary(post) {
    const { reactions, total } = globalThis.LDDiscussion.reactionSummary(post);
    if (!total) return null;
    const bar = element("div", "post-reactions");
    bar.setAttribute("role", "group");
    const labels = [];
    const shown = reactions.slice(0, 3);
    const mine = post.current_user_reaction && typeof post.current_user_reaction === "object" ? post.current_user_reaction : null;
    if (mine?.id && !shown.some(reaction => reaction.id === mine.id)) {
      const own = reactions.find(reaction => reaction.id === mine.id);
      if (own) shown.push(own);
    }
    for (const reaction of shown) {
      const item = add(element("span", "reaction"), emojiImage(reaction.id));
      item.setAttribute("title", `:${reaction.id}: ${reaction.count}`);
      labels.push(`:${reaction.id}: ${reaction.count}`);
      bar.append(item);
    }
    bar.append(element("span", "reaction-total", number.format(total)));
    const label = (labels.length ? labels.join("、") + "，" : "") + `共 ${total} 个表情回应`;
    bar.setAttribute("aria-label", label);
    if (labels.length) bar.setAttribute("title", label);
    return bar;
  }

  let interactionHoverTimer, interactionCloseTimer, interactionTouch;

  function clearInteractionTimers() {
    clearTimeout(interactionHoverTimer);
    clearTimeout(interactionCloseTimer);
    clearTimeout(interactionTouch?.timer);
    interactionHoverTimer = interactionCloseTimer = interactionTouch = null;
  }

  function interactionPointer(event) {
    const control = event.target.closest?.('[data-action="react"], [data-action="boost-compose"]');
    const menu = state.openMenu;
    const popup = $("#menu");
    if (event.pointerType === "mouse") {
      if (event.type === "pointerover") {
        if (popup?.contains(event.target) || menu?.trigger.contains(event.target)) clearTimeout(interactionCloseTimer);
        if (!control || control.closest("#menu") || control.contains(event.relatedTarget) || control.disabled ||
            !state.onScreen || (menu?.name === "boost" && popup?.contains(root.activeElement))) return;
        const post = postByFloor(Number(control.dataset.post || control.dataset.value));
        const isBoost = control.dataset.action === "boost-compose";
        if (!post || (isBoost ? !canBoost(post) || !state.user : !reactionAllowed(post) || readerSettings().enable_emoji === false)) return;
        if (menu?.trigger === control) return;
        clearTimeout(interactionCloseTimer);
        clearTimeout(interactionHoverTimer);
        const detail = state.detail;
        interactionHoverTimer = setTimeout(() => {
          if (state.detail === detail && state.onScreen && control.isConnected && !control.disabled) {
            openMenu(isBoost ? "boost" : "reactions", control, { post, width: isBoost ? 332 : 276, focus: false });
          }
        }, isBoost ? 200 : 100);
      } else if (event.type === "pointerout") {
        if (control && !control.contains(event.relatedTarget)) clearTimeout(interactionHoverTimer);
        if (!menu || !["boost", "reactions"].includes(menu.name) ||
            (!menu.trigger.contains(event.target) && !popup?.contains(event.target)) ||
            menu.trigger.contains(event.relatedTarget) || popup?.contains(event.relatedTarget) ||
            (menu.name === "boost" && popup?.contains(root.activeElement))) return;
        clearTimeout(interactionCloseTimer);
        interactionCloseTimer = setTimeout(() => { if (state.openMenu === menu) closeMenu(); }, 500);
      }
      return;
    }
    if (event.type === "pointerdown") {
      clearTimeout(interactionTouch?.timer);
      interactionTouch = null;
      if (!control || control.dataset.action !== "react" || control.closest("#menu") || control.disabled || !state.onScreen) return;
      const post = postByFloor(Number(control.dataset.post));
      if (!reactionAllowed(post) || readerSettings().enable_emoji === false) return;
      const detail = state.detail;
      const touch = { control, x: event.clientX, y: event.clientY };
      touch.timer = setTimeout(() => {
        if (interactionTouch === touch && state.detail === detail && state.onScreen && control.isConnected) {
          touch.fired = true;
          control._readerLongPressUntil = Date.now() + 1000;
          openMenu("reactions", control, { post, width: 276, focus: false });
        }
      }, 400);
      interactionTouch = touch;
    } else if (["pointerup", "pointercancel"].includes(event.type) ||
        (event.type === "pointermove" && interactionTouch && Math.hypot(event.clientX - interactionTouch.x, event.clientY - interactionTouch.y) > 10)) {
      clearTimeout(interactionTouch?.timer);
      if (interactionTouch?.fired) interactionTouch.control._readerLongPressUntil = Date.now() + 1000;
      interactionTouch = null;
    }
  }

  function reactionActions(detail, post) {
    if (!reactionInteractive(post)) return [];
    const floor = Number.isSafeInteger(post.post_number) ? post.post_number : 0;
    const mine = post.current_user_reaction && typeof post.current_user_reaction === "object" ? post.current_user_reaction : null;
    const undoable = !mine || mine.can_undo !== false;
    const allowed = reactionAllowed(post);
    const busy = detail?.reactionBusyFloors instanceof Set && detail.reactionBusyFloors.has(floor);
    const main = mainReactionId();
    const toggle = button("", "react", {
      className: "reaction-action" + (mine ? " active" : "") + (busy ? " busy" : ""),
      value: floor
    });
    toggle.dataset.post = String(floor);
    toggle.dataset.reaction = mine?.id || main;
    toggle.append(mine?.id && mine.id !== main ? emojiImage(mine.id, 18, "reaction-emoji") : icon("heart"));
    toggle.setAttribute("aria-pressed", String(!!mine));
    const title = !allowed ? (mine && !undoable ? "现在不能取消这个表情回应" : "现在不能表情回应") :
      mine ? "取消你的表情回应" : "点赞此帖子";
    toggle.setAttribute("title", title);
    toggle.setAttribute("aria-label", title);
    toggle.disabled = !allowed;
    if (busy) {
      toggle.setAttribute("aria-busy", "true");
      toggle.setAttribute("aria-disabled", "true");
    }

    if (readerSettings().enable_emoji !== false) {
      toggle.setAttribute("aria-haspopup", "dialog");
      toggle.setAttribute("aria-expanded", "false");
      toggle.setAttribute("aria-keyshortcuts", "ArrowDown");
      toggle.setAttribute("aria-description", "悬停或长按选择表情；键盘按下箭头打开选择面板。");
    }
    return [toggle];
  }

  function postControls(detail, post) {
    const row = element("div", "post-controls");
    const summary = reactionSummary(post);
    if (summary) row.append(summary);
    const actions = element("div", "post-actions");
    actions.append(...reactionActions(detail, post), replyButton(detail, post));
    row.append(actions);
    return row;
  }

  const mergedPostFields = ["reactions", "reaction_users_count", "current_user_reaction", "current_user_used_main_reaction", "actions_summary", "like_count", "yours"];

  function mergePostFields(post, response) {
    if (!response || typeof response !== "object") return;
    for (const key of mergedPostFields) if (Object.hasOwn(response, key)) post[key] = response[key];
  }

  function renderPostFloor(floor) {
    if (floor === 1) refreshReadingView();
    else renderReplies();
  }

  function pauseForWrite(error) {
    if (error?.challenge || forum.requestQueue?.activeChallenge?.()) {
      renderChallengeBanner();
      return;
    }
    if (![429, 502, 503, 504].includes(error?.status)) return;
    scheduleRecovery();
  }

  function postFieldSnapshot(post) {
    return mergedPostFields.map(key => [key, Object.hasOwn(post, key), post[key]]);
  }

  function restorePostFields(post, snapshot) {
    for (const [key, present, value] of snapshot) {
      if (present) post[key] = value;
      else delete post[key];
    }
  }

  function applyOptimisticReaction(post, reaction) {
    const current = post.current_user_reaction && typeof post.current_user_reaction === "object" ? post.current_user_reaction : null;
    const previousId = current?.id || null;
    const nextId = previousId === reaction ? null : reaction;
    const original = globalThis.LDDiscussion.reactionSummary(post);
    const source = Array.isArray(post.reactions) && post.reactions.length ? post.reactions : original.reactions;
    const reactions = source.map(item => ({ ...item }));
    const previousTotal = original.total;
    const change = (id, delta) => {
      if (!id || !delta) return;
      let item = reactions.find(value => value?.id === id);
      if (!item && delta > 0) {
        item = { id, type: "emoji", count: 0 };
        reactions.push(item);
      }
      if (item) item.count = Math.max(0, (Number(item.count) || 0) + delta);
    };
    change(previousId, -1);
    change(nextId, 1);
    post.reactions = reactions.filter(item => (Number(item?.count) || 0) > 0);
    const total = Number(post.reaction_users_count);
    const totalDelta = (nextId ? 1 : 0) - (previousId ? 1 : 0);
    post.reaction_users_count = Math.max(0, (Number.isFinite(total) ? total : previousTotal) + totalDelta);
    post.current_user_reaction = nextId ? { ...(current || {}), id: nextId, type: current?.type || "emoji", can_undo: true } : null;
    const main = mainReactionId();
    post.current_user_used_main_reaction = nextId === main;
    if (Number.isFinite(Number(post.like_count))) {
      const likeDelta = (nextId === main ? 1 : 0) - (previousId === main ? 1 : 0);
      post.like_count = Math.max(0, Number(post.like_count) + likeDelta);
    }
  }

  function refreshPostControls(floor, restoreAction = null) {
    const detail = state.detail;
    const post = postByFloor(floor);
    const article = root.querySelector(`[data-post-number="${floor}"]`);
    const current = article?.querySelector(".post-controls");
    if (!detail || !post || !current) return;
    const shouldRestoreFocus = !!restoreAction && current.contains(root.activeElement);
    const replacement = postControls(detail, post);
    current.replaceWith(replacement);
    if (shouldRestoreFocus) replacement.querySelector(`[data-action="${restoreAction}"]`)?.focus({ preventScroll: true });
    sizeReader();
  }

  // Match the original site's direct-like feel: update the clicked post at once,
  // keep only that post busy, then reconcile with the authoritative response.
  // A failed write restores the exact prior fields and never leaves a fake like.
  async function toggleReaction(floor, reaction) {
    const detail = state.detail;
    const post = postByFloor(floor);
    if (!detail || !post || !reaction || !reactionInteractive(post)) return;
    if (!state.user) { notify("请先登录 Linux.do 后再表情回应。"); return; }
    const busy = detail.reactionBusyFloors instanceof Set ? detail.reactionBusyFloors : (detail.reactionBusyFloors = new Set());
    if (busy.has(floor)) return;
    const mine = post.current_user_reaction;
    if (mine?.can_undo === false) {
      notify(mine.id === reaction ? "现在不能取消这个表情回应。" : "现在不能更换这个表情回应。");
      return;
    }
    if (!reactionAllowed(post)) { notify("现在不能表情回应。"); return; }
    if (!reactionIds(post).includes(reaction) && readerSettings().discourse_reactions_allow_any_emoji !== true && mine?.id !== reaction) return;
    const snapshot = postFieldSnapshot(post);
    busy.add(floor);
    applyOptimisticReaction(post, reaction);
    refreshPostControls(floor, "react");
    try {
      const response = await forum.change(
        `/discourse-reactions/posts/${Number(post.id)}/custom-reactions/${encodeURIComponent(reaction)}/toggle.json`, "PUT");
      if (state.detail !== detail) return;
      mergePostFields(post, response);
    } catch (error) {
      restorePostFields(post, snapshot);
      if (state.detail !== detail) return;
      notify(error.message);
      pauseForWrite(error, detail);
    } finally {
      busy.delete(floor);
      if (state.detail === detail) refreshPostControls(floor, "react");
    }
  }

  const boostMaxVisible = 16;
  const boostMaxEmoji = 5;

  function canBoost(post) {
    // can_boost is viewer-specific authority, not a whole-post single-boost limit.
    return !!post && post.can_boost === true && globalThis.LDDiscussion.postState(post) === "available";
  }

  // Boost bubbles wrap their cooked HTML in a paragraph; flatten it so a chip
  // stays on one line while keeping emoji images and inline links.
  function boostText(html) {
    const holder = element("span", "boost-text");
    holder.append(forum.cooked(html));
    for (const block of [...holder.children].filter(child => child.tagName === "P")) {
      const nodes = [...block.childNodes];
      block.remove();
      holder.append(...nodes);
    }
    return holder;
  }

  function boostList(post) {
    const list = globalThis.LDDiscussion.boosts(post);
    if (!list.length) return null;
    const wrap = element("div", "post-boosts");
    wrap.setAttribute("role", "list");
    wrap.setAttribute("aria-label", `表情评论 ${list.length} 条`);
    for (const boost of list) {
      const chip = add(element("span", "boost"), avatar(boost.user, 24, { interactive: true }), boostText(boost.cooked));
      chip.setAttribute("role", "listitem");
      const username = validUsername(boost.user?.username);
      if (username) {
        chip.setAttribute("title", `@${username}`);
        chip.dataset.action = "user-card";
        chip.dataset.value = username;
        chip._readerUser = userCardSeed(boost.user);
      }
      if (boost.can_delete && Number.isSafeInteger(boost.id)) {
        const remove = button("删除这条表情评论", "delete-boost", {
          className: "boost-delete", iconOnly: true, symbol: "close", value: boost.id
        });
        remove.dataset.post = String(post.post_number);
        chip.append(remove);
      }
      wrap.append(chip);
    }
    const trigger = boostTrigger(post, true);
    if (trigger) {
      const item = element("span", "boost-add");
      item.setAttribute("role", "listitem");
      item.append(trigger);
      wrap.append(item);
    }
    return wrap;
  }

  // Native uses the action row for empty posts and a list-tail entry once other
  // people have boosted. Both entries share the same viewer-specific permission.
  function boostTrigger(post, inList = false) {
    if (!canBoost(post) || (!inList && globalThis.LDDiscussion.boosts(post).length)) return null;
    const control = button("表情评论", "boost-compose", {
      className: "boost-action", symbol: "rocket", value: Number.isSafeInteger(post.post_number) ? post.post_number : 0
    });
    control.disabled = !!state.detail?.boostBusy;
    control.setAttribute("aria-haspopup", "dialog");
    control.setAttribute("aria-expanded", "false");
    control.setAttribute("title", `给这个帖子加一句表情评论（最多 ${boostMaxVisible} 个字、${boostMaxEmoji} 个表情）`);
    if (inList) return control;
    const row = element("div", "post-boost-actions");
    row.append(control);
    return row;
  }

  function boostRaw(editor) {
    let raw = "";
    const walk = node => {
      for (const child of node?.childNodes || []) {
        if (typeof child === "string") raw += child;
        else if (child.nodeType === 3) raw += child.textContent;
        else if (child.tagName === "IMG") raw += child.dataset?.emoji ? `:${child.dataset.emoji}:` : child.alt || "";
        else if (child.tagName === "BR") raw += " ";
        else {
          if (raw && /^(DIV|P)$/.test(child.tagName || "") && !raw.endsWith(" ")) raw += " ";
          walk(child);
        }
      }
    };
    walk(editor);
    return raw.replace(/\s+/g, " ").trim();
  }

  function boostStats(raw) {
    let emoji = 0;
    const withoutCodes = raw.replace(/:([a-z0-9_+-]+):/gi, () => { emoji += 1; return "\uFFFC"; });
    let segments;
    try {
      segments = typeof Intl?.Segmenter === "function"
        ? [...new Intl.Segmenter("zh", { granularity: "grapheme" }).segment(withoutCodes)].map(item => item.segment)
        : Array.from(withoutCodes);
    } catch { segments = Array.from(withoutCodes); }
    for (const segment of segments) if (/\p{Extended_Pictographic}/u.test(segment)) emoji += 1;
    return { visible: segments.length, emoji };
  }

  function focusBoostEditor(editor) {
    editor.focus?.({ preventScroll: true });
    try {
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    } catch {}
  }

  function updateBoostComposer(editor) {
    const stats = boostStats(boostRaw(editor));
    const busy = !!state.detail?.boostBusy;
    const over = stats.visible > boostMaxVisible || stats.emoji > boostMaxEmoji;
    const counter = $("#boost-counter");
    if (counter) {
      counter.textContent = `${stats.visible}/${boostMaxVisible}${stats.emoji ? ` · 表情 ${stats.emoji}/${boostMaxEmoji}` : ""}`;
      counter.classList.toggle("over", over);
    }
    const submit = $('[data-action="boost-submit"]');
    if (submit) submit.disabled = busy || !stats.visible || over;
    editor.dataset.empty = stats.visible ? "false" : "true";
    const canAddEmoji = stats.visible + (stats.visible ? 2 : 1) <= boostMaxVisible && stats.emoji < boostMaxEmoji;
    for (const control of root.querySelectorAll('[data-action="boost-emoji"]')) control.disabled = busy || !canAddEmoji;
  }

  function insertBoostEmoji(editor, name) {
    const source = emojiSource(name);
    const stats = boostStats(boostRaw(editor));
    if (!source || state.detail?.boostBusy || stats.visible + (stats.visible ? 2 : 1) > boostMaxVisible || stats.emoji >= boostMaxEmoji) return;
    if (stats.visible) editor.append(" ");
    const image = element("img", "emoji");
    image.dataset.emoji = name;
    image.alt = `:${name}:`;
    image.setAttribute("title", `:${name}:`);
    image.src = source;
    editor.append(image);
    updateBoostComposer(editor);
    try { editor.dispatchEvent(new Event("input", { bubbles: true })); } catch {}
    focusBoostEditor(editor);
  }

  function boostComposer(post) {
    const wrapper = element("div", "boost-composer");
    wrapper.append(element("h3", "popup-label", post.username ? `表情评论 @${post.username}` : "表情评论"));
    const editor = element("div", "boost-editor");
    editor.id = "boost-editor";
    editor.setAttribute("contenteditable", "true");
    editor.setAttribute("role", "textbox");
    editor.setAttribute("aria-label", "表情评论内容");
    editor.setAttribute("aria-multiline", "false");
    editor.setAttribute("data-placeholder", "说点什么… 可插入表情");
    wrapper.append(editor);
    const groups = new Map();
    for (const emoji of emojiSources().list) {
      if (!groups.has(emoji.group)) groups.set(emoji.group, []);
      groups.get(emoji.group).push(emoji);
    }
    const palette = element("div", "boost-palette");
    palette.setAttribute("aria-label", "可选表情");
    if (!groups.size) palette.append(element("p", "popup-empty", "没有可用的自定义表情，可以直接输入表情。"));
    for (const [group, list] of groups) {
      palette.append(element("h4", "boost-emoji-group", group));
      const grid = element("div", "boost-emoji-grid");
      for (const emoji of list) {
        const item = button("", "boost-emoji", { className: "boost-emoji", value: emoji.name });
        item.setAttribute("title", `:${emoji.name}:`);
        item.setAttribute("aria-label", `插入 :${emoji.name}:`);
        const image = element("img");
        image.alt = "";
        image.loading = "lazy";
        const source = emojiSource(emoji.name) || "";
        image.referrerPolicy = imageReferrerPolicy(forum.safeURL(source));
        image.src = source;
        item.append(image);
        grid.append(item);
      }
      palette.append(grid);
    }
    wrapper.append(palette);
    const footer = element("div", "boost-footer");
    const counter = element("span", "boost-counter", `0/${boostMaxVisible}`);
    counter.id = "boost-counter";
    const cancel = button("取消", "boost-cancel", { className: "secondary-button" });
    const submit = button("发布", "boost-submit", { className: "boost-submit" });
    submit.disabled = true;
    footer.append(counter, cancel, submit);
    wrapper.append(footer);
    const update = event => { if (!event?.isComposing) updateBoostComposer(editor); };
    editor.addEventListener("input", update);
    editor.addEventListener("compositionend", update);
    editor.addEventListener("paste", event => {
      event.preventDefault();
      const text = String(event.clipboardData?.getData("text/plain") || "").replace(/\s+/g, " ").trim().slice(0, 200);
      if (text) document.execCommand?.("insertText", false, text);
    });
    editor.addEventListener("keydown", event => {
      // Enter confirms an IME candidate for Chinese input instead of submitting.
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter") {
        event.preventDefault();
        void submitBoost(post.post_number);
      }
    });
    editor.dataset.empty = "true";
    return wrapper;
  }

  async function submitBoost(floor) {
    const detail = state.detail;
    const post = postByFloor(floor);
    if (!detail || !post || !canBoost(post) || detail.boostBusy) return;
    if (!state.user) { notify("请先登录 Linux.do 后再表情评论。"); return; }
    const editor = $("#boost-editor");
    const raw = editor ? boostRaw(editor) : "";
    const stats = boostStats(raw);
    if (!raw) return;
    if (stats.visible > boostMaxVisible || stats.emoji > boostMaxEmoji) {
      notify(`表情评论最多 ${boostMaxVisible} 个字、${boostMaxEmoji} 个表情。`);
      return;
    }
    detail.boostBusy = true;
    for (const control of root.querySelectorAll('[data-action="boost-submit"], [data-action="boost-cancel"], [data-action="boost-emoji"]')) control.disabled = true;
    try {
      const response = await forum.change(`/discourse-boosts/posts/${Number(post.id)}/boosts.json`, "POST", { raw });
      if (state.detail !== detail) return;
      post.boosts = [...(Array.isArray(post.boosts) ? post.boosts : []), response];
      post.can_boost = false;
      closeMenu();
      notify("表情评论已发布");
    } catch (error) {
      if (state.detail !== detail) return;
      notify(error.message);
      pauseForWrite(error, detail);
    } finally {
      detail.boostBusy = false;
      if (state.detail !== detail) return;
      for (const control of root.querySelectorAll('[data-action="boost-submit"], [data-action="boost-cancel"], [data-action="boost-emoji"]')) control.disabled = false;
      if (editor?.isConnected) updateBoostComposer(editor);
      renderPostFloor(floor);
    }
  }

  async function deleteBoost(boostId) {
    const detail = state.detail;
    if (!detail || detail.boostBusy || !Number.isSafeInteger(boostId)) return;
    if (!state.user) { notify("请先登录 Linux.do。"); return; }
    const post = [...detail.posts.values()].find(item => (Array.isArray(item.boosts) ? item.boosts : []).some(boost => boost.id === boostId));
    const boost = post?.boosts.find(item => item.id === boostId);
    if (!boost || boost.can_delete !== true) return;
    const own = boost.user?.id === state.user.id;
    if (!own && !window.confirm?.("确定删除这条表情评论？")) return;
    detail.boostBusy = true;
    for (const control of root.querySelectorAll('[data-action="delete-boost"]')) control.disabled = true;
    try {
      await forum.change(`/discourse-boosts/boosts/${boostId}.json`, "DELETE");
      if (state.detail !== detail) return;
      post.boosts = post.boosts.filter(boost => boost.id !== boostId);
      if (own) post.can_boost = true;
      notify("已删除表情评论");
    } catch (error) {
      if (state.detail !== detail) return;
      notify(error.message);
      pauseForWrite(error, detail);
    } finally {
      detail.boostBusy = false;
      if (state.detail === detail) renderPostFloor(post.post_number);
    }
  }

  const relatedLimit = 5;

  // Only inbound references are listed, matching the original post-links box;
  // outbound links stay inline in the cooked post instead.
  function linkList(post) {
    const links = globalThis.LDDiscussion.relatedLinks(post);
    if (!links.length) return null;
    const floor = post.post_number;
    const expanded = !!state.detail?.expandedLinks?.has(floor);
    const hidden = Math.max(0, links.length - relatedLimit);
    const container = element("div", "post-links");
    container.setAttribute("role", "group");
    container.setAttribute("aria-label", "相关链接");
    const list = element("ul", "post-links-list");
    for (const link of expanded ? links : links.slice(0, relatedLimit)) {
      const url = forum.safeURL(link.url);
      const row = element("li", "post-link-row");
      const item = element("a", "post-link");
      if (url) {
        item.href = url.href;
        item.target = "_blank";
        item.rel = "noopener noreferrer";
      }
      item.append(icon("link"), element("span", "post-link-title", link.title));
      if (link.clicks) item.append(element("span", "post-link-count", number.format(link.clicks)));
      item.setAttribute("title", (url?.href || link.url) + (link.clicks ? ` · 被点击 ${link.clicks} 次` : ""));
      row.append(item);
      list.append(row);
    }
    container.append(list);
    if (hidden) {
      const toggle = button(expanded ? "收起相关链接" : `其他 ${hidden} 个`, "post-links", {
        className: "post-links-more", value: floor
      });
      toggle.setAttribute("aria-expanded", String(expanded));
      container.append(toggle);
    }
    return container;
  }

  function postExtras(post) {
    if (!post || globalThis.LDDiscussion.postState(post) !== "available") return [];
    return [boostList(post), boostTrigger(post), linkList(post)].filter(Boolean);
  }

  function mount() {
    host = element("div");
    host.id = "linux-do-reader-extension";
    host.hidden = true;
    root = host.attachShadow({ mode: "open" });
    const style = element("link");
    style.rel = "stylesheet";
    style.href = asset("reader.css");
    root.append(style);
    const previewStyle = element("link");
    previewStyle.rel = "stylesheet";
    previewStyle.href = asset("image-preview.css");
    root.append(previewStyle);
    const pollStyle = element("link");
    pollStyle.rel = "stylesheet";
    pollStyle.href = asset("polls.css");
    root.append(pollStyle);
    const shell = element("div", "shell");
    shell.innerHTML = `
      <header class="header">
        <div class="mainbar">
          <nav class="mainnav" aria-label="顶部导航">
            <div class="nav-group primary-nav"></div>
            <div class="nav-group view-nav" role="group" aria-label="列表与导航"></div>
          </nav>
          <div class="header-tools">
            <div id="header-actions"></div>
          </div>
        </div>
        <div id="challenge-banner" class="challenge-banner" role="alert" hidden></div>
      </header>
      <div class="workspace">
        <section class="list-pane" aria-label="话题列表">
          <div class="list-header"><h1 id="list-title">最新话题</h1><div id="list-tools"></div></div>
          <div id="list-scroll" class="list-scroll" tabindex="0"><div id="rows"></div><div id="list-footer" aria-live="polite"></div><div id="list-sentinel" aria-hidden="true" style="height:1px"></div></div>
        </section>
        <section id="reading-pane" class="reading-pane" aria-label="阅读区">
          <div id="reading-toolbar" class="reading-toolbar"><div id="reading-back"></div><div id="reading-actions"></div></div>
          <div id="read-scroll" class="read-scroll" tabindex="0" aria-label="话题与回复">
            <div id="reading" class="reading"></div>
          </div>
        </section>
      </div>
      <div id="quote-bar" class="quote-bar" role="toolbar" aria-label="引用选中内容" hidden></div>
      <div id="menu" class="popup" hidden></div>
      <div id="toast" class="toast" role="status" hidden></div>`;
    root.append(shell);
    imagePreview = globalThis.LDImagePreview?.create({ root, content: () => $("#reading") });
    try {
      const theme = localStorage.getItem("linux-do-reader-theme");
      if (theme === "light" || theme === "dark") host.dataset.theme = theme;
    } catch {}
    $(".primary-nav").append(
      button("话题", "mode", { className: "nav-link", value: "latest", symbol: "list" }),
      button("收藏", "mode", { className: "nav-link", value: "bookmarks", symbol: "bookmark" }),
      button("关注", "mode", { className: "nav-link", value: "following", symbol: "bell" })
    );
    const siteNavigation = button("原站导航", "sidebar", { className: "nav-link menu-toggle" });
    $(".view-nav").append(
      button("最新", "menu", { className: "nav-link menu-toggle", value: "feeds" }),
      button("筛选", "menu", { className: "nav-link menu-toggle", value: "filters" }),
      siteNavigation
    );
    for (const control of $(".view-nav").children) control.setAttribute("aria-expanded", "false");
    const themeToggle = button("配色", "menu", { className: "filter-button theme-toggle menu-toggle", symbol: "sun", value: "theme" });
    themeToggle.setAttribute("aria-expanded", "false");
    $("#header-actions").append(themeToggle, button("发帖", "new-topic", { className: "new-topic", symbol: "plus" }));
    describeTheme();
    const requestLog = button("请求记录", "menu", { value: "requests", className: "text-button" });
    requestLog.setAttribute("aria-expanded", "false");
    $("#list-tools").append(requestLog, button("刷新话题", "refresh", { className: "quiet-icon", symbol: "refresh", iconOnly: true }));
    $("#reading-back").append(
      button("返回列表", "back", { className: "mobile-back", symbol: "back" }),
      button("上一篇话题", "step", { className: "quiet-icon", symbol: "up", iconOnly: true, value: "-1" }),
      button("下一篇话题", "step", { className: "quiet-icon", symbol: "down", iconOnly: true, value: "1" })
    );
    const quoteBar = $("#quote-bar");
    const preserveSelection = event => {
      if (event.target?.closest?.('[data-action="quote-reply"], [data-action="quote-copy"]')) {
        event.preventDefault();
      }
    };
    quoteBar?.addEventListener?.("mousedown", preserveSelection);
    quoteBar?.addEventListener?.("pointerdown", preserveSelection);
    $("#read-scroll")?.addEventListener?.("scroll", hideQuoteBar);
    root.addEventListener("click", clicked);
    root.addEventListener("keydown", keydown);
    root.addEventListener("mouseup", () => { selectingText = false; scheduleQuoteUpdate(); });
    root.addEventListener("keyup", () => { selectingText = false; scheduleQuoteUpdate(); });
    for (const type of ["pointerover", "pointerout", "pointerdown", "pointerup", "pointercancel", "pointermove"]) {
      root.addEventListener(type, event => {
        if (type === "pointerdown" && !event.target?.closest?.("#quote-bar")) {
          selectingText = true;
          hideQuoteBar();
        } else if (type === "pointerup" || type === "pointercancel") {
          selectingText = false;
          scheduleQuoteUpdate();
        }
        interactionPointer(event);
      });
    }
    root.addEventListener("change", event => {
      if (event.target.id !== "reply-sort" || !state.detail) return;
      changeReplySort(event.target.value);
    });
    listPager = new globalThis.LDScroll.Pager({
      viewport: $("#list-scroll"),
      autoLoadLimit: 1,
      canLoad: () => state.onScreen && !state.listBusy && !state.listError && !!state.next,
      getKey: () => `${state.listGeneration}:${state.view}:${state.category?.id || ""}:${state.tag?.slug || ""}:${state.query}:${state.initialFeedPath || ""}:${state.next}`,
      getSentinel: () => $("#list-sentinel"),
      load: () => loadList(true, false, { background: true }),
      onStateChange: paging => {
        state.listPaging = paging;
        if (root) renderListFooter();
      }
    });
  }

  function renderFilters() {
    for (const item of root.querySelectorAll(".primary-nav .nav-link")) {
      const active = item.dataset.value === state.view || (item.dataset.value === "latest" && !["bookmarks", "following"].includes(state.view));
      item.classList.toggle("active", active);
      item.setAttribute("aria-pressed", String(active));
    }
    const list = $('[data-value="feeds"]');
    list.textContent = modes.get(state.view) || "列表";
    list.setAttribute("aria-label", "话题列表 · " + list.textContent);
    const filter = $('[data-value="filters"]');
    const filters = [state.category?.name, state.tag?.name].filter(Boolean);
    filter.classList.toggle("filtered", filters.length > 0);
    filter.title = filters.length ? "筛选 · " + filters.join(" · ") : "筛选类别或标签";
    const title = {
      latest: "最新话题", new: "新话题", unseen: "未读话题", hot: "热门话题", top: "话题排行榜",
      bookmarks: "我的收藏", following: "我的关注", search: "搜索结果", posted: "我参与的话题", read: "已读话题"
    }[state.view];
    $("#list-title").textContent = [state.category?.name, state.tag?.name].filter(Boolean).join(" / ") || title;
  }

  function topicRow(topic) {
    const selected = state.selected?.id === topic.id;
    const row = element("article", "topic-row" + (selected ? " selected" : ""));
    const summary = anchor("", forum.topicPath(topic, topic.hit?.post_number), "topic-select");
    summary.removeAttribute("target");
    summary.dataset.value = topic.id;
    summary.dataset.action = "topic";
    summary.setAttribute("aria-current", selected ? "true" : "false");
    const marker = topic.unseen ? element("span", "unseen-dot") : null;
    if (marker) marker.title = "未读话题";
    const pin = topic.pinned || topic.pinned_globally ? element("span", "row-pin", "置顶") : null;
    if (pin) pin.title = "置顶，不表示未读";
    const title = add(element("span", "row-title"), marker, pin, element("span", "", topic.title));
    const category = state.categories.get(topic.category_id);
    const parentCategory = category?.parent_category_id != null ? state.categories.get(category.parent_category_id) : null;
    const accessLevel = topicAccessLevel(topic);
    const categoryDisplay = topicCategoryDisplay(category, parentCategory, accessLevel);
    const chips = add(
      element("span", "chips"),
      categoryPill(category, false, categoryDisplay.label ? { label: categoryDisplay.label } : undefined),
      categoryDisplay.showBadge ? topicLevelBadge(accessLevel) : null,
      ...(topic.tags || []).slice(0, 3).map(tag => tagPill(tag, false))
    );
    const author = topic.author;
    const person = add(element("span", "person"), avatar(author, 18, { interactive: true, nested: true }),
      element("span", "", author?.username || "原站用户"),
      Number.isInteger(author?.trust_level) ? element("small", "level", "L" + author.trust_level) : null);
    const created = topic.hit?.created_at || topic.last_posted_at || topic.created_at;
    const clock = date(created, true);
    clock.title = (topic.hit ? "搜索命中时间 " : "最后活动 ") + forum.dateLabel(created);
    const metrics = add(element("span", "metrics"), stat("comment", "回复", topicReplyCount(topic), true),
      stat("eye", "浏览量", topic.views, true), clock);
    summary.append(title, chips, add(element("span", "row-meta"), person, metrics));
    row.append(summary);
    return row;
  }

  function challengeTargetPath() {
    return state.selected ? forum.topicPath(state.detail?.data || state.selected) : "/latest";
  }

  function renderChallengeBanner() {
    if (!root) return;
    const banner = $("#challenge-banner");
    if (!banner || typeof banner.replaceChildren !== "function") return;
    const active = forum.requestQueue?.activeChallenge?.() || null;
    if (!active && !state.challengeCleared) {
      banner.hidden = true;
      banner.classList?.remove?.("cleared");
      banner.replaceChildren();
      return;
    }
    banner.hidden = false;
    banner.classList?.toggle?.("cleared", !active && !!state.challengeCleared);
    let message;
    if (active) {
      const label = active.requestSource || "原站请求";
      const statusLabel = active.status ? `，HTTP ${active.status}` : "";
      message = `原站触发 Cloudflare 人机验证（${label}${statusLabel}），已暂停自动请求。请在新标签页完成验证后返回重试。`;
    } else {
      message = "检测到原站页面已恢复访问，请点击「继续重试」恢复阅读。";
    }
    const actions = add(element("div", "challenge-actions"),
      anchor("前往原站验证", challengeTargetPath(), "secondary-button", "out"),
      button(active ? "已完成验证，重试" : "继续重试", "challenge-retry", { className: "new-topic", symbol: "refresh" }),
      button("刷新本页", "reload-page", { className: "text-button" }));
    banner.replaceChildren(element("span", "challenge-message", message), actions);
  }

  function clearChallengeBeforeRetry() {
    state.challengeCleared = false;
    forum.requestQueue?.clearChallenge?.();
    renderChallengeBanner();
  }

  function retryAfterChallenge() {
    clearChallengeBeforeRetry();
    if (state.topicError && state.selected && !state.detail) selectTopic(state.selected);
    else if (state.listError) {
      if (state.next && state.rows.length) {
        listPager?.resume();
        loadList(true).catch(() => {});
      } else loadList(false, true).catch(() => {});
    } else if (state.detail?.moreError) {
      replyPager?.resume();
      loadReplies().catch(() => {});
    } else {
      notify("已解除验证暂停，请重新执行刚才的操作。");
    }
  }

  function maybeClearChallengeFromLoadedPage() {
    if (pageClearedChallenge) return;
    if (!document.getElementById("main-outlet")) return;
    if (!document.querySelector?.(".d-header") && !document.getElementById("data-preloaded")) return;
    pageClearedChallenge = true;
    const active = forum.requestQueue?.activeChallenge?.();
    if (active && pageLoadedAt >= active.detectedAt) forum.requestQueue?.clearChallenge?.();
  }

  function status(message, action, label = "重试") {
    return add(element("div", "status"), element("p", "", message), action && button(label, action, { className: "secondary-button" }));
  }

  function recoveryMessage(message, retryAt) {
    if (!retryAt) return message;
    const reason = String(message).replace(/(?:，已暂停请求)?[，；]?请\s*\d+\s*秒后重试[。.]?$/, "");
    const seconds = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
    return `${reason} · ${seconds ? `${seconds} 秒后可重试` : "等待已结束，可手动重试"}`;
  }

  function renderListFooter() {
    const footer = $("#list-footer");
    footer.replaceChildren();
    const remaining = Math.max(0, (state.listRetryAt || 0) - Date.now());
    if (state.listError) {
      if (state.listChallenge) {
        const retryAction = state.next && state.rows.length ? "more-topics" : "refresh";
        footer.append(add(status(state.listError), add(element("div", "status-actions"),
          anchor("前往原站验证", challengeTargetPath(), "secondary-button", "out"),
          button("已完成验证，重试", retryAction, { className: "new-topic", symbol: "refresh" }))));
      } else if (privateModes.has(state.view) && state.user === null) {
        footer.append(add(status("登录后即可查看这个列表。"), anchor("前往 Linux.do 登录", "/login", "secondary-button", "out")));
      } else {
        const error = status(recoveryMessage(state.listError, state.listRetryAt),
          state.next && state.rows.length ? "more-topics" : "refresh");
        error.querySelector("button").disabled = remaining > 0;
        footer.append(error);
      }
    } else if (state.listBusy) footer.append(status("正在加载话题…"));
    else if (!state.rows.length) {
      const message = state.view === "search" ? "原站未找到匹配的话题。" :
        state.view === "following" ? "你关注或跟踪的话题会显示在这里。" :
        state.view === "bookmarks" ? "收藏的话题会显示在这里。" : "这个列表暂时没有话题。";
      footer.append(status(message));
    } else if (state.next) footer.append(add(element("span", "", state.listPaging?.status === "paused"
      ? "连续分页没有新增可见内容，已暂停自动加载，可手动继续。" : "接近底部按需加载，每次滚动至多一页"),
      button("加载更多", "more-topics", { className: "secondary-button", symbol: "down" })));
    else footer.append(element("span", "", "已加载全部话题"));
    scheduleRecovery();
  }

  // A countdown only updates an error footer; it never starts another request.
  function scheduleRecovery() {
    clearTimeout(recoveryTimer);
    if (!state.onScreen || !((state.listError && state.listRetryAt > Date.now()) ||
        (state.topicError && state.topicRetryAt > Date.now()) ||
        (state.detail?.moreError && state.detail.retryAt > Date.now()))) return;
    recoveryTimer = setTimeout(() => {
      if (state.listError) renderListFooter();
      if (state.topicError && !state.detail) renderReading();
      if (state.detail?.moreError) renderReplyFooter();
      scheduleRecovery();
    }, 1000);
  }

  function renderList() {
    const rows = $("#rows");
    const scroll = $("#list-scroll");
    const position = scroll.scrollTop;
    const focusedTopic = root.activeElement?.matches('.topic-select') && root.activeElement.dataset.value;
    rows.replaceChildren(...state.rows.map(topicRow));
    renderListFooter();
    scroll.scrollTop = position;
    listPager?.captureScrollPosition();
    if (focusedTopic) $(`.topic-select[data-value="${focusedTopic}"]`)?.focus({ preventScroll: true });
    updateSteps();
    listPager?.check();
  }

  async function loadList(append = false, keepTopic = false, { background = false, usePreloaded = false } = {}) {
    if (append && (!state.next || state.listBusy || state.listRetryAt > Date.now())) return;
    if (append && !background) listPager?.consumeAutoBudget();
    const previousCount = append ? state.rows.length : 0;
    const path = append ? state.next : state.initialFeedPath || forum.feedPath(state.view, state.category, state.tag, state.query, state.categories);
    if (!append && usePreloaded) {
      const cached = preloadedFeed(path);
      if (cached) {
        listRequest?.abort();
        state.listGeneration++;
        listPager?.reset();
        state.listBusy = false;
        state.listError = null;
        state.listChallenge = false;
        state.listRetryAt = 0;
        if (!keepTopic) {
          $("#list-scroll").scrollTop = 0;
          clearTopic();
        }
        const unique = new Map();
        for (const row of cached.rows) unique.set(row.id, row);
        state.rows = [...unique.values()];
        state.next = cached.next;
        rememberTags(cached.tags);
        state.challengeCleared = false;
        renderChallengeBanner();
        renderList();
        return { progress: state.rows.length > previousCount };
      }
    }
    if (!append) {
      state.listGeneration++;
      listPager?.reset();
    }
    listRequest?.abort();
    const controller = new AbortController();
    listRequest = controller;
    state.listBusy = true;
    state.listError = null;
    state.listChallenge = false;
    state.listRetryAt = 0;
    if (!append && !keepTopic) {
      state.rows = [];
      state.next = null;
      $("#list-scroll").scrollTop = 0;
      clearTopic();
    }
    if (append) renderListFooter();
    else renderList();
    let updated = false;
    try {
      if (privateModes.has(state.view) && state.user === null) throw new Error("请先登录 Linux.do。");
      const data = await forum.feed(path, controller.signal, { background });
      if (controller.signal.aborted) return;
      const unique = new Map((append ? state.rows : []).map(row => [row.id, row]));
      for (const row of data.rows) unique.set(row.id, row);
      state.rows = [...unique.values()];
      state.next = data.next;
      rememberTags(data.tags);
      state.challengeCleared = false;
      renderChallengeBanner();
      updated = true;
      return { progress: state.rows.length > previousCount };
    } catch (error) {
      if (!controller.signal.aborted) {
        state.listError = error.message;
        state.listChallenge = !!error.challenge;
        state.listRetryAt = error.challenge ? 0 : (error.retryAt || Date.now() + (error.retryAfter || 0));
        renderChallengeBanner();
      }
      throw error;
    } finally {
      if (!controller.signal.aborted) {
        state.listBusy = false;
        if (!append || updated) renderList();
        else {
          renderListFooter();
          listPager?.check();
        }
      }
    }
  }

  function switchFeed(view, category = null, tag = null, query = "") {
    Object.assign(state, { view, category, tag, query, initialFeedPath: null });
    closeMenu();
    renderFilters();
    loadList().catch(() => {});
  }

  function clearTopic() {
    hideQuoteBar();
    clearInteractionTimers();
    userCardRequest?.abort();
    userCardRequest = null;
    if (state.openMenu?.name === "user-card") closeMenu();
    imagePreview?.close({ restoreFocus: false });
    polls?.destroy();
    polls = null;
    if (state.detail) nativeClient?.cancelReply?.(state.detail.data.id);
    topicRequest?.abort();
    forum.setReferrer?.(null);
    state.selected = null;
    state.topicBusy = false;
    state.detail = null;
    resetReplyPager(null);
    $(".shell").dataset.reading = "false";
    renderReading();
  }

  function updateSteps() {
    const index = state.rows.findIndex(row => row.id === state.selected?.id);
    $('[data-action="step"][data-value="-1"]').disabled = index <= 0;
    $('[data-action="step"][data-value="1"]').disabled = index < 0 || index >= state.rows.length - 1;
  }

  function openTopicInView() {
    $(".shell").dataset.reading = "true";
  }

  async function selectTopic(topic, activate = true, initialFloor, { force = false } = {}) {
    if (activate) openTopicInView();
    closeMenu();
    if (state.selected?.id === topic.id && (state.topicBusy || (!force && state.detail))) return;
    hideQuoteBar();
    clearInteractionTimers();
    imagePreview?.close({ restoreFocus: false });
    polls?.destroy();
    polls = null;
    if (state.detail) nativeClient?.cancelReply?.(state.detail.data.id);
    topicRequest?.abort();
    forum.setReferrer?.(null);
    const controller = new AbortController();
    topicRequest = controller;
    state.selected = topic;
    state.topicBusy = true;
    state.detail = null;
    resetReplyPager(null);
    state.topicError = null;
    state.topicChallenge = false;
    state.topicRetryAt = 0;
    renderList();
    $("#read-scroll").scrollTop = 0;
    renderReading();

    try {
      const data = await forum.request(`/t/${Number(topic.id)}.json`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!data.post_stream?.posts?.length) throw new Error("原站未返回可阅读的楼层。");
      const posts = new Map(data.post_stream.posts.map(post => [post.id, post]));
      const stream = data.post_stream.stream || [...posts.keys()];
      const sort = initialReplySort(topic.readerPath, data.id ?? topic.id);
      const needsLatestPage = sort === "newest" && !(initialFloor > 1) && stream.some(id => !posts.has(id));
      state.detail = { data, stream, posts, attempted: new Set(posts.keys()), collapsed: new Set(), expandedLinks: new Set(),
        loadingFloors: new Set(), attemptedFloors: new Set(), unavailableFloors: new Set(), parentHydrationBusy: false,
        controller, pendingFloor: initialFloor || null, moreBusy: false, sort, sortLoadPending: needsLatestPage, retryAt: 0 };
      forum.setReferrer?.(topicReferrer(state.detail));
      resetReplyPager(state.detail);
      rememberTags(data.tags);
      state.challengeCleared = false;
      renderChallengeBanner();
      renderReading();
      if (initialFloor && initialFloor > 1) focusPost(initialFloor, false);
      else if (needsLatestPage) maybeLoadSortedPage();
      else if (missingParentFloors(state.detail).length) void hydrateMissingParents(state.detail).catch(() => {});
    } catch (error) {
      if (controller.signal.aborted) return;
      state.topicError = error.message;
      state.topicChallenge = !!error.challenge;
      state.topicRetryAt = error.challenge ? 0 : (Number.isFinite(error.retryAt) ? error.retryAt : 0);
      renderReading();
      renderChallengeBanner();
      scheduleRecovery();
    } finally {
      if (topicRequest === controller) state.topicBusy = false;
    }
  }

  function getNativeClient() {
    if (!nativeClient) {
      if (!globalThis.LDLive) throw new Error("请重新加载扩展并刷新首页，以启用原版回复功能。");
      nativeClient = new globalThis.LDLive.NativeClient();
    }
    return nativeClient;
  }

  function refreshReadingView() {
    const viewport = $("#read-scroll");
    const top = viewport.getBoundingClientRect().top;
    const visible = [...root.querySelectorAll("[data-post-number]")].find(node => node.getBoundingClientRect().bottom > top);
    const floor = visible?.dataset.postNumber;
    const offset = visible?.getBoundingClientRect().top;
    const position = viewport.scrollTop;
    renderReading();
    const replacement = floor && $(`[data-post-number="${floor}"]`);
    if (replacement) viewport.scrollTop += replacement.getBoundingClientRect().top - offset;
    else viewport.scrollTop = position;
    replyPager?.captureScrollPosition();
  }

  function canReply(detail) {
    if (!state.user) return true; // The native login dialog handles guests.
    const allowed = detail.data.details?.can_create_post;
    if (typeof allowed === "boolean") return allowed;
    if (detail.data.archived) return false;
    return !detail.data.closed || !!(state.user.staff || state.user.admin || state.user.moderator);
  }

  function replyButton(detail, post, label = "回复") {
    const control = button(state.user === null ? "登录后回复" : label, "reply", {
      className: "reply-button", value: post?.post_number || 0, symbol: "reply"
    });
    control.disabled = !!detail.replyBusy || !canReply(detail);
    control.setAttribute("aria-label", post ? `回复 #${post.post_number}` : "回复主题");
    if (!canReply(detail)) control.title = "原站当前不允许回复此话题。";
    return control;
  }

  const quoteMaxLength = 16000;
  const quoteBlockTags = new Set(["P", "DIV", "BLOCKQUOTE", "ASIDE", "PRE", "H1", "H2", "H3", "H4", "H5", "H6", "LI", "TR", "DT", "DD", "FIGCAPTION", "SUMMARY"]);

  function getSelectionRange() {
    if (!root) return null;
    let range = null;
    try {
      const shadowSelection = typeof root.getSelection === "function" ? root.getSelection() : null;
      if (shadowSelection?.rangeCount > 0) range = shadowSelection.getRangeAt(0);
    } catch {}
    if (!range) {
      try {
        const winSelection = typeof window.getSelection === "function" ? window.getSelection() : null;
        if (typeof winSelection?.getComposedRanges === "function") {
          const composed = winSelection.getComposedRanges({ shadowRoots: [root] });
          if (composed?.length) {
            const item = composed[0];
            if (typeof document.createRange === "function") {
              const built = document.createRange();
              built.setStart(item.startContainer, item.startOffset);
              built.setEnd(item.endContainer, item.endOffset);
              range = built;
            } else {
              range = item;
            }
          }
        }
        if (!range && winSelection?.rangeCount > 0) range = winSelection.getRangeAt(0);
      } catch {}
    }
    if (!range || range.collapsed) return null;
    const startNode = range.startContainer;
    const endNode = range.endContainer;
    if (!startNode || !endNode || !root.contains(startNode) || !root.contains(endNode)) return null;
    return range;
  }

  function clearReaderSelection() {
    try { root?.getSelection?.()?.removeAllRanges?.(); } catch {}
    try { window.getSelection?.()?.removeAllRanges?.(); } catch {}
  }

  function elementOf(node) {
    if (!node) return null;
    return node.nodeType === 1 || typeof node.closest === "function" ? node : node.parentNode || null;
  }

  function extractNodeQuoteText(container) {
    const parts = [];
    const appendBreak = (count = 1) => {
      if (!parts.length) return;
      const tail = parts.slice(-2).join("");
      const trailing = tail.endsWith("\n\n") ? 2 : tail.endsWith("\n") ? 1 : 0;
      if (trailing < count) parts.push("\n".repeat(count - trailing));
    };
    const walk = (node, inPre = false) => {
      if (!node) return;
      if (typeof node === "string") { parts.push(node); return; }
      if (node.nodeType === 3) {
        parts.push(inPre ? node.textContent : node.textContent.replace(/[ \t\r\n]+/g, " "));
        return;
      }
      const tag = node.tagName;
      if (!tag) {
        for (const child of node.childNodes || []) walk(child, inPre);
        return;
      }
      if (node.classList?.contains("ld-quote-title") || node.classList?.contains("ld-poll")) return;
      if (tag === "BR") { parts.push("\n"); return; }
      if (tag === "IMG") {
        if (node.classList?.contains("emoji") && node.alt) parts.push(node.alt);
        return;
      }
      if (tag === "HR") {
        appendBreak(2);
        parts.push("---\n\n");
        return;
      }
      const nextPre = inPre || tag === "PRE";
      const isBlock = quoteBlockTags.has(tag);
      const breakLines = tag === "LI" || tag === "TR" ? 1 : 2;
      if (isBlock) appendBreak(breakLines);
      for (const child of node.childNodes || []) walk(child, nextPre);
      if (isBlock) appendBreak(breakLines);
    };
    walk(container, false);
    return parts.join("").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  function extractQuoteText(range) {
    if (!range) return "";
    if (typeof range.cloneContents === "function") {
      try {
        const fragment = range.cloneContents();
        const text = extractNodeQuoteText(fragment);
        if (text) return text;
      } catch {}
    }
    return typeof range.toString === "function" ? range.toString().replace(/\r\n?/g, "\n").trim() : "";
  }

  function resolveSelectionQuote(range) {
    const detail = state.detail;
    if (!range || !state.onScreen || !detail || imagePreview?.isOpen?.()) return null;
    const startEl = elementOf(range.startContainer);
    const endEl = elementOf(range.endContainer);
    const startContent = startEl?.closest?.(".post-content");
    const endContent = endEl?.closest?.(".post-content");
    if (!startContent || startContent !== endContent) return null;
    if (startContent.classList?.contains("post-placeholder")) return null;
    if (startEl?.closest?.(".ld-poll, .ld-quote-title") || endEl?.closest?.(".ld-poll, .ld-quote-title")) return null;
    const article = startContent.closest("[data-post-number]");
    const floor = Number(article?.dataset?.postNumber);
    const post = postByFloor(floor);
    if (!post || globalThis.LDDiscussion.postState(post) !== "available" || !validUsername(post.username)) return null;
    const text = extractQuoteText(range);
    if (!text || text.length > quoteMaxLength) return null;
    const quote = { text };
    const startNested = startEl?.closest?.("aside.ld-quote");
    const endNested = endEl?.closest?.("aside.ld-quote");
    if (startNested && startNested === endNested && startContent.contains(startNested)) {
      const nestedUsername = validUsername(startNested.dataset?.ldQuoteUsername);
      const nestedPost = Number(startNested.dataset?.ldQuotePost);
      const nestedTopic = Number(startNested.dataset?.ldQuoteTopic);
      if (nestedUsername) quote.username = nestedUsername;
      if (Number.isSafeInteger(nestedPost) && nestedPost > 0) quote.post = nestedPost;
      if (Number.isSafeInteger(nestedTopic) && nestedTopic > 0) quote.topic = nestedTopic;
    } else {
      const fullText = extractNodeQuoteText(startContent);
      if (fullText && fullText === text) quote.full = true;
    }
    return { floor, post, quote, range };
  }

  function formatQuoteMarkdown(post, quote) {
    const author = validUsername(quote.username) || validUsername(post.username) || "";
    const postNumber = Number.isSafeInteger(quote.post) && quote.post > 0 ? quote.post : post.post_number;
    const topicId = Number.isSafeInteger(quote.topic) && quote.topic > 0 ? quote.topic : (post.topic_id || state.detail?.data?.id);
    const params = [author, `post:${postNumber}`, `topic:${topicId}`];
    if (quote.full) params.push("full:true");
    return `[quote="${params.join(", ")}"]\n${quote.text}\n[/quote]\n\n`;
  }

  async function copyText(text) {
    if (!text) return false;
    try {
      if (typeof navigator?.clipboard?.writeText === "function") {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {}
    try {
      if (typeof document.createElement !== "function" || !document.body) return false;
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.append(area);
      area.select();
      const copied = typeof document.execCommand === "function" && document.execCommand("copy");
      area.remove();
      return !!copied;
    } catch {
      return false;
    }
  }

  function hideQuoteBar() {
    clearTimeout(quoteUpdateTimer);
    quoteUpdateTimer = null;
    activeQuote = null;
    if (!root) return;
    const bar = $("#quote-bar");
    if (!bar) return;
    bar.hidden = true;
    bar.replaceChildren?.();
  }

  function positionQuoteBar(bar, range) {
    const rect = range.getBoundingClientRect?.() || range.getClientRects?.()?.[0];
    if (!rect || (!rect.width && !rect.height)) return false;
    const viewport = $("#read-scroll");
    const bounds = viewport?.getBoundingClientRect?.();
    if (bounds && (rect.bottom < bounds.top || rect.top > bounds.bottom)) return false;
    const width = bar.offsetWidth || 160;
    const height = bar.offsetHeight || 34;
    const center = rect.left + rect.width / 2;
    const left = Math.max(12, Math.min(center - width / 2, innerWidth - width - 12));
    const minTop = Math.max(12, bounds ? bounds.top + 8 : 12);
    const aboveTop = rect.top - height - 8;
    const top = aboveTop >= minTop ? aboveTop : Math.min(rect.bottom + 8, innerHeight - height - 12);
    bar.style.left = `${Math.round(left)}px`;
    bar.style.top = `${Math.round(Math.max(minTop, top))}px`;
    return true;
  }

  function renderQuoteBar(resolved) {
    const bar = $("#quote-bar");
    if (!bar || !resolved) { hideQuoteBar(); return; }
    activeQuote = resolved;
    const buttons = [];
    if (canReply(state.detail)) {
      const quoteReply = button("引用", "quote-reply", { className: "quote-bar-button", symbol: "comment" });
      quoteReply.disabled = !!state.detail.replyBusy;
      quoteReply.title = "引用选中内容回复（快捷键 Q）";
      buttons.push(quoteReply);
    }
    const copyButton = button("复制引用", "quote-copy", { className: "quote-bar-button quote-copy-button" });
    copyButton.title = "复制 Discourse 引用格式";
    buttons.push(copyButton);
    bar.replaceChildren(...buttons);
    bar.hidden = false;
    if (!positionQuoteBar(bar, resolved.range)) hideQuoteBar();
  }

  function updateQuoteBar() {
    if (!state.onScreen || !state.detail || imagePreview?.isOpen?.()) {
      hideQuoteBar();
      return;
    }
    const resolved = resolveSelectionQuote(getSelectionRange());
    if (!resolved) hideQuoteBar();
    else renderQuoteBar(resolved);
  }

  function scheduleQuoteUpdate() {
    clearTimeout(quoteUpdateTimer);
    quoteUpdateTimer = setTimeout(() => {
      quoteUpdateTimer = null;
      if (!selectingText) updateQuoteBar();
    }, 30);
  }

  async function replyTo(floor, quote = null) {
    const detail = state.detail;
    if (!detail || detail.replyBusy || !canReply(detail) || !state.onScreen || !navigation.readerRoute(location.pathname)) return;
    const post = floor > 0 ? [...detail.posts.values()].find(value => value.post_number === floor) : null;
    if (floor > 0 && (!post || globalThis.LDDiscussion.postState(post) !== "available")) return;
    if (quote && (!post || !validUsername(post.username))) return;
    if (forum.requestQueue.cooldown()) {
      const error = forum.requestQueue.busyError();
      notify(error.message);
      return;
    }
    if (forum.requestQueue?.activeChallenge?.()) {
      const error = forum.requestQueue.challengeError();
      renderChallengeBanner();
      notify(error.message);
      return;
    }
    detail.replyBusy = true;
    for (const control of root.querySelectorAll('[data-action="reply"], [data-action="quote-reply"]')) control.disabled = true;
    try {
      const { data } = detail;
      const topic = Object.fromEntries(["id", "title", "fancy_title", "slug", "category_id", "closed", "archived", "archetype", "draft_key", "draft_sequence", "posts_count", "highest_post_number"]
        .map(key => [key, data[key]]));
      topic.details = { can_create_post: data.details?.can_create_post };
      const stream = Array.isArray(detail.stream) ? detail.stream.filter(id => Number.isSafeInteger(id) && id > 0) : [];
      if (stream.length) topic.post_stream = { stream, posts: [] };
      const target = post && Object.fromEntries(["id", "post_number", "topic_id", "user_id", "post_type", "username", "display_username", "name", "avatar_template"].map(key => [key, post[key]]));
      const client = getNativeClient();
      const result = quote ? await client.reply(topic, target, quote) : await client.reply(topic, target);
      if (result?.opened === false && !result.login && state.detail === detail) notify("原站编辑器尚未打开，请重试或在原站回复。");
    } catch (error) {
      if (error.challenge) {
        forum.requestQueue?.noteChallenge?.({ source: error.requestSource === "composer" ? "composer" : "draft", status: error.status });
        renderChallengeBanner();
      } else if (error.status === 429 || [502, 503, 504].includes(error.status) && (error.retryAfter != null || error.retryAt != null)) {
        const delay = Number.isFinite(error.retryAt) ? Math.max(0, error.retryAt - Date.now())
          : Number.isFinite(error.retryAfter) ? Math.max(0, error.retryAfter) : 5000;
        forum.requestQueue.defer(delay, { source: error.requestSource === "composer" ? "composer" : "draft", status: error.status });
        scheduleRecovery();
      }
      if (error.name !== "AbortError" && state.detail === detail && state.onScreen) notify(error.message);
    } finally {
      detail.replyBusy = false;
      if (state.detail === detail && state.onScreen) {
        for (const control of root.querySelectorAll('[data-action="reply"], [data-action="quote-reply"]')) control.disabled = !canReply(detail);
        sizeReader();
      }
    }
  }

  function replyPerson(post, op, showLevel = true) {
    const postState = globalThis.LDDiscussion.postState(post);
    if (postState !== "available") {
      const label = postState === "deleted" ? "[已删除]" : post?.placeholder === "missing-parent" ? "[未加载或不可用]" : "[内容暂不可用]";
      return add(element("span", "post-author unavailable-author"), element("strong", "author-name", label));
    }
    const label = post.display_username || post.username || "原站用户";
    const name = post.username
      ? anchor(label, "/u/" + encodeURIComponent(post.username), "author-name")
      : element("strong", "author-name", label);
    return add(element("span", "post-author"), avatar(post, op ? 36 : 24, { interactive: true }), name,
      op ? element("small", "op-badge", "楼主") : null,
      showLevel && Number.isInteger(post.trust_level) ? element("small", "level", "L" + post.trust_level) : null);
  }

  function getPolls() {
    if (!polls && globalThis.LDPolls) polls = globalThis.LDPolls.create({
      forum, document,
      getContext: () => ({ detail: state.detail, user: state.user, onScreen: state.onScreen }),
      onChange: () => { if (state.detail && state.onScreen) refreshReadingView(); },
      onError: error => {
        if (error?.challenge || forum.requestQueue?.activeChallenge?.()) {
          renderChallengeBanner();
        }
        notify(error.message);
        scheduleRecovery();
      }
    });
    return polls;
  }

  function postContent(post) {
    const node = element("div", "post-content");
    const postState = globalThis.LDDiscussion.postState(post);
    if (postState === "deleted") {
      node.classList.add("post-placeholder", "deleted-content");
      node.textContent = "[此楼层已删除]";
    } else if (postState === "unavailable") {
      node.classList.add("post-placeholder", "unavailable-content");
      node.textContent = post?.placeholder === "missing-parent"
        ? "此父楼层未加载或不可用，无法判断是否已删除；已加载的子回复仍显示在下方。"
        : "此楼层内容暂不可用。";
    } else if (post?.cooked) {
      const widgets = getPolls()?.render(post) || [];
      const remaining = new Map(widgets.map(widget => [widget.dataset.pollName, widget]));
      node.append(forum.cooked(post.cooked, { renderPoll: name => {
        const widget = remaining.get(name);
        if (widget) remaining.delete(name);
        if (widget || !globalThis.LDPolls) return widget;
        return add(element("section", "ld-poll"), element("p", "poll-notice", "原站未返回此投票的数据，请到原站查看和参与。"),
          anchor("打开原站投票", forum.topicPath(state.detail.data, post.post_number), "poll-original-link"));
      } }));
      // Metadata may precede a recooked body; don't lose a serialized poll solely
      // because its static placeholder is absent from cooked HTML.
      node.append(...remaining.values());
    } else {
      const widgets = getPolls()?.render(post) || [];
      if (widgets.length) node.append(...widgets);
      else node.textContent = "此楼层暂无可显示的内容。";
    }
    return node;
  }

  function renderReading() {
    const toolbar = $("#reading-actions");
    const content = $("#reading");
    toolbar.replaceChildren();
    content.replaceChildren();
    updateSteps();
    if (!state.selected) {
      content.append(add(element("div", "reading-empty"), icon("list"), element("p", "", "从左侧选择一篇话题")));
      return;
    }
    const { selected, detail } = state;
    toolbar.append(anchor("在 Linux.do 打开", forum.topicPath(detail?.data || selected), "original", "out"));
    if (selected.hit?.post_number > 1) toolbar.prepend(anchor("查看命中楼层", forum.topicPath(selected, selected.hit.post_number), "original", "search"));
    if (!detail) {
      if (state.topicError && state.topicChallenge) {
        content.append(add(status(state.topicError), add(element("div", "status-actions"),
          anchor("前往原站验证", challengeTargetPath(), "secondary-button", "out"),
          button("已完成验证，重试", "retry-topic", { className: "new-topic", symbol: "refresh" }))));
      } else {
        const message = state.topicError ? status(recoveryMessage(state.topicError, state.topicRetryAt), "retry-topic") : status("正在读取话题…");
        if (state.topicError) message.querySelector("button").disabled = state.topicRetryAt > Date.now();
        content.append(message);
      }
      return;
    }

    const { data, posts } = detail;
    const bookmark = topicBookmark(data);
    const readingBookmark = button(bookmark ? "取消主题收藏" : "收藏主题", "bookmark", {
      className: "quiet-icon" + (bookmark ? " marked" : ""), symbol: "bookmark", iconOnly: true
    });
    readingBookmark.disabled = !!detail.bookmarkBusy;
    readingBookmark.setAttribute("aria-pressed", String(!!bookmark));
    const level = levels.get(data.details?.notification_level) || "常规";
    const refreshTopic = button("刷新话题", "refresh-topic", { className: "quiet-icon", symbol: "refresh", iconOnly: true });
    toolbar.prepend(refreshTopic, readingBookmark, button(level, "menu", { className: "level-button menu-toggle", symbol: "bell", value: "notification" }),
      replyButton(detail, null, "回复主题"));

    const op = [...posts.values()].find(post => post.post_number === 1);
    const category = state.categories.get(data.category_id);
    const breadcrumb = add(element("div", "breadcrumb"), categoryPill(category),
      data.closed ? element("span", "tag", "已关闭") : null);
    const header = element("header", "article-header");
    if (breadcrumb.childNodes.length) header.append(breadcrumb);
    header.append(element("h2", "article-title", data.title || selected.title));
    if (op) {
      header.append(add(element("div", "article-meta"), replyPerson(op, true), date(op.created_at)));
    } else header.append(date(data.created_at));
    const tags = (data.tags || []).slice(0, 12);
    if (tags.length) header.append(add(element("div", "chips article-tags"), ...tags.map(tag => tagPill(tag))));
    const mainPost = add(element("article", "op-content"), postContent(op));
    if (op) {
      mainPost.dataset.postNumber = op.post_number;
      mainPost.append(...postExtras(op), postControls(detail, op));
    }
    content.append(header, topicMetrics(detail), mainPost);
    if (detail.pendingFloor && ![...detail.posts.values()].some(post => post.post_number === detail.pendingFloor)) {
      content.append(anchor(`在原站查看 #${detail.pendingFloor}`, forum.topicPath(data, detail.pendingFloor), "secondary-button", "out"));
    }
    const replies = element("section", "replies");
    replies.id = "reply-section";
    content.append(replies);
    renderReplies();
  }

  // An explicit order change keeps the viewport, not the old floor's location.
  // Latest also reads one page from the stream's tail, even far from the footer.
  function changeReplySort(value) {
    const detail = state.detail;
    if (!detail || !["oldest", "newest", "top"].includes(value) || detail.sort === value) return;
    detail.sort = value;
    saveTopicSort(detail.data.id, value);
    detail.sortGeneration = (detail.sortGeneration || 0) + 1;
    detail.sortLoadPending = value === "newest" && pendingPostIds(detail).length > 0;
    if (value === "newest" && detail.retryAt <= Date.now()) detail.moreError = null;
    replyPager?.reset();
    replyPager?.consumeAutoBudget();
    renderReplies({ preservePosition: true });
    $("#reply-sort")?.focus({ preventScroll: true });
    maybeLoadSortedPage();
  }

  function maybeLoadSortedPage() {
    const detail = state.detail;
    if (!detail?.sortLoadPending || detail.sort !== "newest" || !state.onScreen ||
        detail.moreBusy || detail.moreError || detail.retryAt > Date.now() || detail.controller.signal.aborted) return;
    detail.sortLoadPending = false;
    if (!pendingPostIds(detail).length) return;
    void loadReplies({ preservePosition: true }).catch(() => {});
  }

  function renderReplies({ preservePosition = false } = {}) {
    const detail = state.detail;
    const section = $("#reply-section");
    if (!detail || !section) return;
    const { posts, data, collapsed, attempted, stream } = detail;
    const discussion = globalThis.LDDiscussion;
    const viewport = $("#read-scroll");
    const position = viewport.scrollTop;
    const keepPosition = preservePosition || !!detail.sortLoading ||
      detail.renderedSort != null && detail.renderedSort !== detail.sort;
    detail.renderedSort = detail.sort;
    const bounds = viewport.getBoundingClientRect();
    const visible = [...section.querySelectorAll(".reply-card")].find(node => {
      const rect = node.getBoundingClientRect();
      return rect.bottom > bounds.top && rect.top < bounds.bottom;
    });
    const anchorFloor = visible?.dataset.replyFloor;
    const anchorTop = visible?.getBoundingClientRect().top;
    const restoreSortFocus = root.activeElement?.id === "reply-sort";
    const byNumber = new Map([...posts.values()].map(post => [post.post_number, post]));
    const total = topicReplyCount(data, state.selected);
    const loaded = [...posts.values()].filter(post => post.post_number > 1).length;
    const heading = add(element("div", "replies-heading"),
      add(element("div", "reply-title"), icon("tree"), element("h3", "", "树状讨论"), element("span", "reply-count", total ?? "—")));
    const tools = element("div", "reply-tools");
    const sortLabel = element("label", "reply-sort-label", "排序");
    sortLabel.htmlFor = "reply-sort";
    const sortSelect = element("select", "reply-sort");
    sortSelect.id = "reply-sort";
    sortSelect.setAttribute("aria-describedby", "reply-sort-note");
    for (const [value, label] of [["oldest", "最早"], ["newest", "最新"], ["top", "最多点赞"]]) {
      const option = element("option", "", label);
      option.value = value;
      sortSelect.append(option);
    }
    sortSelect.value = ["oldest", "newest", "top"].includes(detail.sort) ? detail.sort : "oldest";
    tools.append(sortLabel, sortSelect);
    heading.append(tools);
    const sortNote = element("p", "reply-sort-note", detail.sort === "newest"
      ? "优先读取最新回复；各分支的同级回复分别按最新排序。"
      : detail.sort === "top" ? "点赞排序仅基于已加载回复；各分支的同级回复分别排序。"
      : "从最早的未加载回复继续读取；各分支的同级回复分别排序。");
    sortNote.id = "reply-sort-note";
    section.replaceChildren(heading, sortNote);
    if (!loaded && total === 0) section.append(status("还没有回复。"));
    else if (!loaded && total == null) section.append(status("回复总数暂不可用。"));
    const tree = element("ol", "tree");
    tree.setAttribute("aria-label", "按回复关系排列的楼层");
    const queue = [];
    for (const node of discussion.replyTree(posts.values(), sortSelect.value).reverse()) queue.push({ node, depth: 0, list: tree });
    while (queue.length) {
      const { node, depth, list } = queue.pop();
      const { post, children, state: postState } = node;
      const floor = post.post_number;
      const expanded = !collapsed.has(floor);
      const placeholder = post.placeholder === "missing-parent";
      const row = element("li", "tree-row" + (postState === "deleted" ? " deleted-row" : placeholder ? " unavailable-row" : ""));
      row.id = "reply-" + floor;
      const track = element("div", "tree-track");
      if (children.length) {
        const toggle = button(expanded ? "折叠分支" : "展开分支", "branch", {
          value: floor, iconOnly: true, symbol: expanded ? "minus" : "plus", className: "branch-toggle"
        });
        toggle.setAttribute("aria-expanded", String(expanded));
        toggle.setAttribute("aria-label", `${expanded ? "折叠" : "展开"} #${floor} 的回复分支`);
        track.append(toggle);
      } else track.append(element("span", "branch-dot"));
      const article = element("article", "reply-card");
      article.dataset.replyFloor = floor;
      if (!placeholder) article.dataset.postNumber = floor;
      const meta = add(element("div", "reply-meta"),
        post.created_at ? date(post.created_at, true) : null,
        anchor("#" + floor, forum.topicPath(data, floor), "floor"));
      if (depth > 3) meta.prepend(element("span", "depth-label", `层级 ${depth + 1}`));
      const head = add(element("div", "reply-header"), replyPerson(post, post.user_id != null && post.user_id === data.user_id), meta);
      article.append(head);
      if (post.reply_to_post_number > 1) {
        const related = byNumber.has(post.reply_to_post_number)
          ? button("回复 #" + post.reply_to_post_number, "jump", { className: "parent-ref", value: post.reply_to_post_number, symbol: "reply" })
          : anchor("回复 #" + post.reply_to_post_number, forum.topicPath(data, post.reply_to_post_number), "parent-ref", "reply");
        article.append(related);
      }
      article.append(postContent(post));
      if (postState === "available") {
        article.append(...postExtras(post), postControls(detail, post));
      }
      if (placeholder) {
        const loading = !!detail.loadingFloors?.has(floor);
        const actions = element("div", "placeholder-actions");
        if (!detail.unavailableFloors?.has(floor)) {
          const load = button(loading ? `正在加载 #${floor}…` : `加载 #${floor}`, "load-floor", {
            className: "parent-ref load-floor-button", value: floor, symbol: "refresh"
          });
          load.disabled = loading;
          actions.append(load);
        }
        actions.append(anchor(`在原站查看 #${floor}`, forum.topicPath(data, floor), "parent-ref", "out"));
        article.append(actions);
      }
      if (!expanded && children.length) article.append(button(`展开 ${children.length} 条直属回复`, "branch", {
        className: "collapsed-children", value: floor, symbol: "down"
      }));
      row.append(add(element("div", "tree-entry"), track, article));
      list.append(row);
      if (expanded && children.length) {
        const branch = element("ol", depth >= 2 ? "branch deep-branch" : "branch");
        row.append(branch);
        for (let i = children.length - 1; i >= 0; i--) queue.push({ node: children[i], depth: depth + 1, list: branch });
      }
    }
    if (loaded) section.append(tree);
    section.append(populateReplyFooter(element("div", "reply-footer"), detail));
    viewport.scrollTop = position;
    if (!keepPosition && anchorFloor) {
      const replacement = section.querySelector(`[data-reply-floor="${anchorFloor}"]`);
      if (replacement) viewport.scrollTop += replacement.getBoundingClientRect().top - anchorTop;
    }
    replyPager?.captureScrollPosition();
    if (restoreSortFocus) sortSelect.focus({ preventScroll: true });
    replyPager?.check();
  }

  function populateReplyFooter(footer, detail) {
    const total = topicReplyCount(detail.data, state.selected);
    const loaded = [...detail.posts.values()].filter(post => post.post_number > 1).length;
    const pending = pendingPostIds(detail).length > 0;
    const paused = detail.paging?.status === "paused";
    const retrySeconds = Math.max(0, Math.ceil(((detail.retryAt || 0) - Date.now()) / 1000));
    const children = [element("span", "", total == null
      ? `已载入 ${loaded} 条回复，总数暂不可用`
      : `已载入 ${loaded} / ${Math.max(total, loaded)} 条回复`)];
    if (paused) children.push(element("span", "paging-paused", "自动加载已暂停：未取得高度进展或遇到重复游标，可手动继续。"));
    else if (pending && !detail.moreError && !retrySeconds) children.push(element("span", "", "继续滚动或手动加载，每次至多一页"));
    if (pending || detail.moreError || paused || detail.moreBusy || retrySeconds) {
      if (detail.moreChallenge) children.push(anchor("前往原站验证", challengeTargetPath(), "secondary-button", "out"));
      const more = button(detail.moreBusy ? "正在加载…" : detail.moreChallenge ? "已完成验证，重试"
        : retrySeconds ? `${retrySeconds} 秒后重试` : detail.moreError ? "重试" : "手动加载更多",
        "more-posts", { className: detail.moreChallenge ? "new-topic" : "secondary-button", symbol: detail.moreChallenge ? "refresh" : "down" });
      more.disabled = !!detail.moreBusy || (!detail.moreChallenge && retrySeconds > 0);
      children.push(more);
    }
    if (detail.moreError) children.push(element("span", "error", detail.moreChallenge ? detail.moreError : recoveryMessage(detail.moreError, detail.retryAt)));
    footer.replaceChildren(...children);
    return footer;
  }

  function renderReplyFooter() {
    const detail = state.detail;
    const footer = $("#reply-section .reply-footer");
    if (!detail || !footer) return;
    const hadMoreFocus = root.activeElement?.dataset?.action === "more-posts" && footer.contains(root.activeElement);
    populateReplyFooter(footer, detail);
    if (hadMoreFocus) {
      const more = footer.querySelector('[data-action="more-posts"]');
      if (more && !more.disabled) more.focus({ preventScroll: true });
    }
    scheduleRecovery();
  }

  function pendingPostIds(detail) {
    const pending = detail.stream.filter(id => !detail.attempted.has(id));
    // The topic JSON stream is chronological. Reverse a copy, never its source:
    // a later oldest order still uses the original stream.
    return detail.sort === "newest" ? pending.reverse() : pending;
  }

  function resetReplyPager(detail) {
    replyPager?.destroy();
    replyPager = null;
    if (!detail) return;
    replyPager = new globalThis.LDScroll.Pager({
      viewport: $("#read-scroll"),
      autoLoadLimit: 1,
      canLoad: () => state.onScreen && state.detail === detail && !detail.moreBusy && !detail.moreError && pendingPostIds(detail).length > 0,
      getKey: () => `${detail.data.id}:${detail.sort}:${pendingPostIds(detail)[0]}`,
      getSentinel: () => $("#reply-section .reply-footer"),
      load: () => loadReplies({ background: true }),
      onStateChange: paging => {
        detail.paging = paging;
        // Only a safety pause needs another footer render; loading/error states
        // already render from loadReplies, preserving the current anchor.
        if (paging.status === "paused" && state.detail === detail) renderReplyFooter();
      }
    });
  }

  function missingParentFloors(detail) {
    if (!detail?.posts) return [];
    const loadedFloors = new Set();
    for (const post of detail.posts.values()) {
      if (Number.isSafeInteger(post?.post_number)) loadedFloors.add(post.post_number);
    }
    const missing = new Set();
    for (const post of detail.posts.values()) {
      const parent = post?.reply_to_post_number;
      if (Number.isSafeInteger(parent) && parent > 1 && parent < post.post_number && !loadedFloors.has(parent)) {
        missing.add(parent);
      }
    }
    return [...missing].sort((a, b) => a - b);
  }

  function resolveFloorPostId(detail, floor) {
    const stream = detail?.stream;
    if (!Array.isArray(stream) || !stream.length || !Number.isSafeInteger(floor) || floor < 1) return null;
    const highest = detail.data?.highest_post_number;
    if (Number.isSafeInteger(highest) && highest === stream.length && floor <= stream.length) {
      return stream[floor - 1];
    }
    const streamIndex = new Map();
    for (let i = 0; i < stream.length; i++) streamIndex.set(stream[i], i);
    const anchors = [];
    for (const post of detail.posts?.values() || []) {
      const index = streamIndex.get(post?.id);
      if (Number.isSafeInteger(post?.post_number) && Number.isSafeInteger(index)) {
        anchors.push({ floor: post.post_number, index });
      }
    }
    anchors.sort((a, b) => a.floor - b.floor);
    let low = null;
    let high = null;
    for (const anchorItem of anchors) {
      if (anchorItem.floor < floor) low = anchorItem;
      else if (anchorItem.floor > floor) { high = anchorItem; break; }
    }
    if (low && high && (high.floor - low.floor) === (high.index - low.index)) {
      return stream[low.index + (floor - low.floor)] ?? null;
    }
    return null;
  }

  async function hydrateMissingParents(detail) {
    if (!detail || detail.parentHydrationBusy || state.detail !== detail ||
        detail.controller?.signal?.aborted || !state.onScreen) return;
    if (forum.requestQueue?.cooldown?.() > 0 || forum.requestQueue?.activeChallenge?.()) return;
    const attemptedFloors = detail.attemptedFloors ||= new Set();
    const loadingFloors = detail.loadingFloors ||= new Set();
    const unavailableFloors = detail.unavailableFloors ||= new Set();
    const missing = missingParentFloors(detail).filter(floor => !attemptedFloors.has(floor) && !loadingFloors.has(floor));
    if (!missing.length) return;

    const resolvable = [];
    const unresolved = [];
    for (const floor of missing) {
      const id = resolveFloorPostId(detail, floor);
      if (id != null && !detail.posts.has(id) && !detail.attempted?.has(id)) resolvable.push({ floor, id });
      else if (id == null) unresolved.push(floor);
    }
    if (!resolvable.length && (!unresolved.length || typeof forum.postByNumber !== "function")) return;

    detail.parentHydrationBusy = true;
    let changed = false;
    try {
      if (resolvable.length) {
        const batch = resolvable.slice(0, Math.min(detail.data?.chunk_size || 20, 30));
        const batchIds = batch.map(item => item.id);
        for (const item of batch) loadingFloors.add(item.floor);
        try {
          const posts = await forum.postsPage(detail.data.id, batchIds, detail.controller.signal, { background: true, priority: 1 });
          if (detail.controller.signal.aborted || state.detail !== detail) return;
          for (const id of batchIds) detail.attempted?.add(id);
          for (const post of posts) {
            detail.posts.set(post.id, post);
            changed = true;
          }
          const loadedFloors = new Set([...detail.posts.values()].map(post => post.post_number));
          for (const item of batch) {
            attemptedFloors.add(item.floor);
            if (!loadedFloors.has(item.floor)) unavailableFloors.add(item.floor);
          }
        } catch (error) {
          if (error?.challenge) renderChallengeBanner();
        } finally {
          for (const item of batch) loadingFloors.delete(item.floor);
        }
      }

      if (unresolved.length && typeof forum.postByNumber === "function" &&
          state.detail === detail && !detail.controller.signal.aborted &&
          !(forum.requestQueue?.cooldown?.() > 0) && !forum.requestQueue?.activeChallenge?.()) {
        for (const floor of unresolved.slice(0, 2)) {
          if (detail.controller.signal.aborted || state.detail !== detail) break;
          if (forum.requestQueue?.cooldown?.() > 0 || forum.requestQueue?.activeChallenge?.()) break;
          loadingFloors.add(floor);
          try {
            const post = await forum.postByNumber(detail.data.id, floor, detail.controller.signal, { background: true, priority: 1 });
            if (detail.controller.signal.aborted || state.detail !== detail) break;
            detail.posts.set(post.id, post);
            detail.attempted?.add(post.id);
            attemptedFloors.add(floor);
            unavailableFloors.delete(floor);
            changed = true;
          } catch (error) {
            if (error?.status === 404) {
              attemptedFloors.add(floor);
              unavailableFloors.add(floor);
            } else {
              if (error?.challenge) renderChallengeBanner();
              break;
            }
          } finally {
            loadingFloors.delete(floor);
          }
        }
      }
    } finally {
      detail.parentHydrationBusy = false;
      if (state.detail === detail && (changed || missing.length)) {
        renderReplies({ preservePosition: true });
      }
    }
  }

  async function loadMissingFloor(floor) {
    const detail = state.detail;
    if (!detail || !Number.isSafeInteger(floor) || floor <= 1 || detail.controller?.signal?.aborted) return;
    if (postByFloor(floor)) return;
    const loadingFloors = detail.loadingFloors ||= new Set();
    const attemptedFloors = detail.attemptedFloors ||= new Set();
    const unavailableFloors = detail.unavailableFloors ||= new Set();
    if (loadingFloors.has(floor)) return;
    clearChallengeBeforeRetry();
    loadingFloors.add(floor);
    renderReplies({ preservePosition: true });
    try {
      const id = resolveFloorPostId(detail, floor);
      if (id != null && !detail.attempted?.has(id)) {
        const posts = await forum.postsPage(detail.data.id, [id], detail.controller.signal, { background: false });
        if (detail.controller.signal.aborted || state.detail !== detail) return;
        detail.attempted?.add(id);
        for (const post of posts) detail.posts.set(post.id, post);
        attemptedFloors.add(floor);
        if (postByFloor(floor)) unavailableFloors.delete(floor);
        else {
          unavailableFloors.add(floor);
          notify(`原站未返回 #${floor}，该楼层可能已删除或无权查看。`);
        }
      } else if (typeof forum.postByNumber === "function") {
        const post = await forum.postByNumber(detail.data.id, floor, detail.controller.signal, { background: false });
        if (detail.controller.signal.aborted || state.detail !== detail) return;
        detail.posts.set(post.id, post);
        detail.attempted?.add(post.id);
        attemptedFloors.add(floor);
        unavailableFloors.delete(floor);
      }
    } catch (error) {
      if (detail.controller.signal.aborted || state.detail !== detail) return;
      if (error?.status === 404) {
        attemptedFloors.add(floor);
        unavailableFloors.add(floor);
        notify(`原站找不到 #${floor}，该楼层可能已删除或无权查看。`);
      } else {
        notify(error.message);
        pauseForWrite(error, detail);
      }
    } finally {
      loadingFloors.delete(floor);
      if (state.detail === detail) renderReplies({ preservePosition: true });
    }
  }

  async function loadReplies({ background = false, preservePosition = false } = {}) {
    const detail = state.detail;
    if (!detail || detail.moreBusy || detail.retryAt > Date.now()) return;
    const sortGeneration = detail.sortGeneration || 0;
    const previousCount = detail.posts.size;
    const ids = pendingPostIds(detail).slice(0, Math.min(detail.data.chunk_size || 20, 30));
    if (!ids.length) return;
    if (detail.sort === "newest") detail.sortLoadPending = false;
    if (!background) replyPager?.consumeAutoBudget();
    detail.loadingIds = new Set(ids);
    detail.sortLoading = preservePosition;
    detail.moreBusy = true;
    detail.moreError = null;
    detail.moreChallenge = false;
    detail.retryAt = 0;
    let updated = false;
    renderReplyFooter();
    try {
      const posts = await forum.postsPage(detail.data.id, ids, detail.controller.signal, { background });
      if (detail.controller.signal.aborted || state.detail !== detail) return;
      for (const id of ids) detail.attempted.add(id);
      for (const post of posts) {
        detail.posts.set(post.id, post);
        updated = true;
      }
      state.challengeCleared = false;
      renderChallengeBanner();
      return { progress: detail.posts.size > previousCount };
    } catch (error) {
      if (!detail.controller.signal.aborted && state.detail === detail) {
        detail.moreError = error.message;
        detail.moreChallenge = !!error.challenge;
        detail.retryAt = error.challenge ? 0 : (error.retryAt || Date.now() + (error.retryAfter || 0));
        renderChallengeBanner();
        scheduleRecovery();
      }
      throw error;
    } finally {
      detail.loadingIds.clear();
      detail.moreBusy = false;
      detail.sortLoading = false;
      if (state.detail === detail) {
        if (updated || sortGeneration !== (detail.sortGeneration || 0)) {
          renderReplies({ preservePosition: preservePosition || sortGeneration !== (detail.sortGeneration || 0) });
        } else {
          renderReplyFooter();
          replyPager?.check();
        }
        maybeLoadSortedPage();
        if (updated && !detail.sortLoadPending) void hydrateMissingParents(detail).catch(() => {});
      }
    }
  }

  function focusPost(floor, reveal = true) {
    const detail = state.detail;
    if (!detail) return;
    if (reveal) {
      const byNumber = new Map([...detail.posts.values()].map(post => [post.post_number, post]));
      let parent = byNumber.get(floor)?.reply_to_post_number;
      while (parent && parent < floor) {
        detail.collapsed.delete(parent);
        const next = byNumber.get(parent)?.reply_to_post_number;
        if (!next || next >= parent) break;
        parent = next;
      }
      renderReplies();
    }
    const row = $(`#reply-${floor}`);
    if (row) {
      row.tabIndex = -1;
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: "center" });
    }
  }

  function topicBookmark(data) {
    return data.bookmarks?.find(bookmark => bookmark.bookmarkable_type === "Topic" || bookmark.for_topic === true);
  }

  async function changeBookmark() {
    const detail = state.detail;
    if (!detail || detail.bookmarkBusy) return;
    const data = detail.data;
    const existing = topicBookmark(data);
    detail.bookmarkBusy = true;
    $('[data-action="bookmark"]').disabled = true;
    try {
      if (existing) {
        await forum.change(`/bookmarks/${Number(existing.id)}.json`, "DELETE");
        data.bookmarks = data.bookmarks.filter(bookmark => bookmark.id !== existing.id);
      } else {
        const response = await forum.change("/bookmarks.json", "POST", { bookmarkable_type: "Topic", bookmarkable_id: data.id });
        const created = response.bookmark || response;
        if (created.id) data.bookmarks = [...(data.bookmarks || []), { ...created, bookmarkable_type: "Topic" }];
        else data.bookmarks = (await forum.request(`/t/${data.id}.json`)).bookmarks || [];
      }
      notify(existing ? "已取消主题收藏" : "已收藏到 Linux.do");
      if (state.view === "bookmarks") loadList(false, true).catch(() => {});
    } catch (error) {
      notify(error.message);
      pauseForWrite(error, detail);
    } finally {
      detail.bookmarkBusy = false;
      if (state.detail === detail) renderToolbar();
    }
  }

  async function changeLevel(value) {
    const detail = state.detail;
    if (!detail || detail.levelBusy || !levels.has(value)) return;
    detail.levelBusy = true;
    try {
      await forum.change(`/t/${detail.data.id}/notifications`, "POST", { notification_level: value });
      detail.data.details ||= {};
      detail.data.details.notification_level = value;
      notify("通知设置已更新为" + levels.get(value));
      if (state.view === "following") loadList(false, true).catch(() => {});
    } catch (error) {
      notify(error.message);
      pauseForWrite(error, detail);
    } finally {
      detail.levelBusy = false;
      if (state.detail === detail) renderToolbar();
    }
  }

  function renderToolbar() {
    const detail = state.detail;
    const bookmark = topicBookmark(detail.data);
    const control = $('[data-action="bookmark"]');
    control.disabled = !!detail.bookmarkBusy;
    control.setAttribute("aria-pressed", String(!!bookmark));
    control.title = bookmark ? "取消主题收藏" : "收藏主题";
    control.setAttribute("aria-label", control.title);
    control.classList.toggle("marked", !!bookmark);
    $('[data-value="notification"]').replaceChildren(icon("bell"), levels.get(detail.data.details?.notification_level) || "常规");
  }

  function rememberTags(tags = []) {
    for (const raw of tags) {
      const tag = forum.tagInfo(raw);
      if (!tag.name) continue;
      const previous = state.tags.get(tag.name);
      if (previous?.id && !tag.id) continue;
      state.tags.set(tag.name, tag);
    }
  }

  const userCardCache = new Map();
  const userCardCacheLimit = 60;
  const userCardCacheTTL = 5 * 60 * 1000;
  let userCardToken = 0;

  function formatReadTime(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return "";
    if (seconds < 60) return "< 1 分钟";
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes} 分钟`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} 小时`;
    const days = Math.floor(hours / 24);
    return `${days} 天`;
  }

  function getCachedUserCard(username) {
    const key = validUsername(username).toLocaleLowerCase();
    if (!key) return null;
    const entry = userCardCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.cachedAt > userCardCacheTTL) {
      userCardCache.delete(key);
      return null;
    }
    userCardCache.delete(key);
    userCardCache.set(key, entry);
    return entry.card;
  }

  function setCachedUserCard(username, card) {
    const key = validUsername(username).toLocaleLowerCase();
    if (!key || !card) return;
    userCardCache.delete(key);
    userCardCache.set(key, { card, cachedAt: Date.now() });
    while (userCardCache.size > userCardCacheLimit) {
      const oldest = userCardCache.keys().next().value;
      if (oldest === undefined) break;
      userCardCache.delete(oldest);
    }
  }

  function parseUserCard(data, fallback = {}) {
    const raw = data?.user || data?.user_card;
    if (!raw || typeof raw !== "object") throw new Error("原站未返回有效的用户资料。");
    const username = validUsername(raw.username) || validUsername(fallback.username);
    if (!username) throw new Error("原站未返回有效的用户名。");
    const badgeDefs = new Map();
    for (const badge of Array.isArray(data?.badges) ? data.badges : []) {
      if (Number.isSafeInteger(badge?.id)) badgeDefs.set(badge.id, badge);
    }
    const userBadges = new Map();
    for (const item of Array.isArray(data?.user_badges) ? data.user_badges : []) {
      if (Number.isSafeInteger(item?.id)) userBadges.set(item.id, item);
    }
    const resolvedBadges = [];
    const seenBadges = new Set();
    const pushBadge = (entry) => {
      if (!entry || typeof entry !== "object") return;
      const def = Number.isSafeInteger(entry.badge_id) ? badgeDefs.get(entry.badge_id) : entry;
      const badge = def && typeof def === "object" ? def : entry;
      const name = typeof badge.name === "string" ? badge.name.trim() : "";
      if (!name) return;
      const key = Number.isSafeInteger(badge.id) ? `id:${badge.id}` : `name:${name}`;
      if (seenBadges.has(key)) return;
      seenBadges.add(key);
      const imageUrl = forum.safeURL(badge.image_url);
      resolvedBadges.push({
        id: Number.isSafeInteger(badge.id) ? badge.id : null,
        name,
        description: typeof badge.description === "string" ? badge.description.trim() : "",
        badgeTypeId: [1, 2, 3].includes(Number(badge.badge_type_id)) ? Number(badge.badge_type_id) : 3,
        imageUrl: imageUrl?.protocol === "https:" ? imageUrl.href : null
      });
    };
    for (const ubId of Array.isArray(raw.featured_user_badge_ids) ? raw.featured_user_badge_ids : []) {
      const ub = userBadges.get(ubId);
      if (ub) pushBadge(ub);
    }
    if (!resolvedBadges.length) {
      for (const ub of Array.isArray(data?.user_badges) ? data.user_badges : []) pushBadge(ub);
      for (const badge of Array.isArray(data?.badges) ? data.badges : []) pushBadge(badge);
      for (const badge of Array.isArray(raw.badges) ? raw.badges : []) pushBadge(badge);
    }
    const bannerURL = forum.safeURL(raw.card_background_upload_url || raw.card_background_url);
    const websiteURL = forum.safeURL(raw.website);
    const featured = raw.featured_topic && typeof raw.featured_topic === "object" &&
      Number.isSafeInteger(raw.featured_topic.id) && typeof raw.featured_topic.title === "string" && raw.featured_topic.title.trim()
      ? { id: raw.featured_topic.id, title: raw.featured_topic.title.trim(), slug: typeof raw.featured_topic.slug === "string" ? raw.featured_topic.slug : "topic" }
      : null;
    const status = raw.status && typeof raw.status === "object" && (raw.status.description || raw.status.emoji)
      ? {
          emoji: typeof raw.status.emoji === "string" ? raw.status.emoji.trim() : "",
          description: typeof raw.status.description === "string" ? raw.status.description.trim() : ""
        }
      : null;
    return {
      id: Number.isSafeInteger(raw.id) ? raw.id : null,
      username,
      name: typeof raw.name === "string" ? raw.name.trim() : "",
      display_username: typeof raw.display_username === "string" ? raw.display_username.trim() : "",
      avatar_template: typeof raw.avatar_template === "string" ? raw.avatar_template : fallback.avatar_template || null,
      title: typeof raw.title === "string" ? raw.title.trim() : "",
      trust_level: Number.isInteger(raw.trust_level) ? raw.trust_level : fallback.trust_level,
      admin: raw.admin === true,
      moderator: raw.moderator === true,
      bannerUrl: bannerURL?.protocol === "https:" ? bannerURL.href : null,
      bioHtml: typeof raw.bio_excerpt === "string" && raw.bio_excerpt.trim() ? raw.bio_excerpt
        : typeof raw.bio_cooked === "string" && raw.bio_cooked.trim() ? raw.bio_cooked : "",
      location: typeof raw.location === "string" ? raw.location.trim() : "",
      website: websiteURL && ["https:", "http:"].includes(websiteURL.protocol) ? websiteURL.href : null,
      websiteName: typeof raw.website_name === "string" ? raw.website_name.trim() : "",
      featuredTopic: featured,
      status,
      createdAt: typeof raw.created_at === "string" ? raw.created_at : null,
      lastPostedAt: typeof raw.last_posted_at === "string" ? raw.last_posted_at : null,
      lastSeenAt: typeof raw.last_seen_at === "string" ? raw.last_seen_at : null,
      timeRead: Number.isFinite(Number(raw.time_read)) && Number(raw.time_read) > 0 ? Number(raw.time_read) : 0,
      badgeCount: Number.isFinite(Number(raw.badge_count)) ? Number(raw.badge_count) : null,
      gamificationScore: Number.isFinite(Number(raw.gamification_score)) ? Number(raw.gamification_score) : null,
      profileHidden: raw.profile_hidden === true,
      suspendedTill: typeof raw.suspended_till === "string" && raw.suspended_till ? raw.suspended_till : null,
      silencedTill: typeof raw.silenced_till === "string" && raw.silenced_till ? raw.silenced_till : null,
      badges: resolvedBadges.slice(0, 3)
    };
  }

  function userCardContent(ctx) {
    const card = ctx.card;
    const profile = card || ctx.seed || { username: ctx.username };
    const username = card?.username || profile.username || ctx.username;
    const profilePath = "/u/" + encodeURIComponent(username);
    const rootNode = element("div", "user-card");
    if (card?.bannerUrl) {
      const banner = element("div", "user-card-banner");
      const image = element("img");
      image.alt = "";
      image.loading = "lazy";
      image.referrerPolicy = imageReferrerPolicy(forum.safeURL(card.bannerUrl));
      image.src = card.bannerUrl;
      image.addEventListener("error", () => banner.remove(), { once: true });
      banner.append(image);
      rootNode.append(banner);
    }
    const body = element("div", "user-card-body");
    const avatarLink = anchor("", profilePath, "user-card-avatar-link");
    avatarLink.setAttribute("aria-label", `查看 @${username} 的个人主页`);
    avatarLink.replaceChildren(avatar(profile, 56));
    const displayName = (typeof profile.display_username === "string" && profile.display_username.trim()) ||
      (typeof profile.name === "string" && profile.name.trim()) || username;
    const nameRow = add(element("div", "user-card-name-row"),
      anchor(displayName, profilePath, "user-card-username"),
      Number.isInteger(profile.trust_level) ? element("small", "level", "L" + profile.trust_level) : null,
      profile.admin ? element("small", "user-card-role", "管理员")
        : profile.moderator ? element("small", "user-card-role", "版主") : null);
    const identity = add(element("div", "user-card-identity"), nameRow);
    if (displayName !== username) identity.append(element("div", "user-card-handle", `@${username}`));
    if (profile.title) identity.append(element("div", "user-card-title", profile.title));
    const closeBtn = button("关闭用户面板", "close-menu", { className: "quiet-icon user-card-close", symbol: "close", iconOnly: true });
    body.append(add(element("div", "user-card-header"), avatarLink, identity, closeBtn));

    if (card?.status && (card.status.description || card.status.emoji)) {
      const statusRow = element("div", "user-card-status");
      if (card.status.emoji) statusRow.append(emojiImage(card.status.emoji, 14, "user-card-status-emoji"));
      if (card.status.description) statusRow.append(element("span", "user-card-status-text", card.status.description));
      body.append(statusRow);
    }
    if (card?.suspendedTill) body.append(add(element("p", "user-card-notice"), "账号已暂停至 ", date(card.suspendedTill)));
    else if (card?.silencedTill) body.append(add(element("p", "user-card-notice"), "账号已禁言至 ", date(card.silencedTill)));
    if (card?.profileHidden) body.append(element("p", "user-card-notice", "该用户已隐藏个人资料"));

    if (card?.bioHtml) {
      const bio = element("div", "user-card-bio");
      bio.append(forum.cooked(card.bioHtml));
      body.append(bio);
    }

    if (card && (card.location || card.website || card.featuredTopic)) {
      const details = element("div", "user-card-details");
      if (card.location) details.append(element("span", "user-card-detail", card.location));
      if (card.website) {
        details.append(anchor(card.websiteName || card.website.replace(/^https?:\/\//i, ""), card.website, "user-card-detail user-card-link", "link"));
      }
      if (card.featuredTopic) {
        details.append(anchor(card.featuredTopic.title, forum.topicPath(card.featuredTopic), "user-card-detail user-card-link", "out"));
      }
      body.append(details);
    }

    if (card) {
      const meta = element("div", "user-card-meta");
      const addStat = (label, valueNode) => meta.append(add(element("div", "user-card-stat"), element("span", "", label), element("strong", "", valueNode)));
      if (card.createdAt) addStat("加入", date(card.createdAt, true));
      if (card.lastPostedAt) addStat("最近发帖", date(card.lastPostedAt, true));
      if (card.lastSeenAt) addStat("最近在线", date(card.lastSeenAt, true));
      if (card.timeRead > 0) addStat("阅读", formatReadTime(card.timeRead));
      if (Number.isFinite(card.gamificationScore)) addStat("积分", number.format(card.gamificationScore));
      if (Number.isFinite(card.badgeCount)) addStat("徽章", number.format(card.badgeCount));
      if (meta.childNodes.length) body.append(meta);
    }

    if (card?.badges?.length) {
      const badges = element("div", "user-card-badges");
      for (const badge of card.badges) {
        const badgeLink = anchor("", `${profilePath}/badges`, "user-card-badge");
        badgeLink.title = badge.description ? `${badge.name}：${badge.description}` : badge.name;
        const dot = element("span", `user-card-badge-dot tier-${badge.badgeTypeId}`);
        if (badge.imageUrl) {
          const img = element("img", "user-card-badge-icon");
          img.alt = "";
          img.width = 14;
          img.height = 14;
          img.loading = "lazy";
          img.referrerPolicy = imageReferrerPolicy(forum.safeURL(badge.imageUrl));
          img.src = badge.imageUrl;
          img.addEventListener("error", () => img.replaceWith(dot), { once: true });
          badgeLink.replaceChildren(img);
        } else {
          badgeLink.replaceChildren(dot);
        }
        badgeLink.append(element("span", "user-card-badge-name", badge.name));
        badges.append(badgeLink);
      }
      if (Number.isFinite(card.badgeCount) && card.badgeCount > card.badges.length) {
        badges.append(anchor(`+${card.badgeCount - card.badges.length}`, `${profilePath}/badges`, "user-card-badge user-card-badge-more"));
      }
      body.append(badges);
    }

    if (!card) {
      if (ctx.loading) {
        body.append(element("p", "user-card-state", "正在加载用户资料…"));
      } else if (ctx.error) {
        body.append(element("p", "user-card-state error", ctx.retryAt ? recoveryMessage(ctx.error, ctx.retryAt) : ctx.error));
        const actions = element("div", "user-card-actions");
        if (ctx.challenge) actions.append(anchor("前往原站验证", profilePath, "secondary-button", "out"));
        actions.append(button(ctx.challenge ? "已完成验证，重试" : "重试", "user-card-retry", {
          className: ctx.challenge ? "new-topic" : "secondary-button", symbol: "refresh"
        }));
        body.append(actions);
      }
    }

    const footer = add(element("div", "user-card-footer"),
      anchor("查看完整主页", profilePath, "secondary-button", "out"),
      !card?.profileHidden ? anchor("动态", `${profilePath}/activity`, "secondary-button", "list") : null);
    body.append(footer);
    rootNode.append(body);
    return rootNode;
  }

  function positionMenu(trigger, width) {
    const menu = $("#menu");
    if (!menu || !trigger) return;
    const rect = trigger.getBoundingClientRect();
    const resolvedWidth = Math.min(width || 298, innerWidth - 24);
    menu.style.width = resolvedWidth + "px";
    menu.style.left = Math.max(12, Math.min(rect.left > innerWidth / 2 ? rect.right - resolvedWidth : rect.left, innerWidth - resolvedWidth - 12)) + "px";
    const spaceBelow = Math.max(0, innerHeight - rect.bottom - 20);
    const spaceAbove = Math.max(0, rect.top - 20);
    const measuredHeight = menu.offsetHeight || menu.getBoundingClientRect?.().height || 0;
    const placeAbove = spaceBelow < Math.min(measuredHeight || 280, 320) && spaceAbove > spaceBelow;
    if (placeAbove) {
      const maxHeight = Math.max(160, spaceAbove);
      const height = Math.min(measuredHeight || maxHeight, maxHeight);
      menu.style.maxHeight = maxHeight + "px";
      menu.style.top = Math.max(12, rect.top - height - 8) + "px";
    } else {
      menu.style.maxHeight = Math.max(160, spaceBelow) + "px";
      menu.style.top = rect.bottom + 8 + "px";
    }
  }

  async function fetchUserCard(ctx) {
    userCardRequest?.abort();
    const controller = new AbortController();
    userCardRequest = controller;
    try {
      const base = `/u/${encodeURIComponent(ctx.username)}/card.json`;
      const path = Number.isSafeInteger(ctx.topicId) && ctx.topicId > 0 ? `${base}?include_post_count_for=${ctx.topicId}` : base;
      const data = await forum.request(path, { signal: controller.signal, ...(ctx.referrer ? { referrer: ctx.referrer } : {}) });
      if (controller.signal.aborted) return;
      const card = parseUserCard(data, ctx.seed);
      setCachedUserCard(ctx.username, card);
      ctx.card = card;
      ctx.loading = false;
      ctx.error = null;
      ctx.challenge = false;
      ctx.retryAt = 0;
    } catch (error) {
      if (controller.signal.aborted) return;
      ctx.loading = false;
      ctx.error = error.message || "暂时无法读取用户资料，请重试。";
      ctx.challenge = !!error.challenge;
      ctx.retryAt = error.challenge ? 0 : (Number.isFinite(error.retryAt) ? error.retryAt : 0);
      if (error.challenge) renderChallengeBanner();
    } finally {
      if (userCardRequest === controller) userCardRequest = null;
      if (!controller.signal.aborted && state.openMenu?.name === "user-card" && state.openMenu.context === ctx) {
        const menu = $("#menu");
        if (menu) {
          menu.replaceChildren(userCardContent(ctx));
          if (state.openMenu.trigger?.isConnected) positionMenu(state.openMenu.trigger, 340);
        }
      }
    }
  }

  function openUserCard(trigger, username, seed = null, { force = false, inTopic = false } = {}) {
    const clean = validUsername(username);
    if (!trigger || !clean) return;
    if (!force && state.openMenu?.name === "user-card" && state.openMenu.trigger === trigger) {
      closeMenu();
      return;
    }
    const cached = force ? null : getCachedUserCard(clean);
    const topicId = inTopic && Number.isSafeInteger(state.detail?.data?.id) ? state.detail.data.id : null;
    const ctx = {
      token: ++userCardToken,
      username: clean,
      seed: seed || userCardSeed({ username: clean }),
      topicId,
      referrer: inTopic ? topicReferrer() : null,
      card: cached,
      loading: !cached,
      error: null,
      challenge: false,
      retryAt: 0,
      width: 340
    };
    openMenu("user-card", trigger, ctx);
    if (!cached) void fetchUserCard(ctx);
  }

  function closeMenu(restore = false) {
    if (!state.openMenu) return;
    userCardRequest?.abort();
    userCardRequest = null;
    const trigger = state.openMenu.trigger;
    trigger.setAttribute("aria-expanded", "false");
    const menu = $("#menu");
    if (menu) {
      menu.hidden = true;
      delete menu.dataset.menu;
    }
    state.openMenu = null;
    if (restore && trigger.isConnected) trigger.focus();
  }

  function popupSection(popup, name, links) {
    if (name) popup.append(element("h3", "popup-label", name));
    for (const [label, url] of links) popup.append(anchor(label, url, "popup-item", "out"));
  }

  function populateMenu(name) {
    const menu = $("#menu");
    menu.replaceChildren();
    if (name === "feeds") {
      for (const [value, label] of modes) {
        const active = state.view === value && !state.category && !state.tag;
        const select = button(label, "mode", { value, className: "popup-item" + (active ? " checked" : "") });
        select.setAttribute("aria-pressed", String(active));
        menu.append(select);
      }
    }
    if (name === "filters") {
      for (const [value, label, current, symbol] of [
        ["categories", "类别", state.category, "folder"], ["tags", "标签", state.tag, "tag"]
      ]) {
        const item = button(label, "filter-section", { value, className: "popup-item", symbol });
        item.append(element("span", "filter-value", current?.name || "不限"));
        menu.append(item);
      }
    }
    if (name === "theme") {
      menu.append(element("h3", "popup-label", "阅读器配色"));
      const current = host.dataset.theme || "site";
      for (const [value, label] of themes) {
        const select = button(label, "theme", { value, className: "popup-item" + (value === current ? " checked" : "") });
        select.setAttribute("aria-pressed", String(value === current));
        menu.append(select);
      }
    }
    if (name === "categories" || name === "tags") {
      const isCategory = name === "categories";
      const input = element("input", "popup-search");
      input.type = "search";
      input.placeholder = isCategory ? "查找类别" : "查找标签";
      input.setAttribute("aria-label", input.placeholder);
      menu.append(button("返回筛选", "filter-section", { value: "filters", className: "popup-item", symbol: "back" }), input);
      const results = element("div", "popup-results");
      menu.append(results);
      const values = isCategory ? [...state.categories.values()] : [...state.tags.values()];
      const preferred = forum.sidebar().find(section => section.name === (isCategory ? "类别" : "标签"))?.links.map(link => link.label) || [];
      const sorted = [...values].sort((a, b) => {
        const ai = preferred.indexOf(a.name), bi = preferred.indexOf(b.name);
        const priority = (ai < 0 ? Infinity : ai) - (bi < 0 ? Infinity : bi);
        return priority || (isCategory ? a.position - b.position : (b.count || 0) - (a.count || 0));
      });
      const fill = () => {
        const clear = button(isCategory ? "所有类别" : "所有标签", isCategory ? "category" : "tag", {
          className: "popup-item clear-filter"
        });
        results.replaceChildren(clear);
        const query = input.value.trim().toLocaleLowerCase();
        const candidates = sorted.filter(item => String(item.name).toLocaleLowerCase().includes(query) ||
          String(item.slug).toLocaleLowerCase().includes(query));
        const current = isCategory ? state.category : state.tag;
        for (const item of candidates.slice(0, 150)) {
          const control = isCategory ? categoryPill(item) : tagPill(item);
          control.classList.add("popup-item");
          if ((current?.id && current.id === item.id) || current?.name === item.name) control.classList.add("checked");
          results.append(control);
        }
        if (!candidates.length) results.append(element("p", "popup-empty", query ? "没有找到匹配项。" : "正在等待原站数据。"));
      };
      fill();
      input.addEventListener("input", fill);
      popupSection(menu, null, [[isCategory ? "原站类别目录" : "原站标签目录", isCategory ? "/categories" : "/tags"]]);
    }
    if (name === "requests") {
      menu.append(element("h3", "popup-label", "最近 10 次阅读器请求"));
      menu.append(element("p", "popup-empty", "仅本页内存记录，不含网址或正文；不涵盖原站自身请求，也不能证明是哪次操作累积触发限流。"));
      const records = forum.requestQueue.diagnostics?.() || [];
      if (!records.length) menu.append(element("p", "popup-empty", "本页暂无阅读器请求记录。"));
      const timeFormat = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
      for (const record of [...records].reverse()) {
        const timestamp = Number.isFinite(record.startedAt) ? timeFormat.format(record.startedAt) : "时间未知";
        const nativeFailure = ["原版草稿读取", "原版编辑器"].includes(record.requestSource);
        const result = record.challenge ? (record.status ? `人机验证 (${record.status})` : "人机验证")
          : record.completedAt == null ? "进行中" : record.status === 0 ? "网络失败或取消" : `结果码 ${record.status}`;
        menu.append(add(element("div", "request-record"), element("strong", "", record.requestSource),
          element("span", "muted", `${nativeFailure ? "收到失败 " : ""}${timestamp} · ${record.background ? "后台" : "前台"}${nativeFailure ? "" : ` ${record.method}`} · ${result}`)));
      }
      menu.append(button("关闭记录", "close-menu", { className: "popup-item" }));
    }
    if (name === "notification") {
      menu.append(element("h3", "popup-label", "话题通知"));
      for (const [value, label] of levels) {
        const current = state.detail?.data.details?.notification_level ?? 1;
        const select = button(label, "level", { value, className: "popup-item" + (value === current ? " checked" : "") });
        if (value === current) select.setAttribute("aria-current", "true");
        menu.append(select);
      }
    }
    if (name === "reactions") {
      const post = state.openMenu?.context?.post;
      if (!post) return;
      menu.append(element("h3", "popup-label", "表情回应"));
      const grid = element("div", "reaction-picker");
      const mine = post.current_user_reaction;
      for (const id of reactionIds(post)) {
        const choice = button("", "react", { className: "reaction-choice", value: id });
        choice.dataset.post = String(post.post_number);
        choice.setAttribute("title", `:${id}:`);
        choice.setAttribute("aria-label", `回应 :${id}:`);
        choice.append(emojiImage(id, 22, "reaction-emoji"));
        const selected = mine?.id === id;
        choice.setAttribute("aria-pressed", String(selected));
        if (selected) choice.classList.add("checked");
        choice.disabled = !reactionAllowed(post) || !!state.detail?.reactionBusyFloors?.has(post.post_number);
        grid.append(choice);
      }
      menu.append(grid, element("p", "popup-empty", "点击即回应，再点同一个表情可取消。"));
    }
    if (name === "boost") {
      const post = state.openMenu?.context?.post;
      if (!post) return;
      menu.append(boostComposer(post));
    }
    if (name === "user-card") {
      const ctx = state.openMenu?.context;
      if (!ctx) return;
      menu.append(userCardContent(ctx));
    }
  }

  function openMenu(name, trigger, context = null) {
    hideQuoteBar();
    closeSidebar();
    const wasOpen = state.openMenu?.trigger === trigger;
    closeMenu();
    if (wasOpen) return;
    state.openMenu = { name, trigger, context };
    trigger.setAttribute("aria-expanded", "true");
    populateMenu(name);
    const menu = $("#menu");
    menu.dataset.menu = name;
    const width = Math.min(context?.width || 298, innerWidth - 24);
    menu.style.width = width + "px";
    menu.style.maxHeight = Math.max(160, innerHeight - 24) + "px";
    menu.hidden = false;
    positionMenu(trigger, width);
    const focusable = menu.querySelector("input") || menu.querySelector("[contenteditable]") || menu.querySelector("button") || menu.querySelector("a");
    if (context?.focus !== false) {
      focusable?.focus({ preventScroll: true });
      if (focusable?.getAttribute?.("contenteditable") === "true") focusBoostEditor(focusable);
    }
  }

  function nativeSidebarButton() {
    return nativeHeader?.querySelector(".header-sidebar-toggle button");
  }

  function nativeSidebar() {
    return outlet?.parentElement?.querySelector(":scope > .sidebar-wrapper");
  }

  function syncSidebar() {
    const menu = state.sidebarMenu;
    if (!menu) return;
    const sidebar = nativeSidebar();
    const nav = sidebar?.querySelector("#d-sidebar, .sidebar-container");
    if (!nav) return;
    sidebar.setAttribute("data-ld-sidebar-menu", "");
    const { left, bottom } = menu.trigger.getBoundingClientRect();
    const width = Math.min(300, innerWidth - 24);
    const top = Math.round(bottom + 7);
    sidebar.style.setProperty("--ld-sidebar-top", top + "px");
    sidebar.style.setProperty("--ld-sidebar-left", Math.round(Math.max(10, Math.min(left, innerWidth - width - 10))) + "px");
    sidebar.style.setProperty("--ld-sidebar-width", width + "px");
    sidebar.style.setProperty("--ld-sidebar-height", Math.max(120, Math.min(610, innerHeight - top - 12)) + "px");
    if (menu.panel !== sidebar) {
      menu.panel = sidebar;
      nav.querySelector(".sidebar-sections")?.scrollTo({ top: 0 });
      nav.querySelector("a[href], button")?.focus({ preventScroll: true });
    }
  }

  function closeSidebar(restoreFocus = false) {
    const menu = state.sidebarMenu;
    if (!menu) return;
    state.sidebarMenu = null;
    menu.trigger.setAttribute("aria-expanded", "false");
    menu.panel?.removeAttribute("data-ld-sidebar-menu");
    if (menu.nativeWasClosed && nativeSidebarButton()?.getAttribute("aria-expanded") === "true") nativeSidebarButton().click();
    if (restoreFocus && menu.trigger.isConnected) menu.trigger.focus({ preventScroll: true });
  }

  function openSidebar(trigger) {
    hideQuoteBar();
    closeMenu();
    if (state.sidebarMenu) { closeSidebar(true); return; }
    const nativeButton = nativeSidebarButton();
    const nativeWasClosed = nativeButton?.getAttribute("aria-expanded") === "false";
    state.sidebarMenu = { trigger, nativeWasClosed };
    trigger.setAttribute("aria-expanded", "true");
    if (nativeWasClosed) nativeButton.click();
    syncSidebar();
    if (!nativeButton && !state.sidebarMenu.panel) {
      closeSidebar();
      notify("当前页面没有原站侧栏。可在首页打开原站导航。");
    }
  }

  let noticeTimer;
  function notify(message) {
    const toast = $("#toast");
    toast.textContent = message;
    toast.hidden = false;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { toast.hidden = true; }, 4200);
  }

  function describeTheme() {
    const control = $('[data-value="theme"]');
    control.title = "配色 · " + themes.get(host.dataset.theme || "site");
    control.setAttribute("aria-label", control.title);
  }

  function setTheme(value) {
    if (!themes.has(value)) return;
    if (value === "site") delete host.dataset.theme;
    else host.dataset.theme = value;
    syncDocumentTheme();
    describeTheme();
    try {
      if (value === "site") localStorage.removeItem("linux-do-reader-theme");
      else localStorage.setItem("linux-do-reader-theme", value);
    } catch {}
  }

  function clicked(event) {
    if (imagePreview?.handleClick(event)) { hideQuoteBar(); closeMenu(); closeSidebar(); return; }
    const control = event.target.closest("[data-action]");
    const inMenu = event.target.closest("#menu");
    const action = control?.dataset.action;
    const value = control?.dataset.value;
    if (control?.disabled || control?.getAttribute("aria-disabled") === "true") return;
    if (!["quote-reply", "quote-copy"].includes(action) && control) hideQuoteBar();
    const inlineLink = action === "user-card" && control.classList.contains("boost") ? event.target.closest?.("a") : null;
    if (inlineLink && (inlineLink.href || inlineLink.getAttribute?.("href"))) {
      closeMenu();
      closeSidebar();
      return;
    }
    if (["react", "boost-compose"].includes(action)) {
      clearTimeout(interactionHoverTimer);
      clearTimeout(interactionCloseTimer);
    }
    if (action === "react" && control._readerLongPressUntil > Date.now()) {
      control._readerLongPressUntil = 0;
      event.preventDefault?.();
      return;
    }
    if (!inMenu && !["menu", "close-menu", "boost-compose", "user-card"].includes(action)) closeMenu();
    if (action !== "sidebar") closeSidebar();
    if (!control) return;
    switch (action) {
      case "poll-option":
      case "poll-submit":
      case "poll-results":
      case "poll-remove":
        event.preventDefault();
        void getPolls()?.handle(action, control);
        break;
      case "mode": closeMenu(true); switchFeed(value); break;
      case "category": switchFeed("latest", state.categories.get(Number(value)) || null, state.tag); break;
      case "tag": switchFeed("latest", state.category, control._readerTag || null); break;
      case "menu": openMenu(value, control); break;
      case "close-menu": closeMenu(true); break;
      case "sidebar": openSidebar(control); break;
      case "filter-section": {
        state.openMenu.name = value;
        populateMenu(value);
        ($("#menu input") || $("#menu button"))?.focus({ preventScroll: true });
        break;
      }
      case "theme": setTheme(value); closeMenu(true); break;
      case "new-topic": newTopic(); break;
      case "back":
        clearTopic();
        $(".topic-select")?.focus({ preventScroll: true });
        break;
      case "topic": {
        // Keep native modifier/middle-click behavior; ordinary activation opens
        // the tree in-place without an extra native detail navigation/request.
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button > 0) return;
        event.preventDefault();
        const row = state.rows.find(topic => topic.id === Number(value));
        if (row) selectTopic({ ...row, readerPath: control.href }, true, row.hit?.post_number);
        if (host.clientWidth <= 760) $(".mobile-back").focus({ preventScroll: true });
        break;
      }
      case "step": {
        const index = state.rows.findIndex(topic => topic.id === state.selected?.id);
        const row = state.rows[index + Number(value)];
        if (row) selectTopic(row);
        break;
      }
      case "challenge-retry": retryAfterChallenge(); break;
      case "reload-page": location.reload(); break;
      case "refresh": clearChallengeBeforeRetry(); loadList(false, true).catch(() => {}); break;
      case "more-topics": clearChallengeBeforeRetry(); listPager?.resume(); loadList(true).catch(() => {}); break;
      case "retry-topic": clearChallengeBeforeRetry(); selectTopic(state.selected); break;
      case "reply": void replyTo(Number(value)); break;
      case "quote-reply": {
        const current = activeQuote;
        hideQuoteBar();
        clearReaderSelection();
        if (current) void replyTo(current.floor, current.quote);
        break;
      }
      case "quote-copy": {
        const current = activeQuote;
        hideQuoteBar();
        clearReaderSelection();
        if (current) {
          void copyText(formatQuoteMarkdown(current.post, current.quote)).then(ok => {
            notify(ok ? "已复制引用" : "复制失败，请手动复制。");
          });
        }
        break;
      }
      case "refresh-topic":
        clearChallengeBeforeRetry();
        if (state.selected) selectTopic(state.selected, true, null, { force: true });
        break;
      case "more-posts": clearChallengeBeforeRetry(); replyPager?.resume(); loadReplies().catch(() => {}); break;
      case "load-floor": void loadMissingFloor(Number(value)); break;
      case "bookmark": changeBookmark(); break;
      case "level": closeMenu(true); changeLevel(Number(value)); break;
      case "jump": focusPost(Number(value)); break;
      case "post-links": {
        const detail = state.detail;
        const floor = Number(value);
        if (!detail || !Number.isSafeInteger(floor)) break;
        const post = [...detail.posts.values()].find(item => item.post_number === floor);
        const current = control.closest(".post-links");
        if (!post || !current) break;
        const expanded = detail.expandedLinks ||= new Set();
        if (expanded.has(floor)) expanded.delete(floor);
        else expanded.add(floor);
        const replacement = linkList(post);
        if (replacement) current.replaceWith(replacement);
        else current.remove();
        replacement?.querySelector(".post-links-more")?.focus({ preventScroll: true });
        break;
      }
      case "react": {
        const floor = Number(control.dataset.post || 0);
        const reaction = String(control.dataset.reaction || value || "");
        if (state.openMenu) closeMenu(true);
        void toggleReaction(floor, reaction);
        break;
      }
      case "boost-compose": {
        const post = postByFloor(Number(value));
        if (!post || !canBoost(post)) break;
        if (!state.user) { notify("请先登录 Linux.do 后再表情评论。"); break; }
        openMenu("boost", control, { post, width: 332 });
        break;
      }
      case "boost-emoji": {
        const editor = $("#boost-editor");
        if (editor) insertBoostEmoji(editor, String(value || ""));
        break;
      }
      case "boost-submit": {
        const floor = Number(state.openMenu?.context?.post?.post_number || 0);
        void submitBoost(floor);
        break;
      }
      case "boost-cancel": closeMenu(true); break;
      case "delete-boost": void deleteBoost(Number(value)); break;
      case "user-card": {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button > 0) return;
        event.preventDefault?.();
        clearInteractionTimers();
        const trigger = control.classList.contains("boost") ? (control.querySelector(".avatar-trigger") || control) : control;
        openUserCard(trigger, value, trigger._readerUser || control._readerUser, { inTopic: Boolean(control.closest?.("#reading")) });
        break;
      }
      case "user-card-retry": {
        if (state.openMenu?.name === "user-card" && state.openMenu.context) {
          clearChallengeBeforeRetry();
          const ctx = state.openMenu.context;
          Object.assign(ctx, { loading: true, error: null, challenge: false, retryAt: 0, token: ++userCardToken });
          const menu = $("#menu");
          if (menu) {
            menu.replaceChildren(userCardContent(ctx));
            if (state.openMenu.trigger?.isConnected) positionMenu(state.openMenu.trigger, 340);
          }
          void fetchUserCard(ctx);
        }
        break;
      }
      case "branch": {
        const floor = Number(value);
        const collapsed = state.detail.collapsed;
        if (collapsed.has(floor)) collapsed.delete(floor);
        else collapsed.add(floor);
        renderReplies();
        $(`.branch-toggle[data-value="${floor}"]`)?.focus({ preventScroll: true });
        break;
      }
    }
  }

  function isEditableTarget(target) {
    const node = elementOf(target);
    if (!node) return false;
    return !!node.closest?.('input, textarea, select, [contenteditable="true"]') || node.isContentEditable === true;
  }

  function keydown(event) {
    if (imagePreview?.handleKeydown(event)) return;
    if ((event.key === "q" || event.key === "Q") && !event.defaultPrevented && !event.isComposing &&
        !event.ctrlKey && !event.metaKey && !event.altKey && !isEditableTarget(event.target)) {
      const current = activeQuote || resolveSelectionQuote(getSelectionRange());
      if (current && canReply(state.detail) && !state.detail?.replyBusy) {
        event.preventDefault();
        event.stopPropagation();
        hideQuoteBar();
        clearReaderSelection();
        void replyTo(current.floor, current.quote);
        return;
      }
    }
    if (event.key === "ArrowDown" && !event.defaultPrevented && !event.isComposing &&
        !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      const control = event.target.closest?.('.reaction-action[data-action="react"]');
      const floor = Number(control?.dataset.value);
      const post = control && postByFloor(floor);
      if (state.onScreen && control && root.contains(control) && !control.disabled &&
          control.getAttribute("aria-disabled") !== "true" && post && reactionAllowed(post) &&
          !state.detail?.reactionBusyFloors?.has(floor) && readerSettings().enable_emoji !== false) {
        event.preventDefault();
        event.stopPropagation();
        clearInteractionTimers();
        if (state.openMenu?.name !== "reactions" || state.openMenu.trigger !== control) {
          openMenu("reactions", control, { post, width: 276 });
        } else {
          $("#menu button")?.focus({ preventScroll: true });
        }
        return;
      }
    }
    if ((event.key === "Enter" || event.key === " ") && !event.defaultPrevented && !event.isComposing &&
        !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      const control = event.target.closest?.('[data-action="user-card"]');
      if (state.onScreen && control && root.contains(control) && control.getAttribute?.("role") === "button") {
        event.preventDefault();
        event.stopPropagation();
        clearInteractionTimers();
        openUserCard(control, control.dataset.value, control._readerUser, { inTopic: Boolean(control.closest?.("#reading")) });
        return;
      }
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (state.openMenu) closeMenu(true);
      else if (state.sidebarMenu) closeSidebar(true);
      else if (activeQuote) { hideQuoteBar(); clearReaderSelection(); }
      else hideReader();
    }
  }

  async function loadContext() {
    contextRequest?.abort();
    const controller = new AbortController();
    contextRequest = controller;
    const render = () => {
      if (controller.signal.aborted || !state.onScreen) return;
      renderFilters();
      renderList();
      if (state.detail) {
        refreshReadingView();
      }
    };
    try {
      // Reuse the already-loaded native account/site data: no account poller or
      // duplicate /site + /tags reads during the usual page initialization.
      const context = await getNativeClient().context();
      if (controller.signal.aborted) return;
      state.nativeContext = context;
      settingsOnce = null;
      emojiCatalog = null;
      state.user = context.user || null;
      forum.setLoggedIn?.(!!state.user);
      state.categories = new Map((context.categories || []).map(category => [category.id, category]));
      rememberTags(context.tags);
      render();
    } catch (error) {
      if (controller.signal.aborted) return;
      // A bounded fallback for Discourse versions without a compatible owner;
      // it is never retried on a timer and is canceled on leaving home.
      await Promise.allSettled([
        forum.account({ signal: controller.signal, background: true }).then(user => {
          if (!controller.signal.aborted) {
            state.user = user;
            forum.setLoggedIn?.(!!user);
          }
        }),
        forum.request("/site.json", { signal: controller.signal, priority: 1, background: true }).then(site => {
          if (controller.signal.aborted) return;
          state.categories = new Map((site.categories || []).map(category => [category.id, category]));
          rememberTags(site.top_tags);
          rememberTags(site.navigation_menu_site_top_tags);
        }),
        forum.request("/tags.json", { signal: controller.signal, priority: 1, background: true }).then(data => {
          if (!controller.signal.aborted) rememberTags(data.tags);
        })
      ]);
      render();
    }
    if (controller.signal.aborted || !state.onScreen) return;
    if (state.openMenu && ["categories", "tags"].includes(state.openMenu.name) && $("#menu input")?.value === "") {
      populateMenu(state.openMenu.name);
      $("#menu input")?.focus({ preventScroll: true });
    } else if (state.openMenu?.name === "reactions") {
      populateMenu("reactions");
    } else if (state.openMenu?.name === "boost" && $("#boost-editor")?.dataset?.empty === "true") {
      populateMenu("boost");
    }
  }

  function newTopic() {
    const native = document.querySelector('#create-topic, button[aria-label="新建话题"]');
    if (native) {
      hideReader(false);
      native.focus();
      native.click();
    } else location.assign("/new-topic");
  }

  function updateMode() {
    const original = modeSwitch.querySelector('[data-mode="original"]');
    const reader = modeSwitch.querySelector('[data-mode="reader"]');
    reader.setAttribute("aria-pressed", String(state.onScreen));
    original.setAttribute("aria-pressed", String(!state.onScreen));
    modeSwitch.hidden = !navigation.readerRoute(location.pathname);
  }

  function syncDocumentTheme() {
    const theme = state.onScreen && host.dataset.theme;
    if (theme) document.documentElement.dataset.ldReaderTheme = theme;
    else delete document.documentElement.dataset.ldReaderTheme;
    syncHeaderLogo();
  }

  function syncHeaderLogo() {
    const theme = document.documentElement.dataset.ldReaderTheme;
    if (headerLogo && (!theme || !nativeHeader?.contains(headerLogo.source))) {
      headerLogo.source.setAttribute("media", headerLogo.media);
      headerLogo = null;
    }
    if (!theme) return;
    if (!headerLogo) {
      const source = nativeHeader?.querySelector('.home-logo-wrapper-outlet picture source[media*="prefers-color-scheme: dark"]');
      if (!source) return;
      headerLogo = { source, media: source.getAttribute("media") };
    }
    const media = theme === "dark" ? "all" : "not all";
    if (headerLogo.source.getAttribute("media") !== media) headerLogo.source.setAttribute("media", media);
  }

  function hideReader(restore = true, preserveMode = false) {
    hideQuoteBar();
    clearInteractionTimers();
    userCardRequest?.abort();
    userCardRequest = null;
    forum.setReferrer?.(null);
    imagePreview?.close({ restoreFocus: false });
    if (!preserveMode) readerMode = false;
    pendingOpen = false;
    clearTimeout(recoveryTimer);
    listRequest?.abort();
    contextRequest?.abort();
    nativeClient?.close();
    nativeClient = null;
    if (!state.nativeContext && state.user === undefined) contextLoaded = false;
    state.listBusy = false;
    topicRequest?.abort();
    if (state.detail) state.detail.moreBusy = false;
    if (!state.onScreen) return;
    clearTopic();
    closeMenu();
    closeSidebar();
    state.onScreen = false;
    syncDocumentTheme();
    updateMode();
    outlet?.classList.remove(outletClass);
    host.hidden = true;
    if (restore) {
      window.scrollTo({ left: originalPosition.x, top: originalPosition.y, behavior: "instant" });
      modeSwitch.querySelector('[data-mode="original"]').focus({ preventScroll: true });
    }
  }

  function sizeReader() {
    if (!state.onScreen) return;
    const top = Math.max(0, outlet.getBoundingClientRect().top, nativeHeader?.getBoundingClientRect().bottom || 0);
    const composer = document.getElementById("reply-control")?.getBoundingClientRect();
    const bottom = composer?.height > 0 && composer.bottom > 0 ? Math.min(window.innerHeight, composer.top) : window.innerHeight;
    const height = Math.max(160, Math.floor(bottom - top));
    host.style.setProperty("--ld-reader-height", height + "px");
    syncSidebar();
  }

  function syncNativeLayout() {
    maybeClearChallengeFromLoadedPage();
    if (!navigation.readerRoute(location.pathname)) {
      // Discourse is an SPA: leaving home must also tear down an already-open
      // reader, not just prevent the next mount. No controls/theme/layout remain.
      pendingOpen = false;
      hideReader(false, true);
      outlet?.classList.remove(outletClass);
      host?.remove();
      modeSwitch?.remove();
      headerObserver?.disconnect();
      outlet = null;
      nativeHeader = null;
      readerMode = true;
      return;
    }
    if (readerMode && !state.onScreen) pendingOpen = true;
    const header = document.querySelector(".d-header");
    const logo = header?.querySelector(".home-logo-wrapper-outlet");
    const position = logo || header?.querySelector(".contents") || header?.querySelector(".d-header-icons") || header;
    const siteOutlet = document.getElementById("main-outlet");
    if (logo && logo.nextElementSibling !== modeSwitch) logo.after(modeSwitch);
    else if (!logo && position && modeSwitch.parentNode !== position) position.prepend(modeSwitch);
    if (nativeHeader !== header) {
      headerObserver.disconnect();
      nativeHeader = header;
      if (header) headerObserver.observe(header);
    }
    if (state.onScreen && (outlet !== siteOutlet || !host.isConnected)) {
      hideReader(false, true);
      pendingOpen = readerMode && navigation.readerRoute(location.pathname);
    }
    outlet = siteOutlet;
    updateMode();
    if (pendingOpen && modeSwitch.isConnected && outlet) showReader();
    const composer = document.getElementById("reply-control");
    if (composer) headerObserver.observe(composer);
    if (state.onScreen) { syncHeaderLogo(); sizeReader(); }
    syncSidebar();
  }

  function showReader() {
    // Default-deny every non-home route, including explicit URL/action requests.
    // A topic selected from the home list is rendered in-place, never a /t/ route.
    if (!navigation.readerRoute(location.pathname)) return false;
    readerMode = true;
    if (state.onScreen) return true;
    if (!outlet?.isConnected || !modeSwitch?.isConnected) {
      pendingOpen = true;
      return true;
    }
    pendingOpen = false;
    if (!host) mount();
    const page = location.pathname + location.search;
    const pageChanged = originalLocation !== page;
    originalLocation = page;
    originalPosition = { x: window.scrollX, y: window.scrollY };
    outlet.append(host);
    outlet.classList.add(outletClass);
    state.onScreen = true;
    host.hidden = false;
    syncDocumentTheme();
    updateMode();
    window.scrollTo({ top: 0, behavior: "instant" });
    sizeReader();
    renderFilters();
    if (!contextLoaded) {
      contextLoaded = true;
      loadContext();
    }
    if (pageChanged || (!state.rows.length && !state.listBusy)) {
      const route = navigation.feedRoute("/", location.search);
      Object.assign(state, { view: route.view, initialFeedPath: route.path, category: null, tag: null, query: "" });
      renderFilters();
      loadList(false, false, { usePreloaded: true }).catch(() => {});
    }
    listPager?.reset();
    replyPager?.check();
    renderListFooter();
    renderChallengeBanner();
    return true;
  }

  function applyNativeNavigation() {
    if (state.onScreen && originalLocation === location.pathname + location.search) return;
    if (state.onScreen) hideReader(false, true);
    pendingOpen = readerMode && navigation.readerRoute(location.pathname);
    syncNativeLayout();
  }

  extension?.onMessage?.addListener((message, sender, respond) => {
    if (message.type !== "linux-do-reader:open") return;
    respond({ open: showReader() });
  });

  function requestedURL() {
    if (!navigation.readerRoute(location.pathname)) return false;
    const url = new URL(location.href);
    return url.searchParams.get("ld-reader") === "1" || url.hash === "#ld-reader";
  }

  function openFromURL() {
    if (!navigation.readerRoute(location.pathname)) return false;
    const url = new URL(location.href);
    url.searchParams.delete("ld-reader");
    if (url.hash === "#ld-reader") url.hash = "";
    if (url.href !== location.href) history.replaceState(history.state, "", url);
    showReader();
  }

  const requestedAtStart = requestedURL();
  function initialize() {
    preloaded();
    stopPreloadCapture();
    modeSwitch = element("div", "ld-reader-modes");
    modeSwitch.id = "linux-do-reader-mode-switch";
    const controls = element("div", "ld-reader-mode-options");
    controls.setAttribute("role", "group");
    controls.setAttribute("aria-label", "Linux.do 显示模式");
    const reader = element("button", "", "阅读器");
    const original = element("button", "", "原版");
    for (const [control, mode, action] of [[reader, "reader", showReader], [original, "original", hideReader]]) {
      control.type = "button";
      control.dataset.mode = mode;
      control.addEventListener("click", () => action());
      controls.append(control);
    }
    modeSwitch.append(controls);
    updateMode();
    headerObserver = new ResizeObserver(sizeReader);
    if (requestedAtStart || requestedURL()) openFromURL();
    syncNativeLayout();
    new MutationObserver(syncNativeLayout).observe(document.body, { childList: true, subtree: true });
    window.addEventListener("resize", sizeReader);
    window.addEventListener("popstate", applyNativeNavigation);
    window.navigation?.addEventListener("currententrychange", applyNativeNavigation);
    document.addEventListener("click", event => {
      if (!state.onScreen || !(event.target instanceof Element)) return;
      const nativeToggle = nativeSidebarButton();
      if (event.isTrusted && nativeToggle?.contains(event.target)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        openSidebar($('[data-action="sidebar"]'));
        return;
      }
      if (event.composedPath().includes(host) || (nativeToggle?.contains(event.target) && !event.isTrusted)) return;
      closeMenu();
      if (!state.sidebarMenu?.panel?.contains(event.target) && !event.target.closest(".fk-d-menu, .d-modal")) closeSidebar();
    }, true);
    document.addEventListener("selectionchange", () => {
      if (!state.onScreen || !state.detail || selectingText) return;
      const range = getSelectionRange();
      if (!range) hideQuoteBar();
      else scheduleQuoteUpdate();
    });
    const finishSelection = () => {
      if (!selectingText) return;
      selectingText = false;
      scheduleQuoteUpdate();
    };
    window.addEventListener("pointerup", finishSelection);
    window.addEventListener("pointercancel", finishSelection);
    document.addEventListener("keydown", event => {
      if (event.key === "Escape" && !event.defaultPrevented && state.sidebarMenu && !event.target.closest?.(".fk-d-menu, .d-modal")) {
        closeSidebar(true);
        return;
      }
      if (!state.onScreen || !state.detail || event.defaultPrevented || event.isComposing ||
          event.ctrlKey || event.metaKey || event.altKey) return;
      if ((event.key === "q" || event.key === "Q") && !isEditableTarget(event.target) && !event.composedPath?.().includes(host)) {
        const current = activeQuote || resolveSelectionQuote(getSelectionRange());
        if (current && canReply(state.detail) && !state.detail.replyBusy) {
          event.preventDefault();
          hideQuoteBar();
          clearReaderSelection();
          void replyTo(current.floor, current.quote);
        }
      }
    });
    if (navigation.readerRoute(location.pathname)) showReader();
    window.addEventListener("pagehide", () => hideReader(false, true));
    window.addEventListener("pageshow", syncNativeLayout);
    window.addEventListener("storage", event => {
      if (event.key !== "linux-do-reader-challenge" && event.key !== null) return;
      const active = forum.requestQueue?.activeChallenge?.();
      if (!active && (state.listChallenge || state.topicChallenge || state.detail?.moreChallenge ||
          event.oldValue)) {
        state.challengeCleared = true;
      } else if (active) {
        state.challengeCleared = false;
      }
      if (state.onScreen && root) renderChallengeBanner();
    });
    window.addEventListener("hashchange", () => { if (requestedURL()) openFromURL(); });
  }

  startPreloadCapture();
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initialize, { once: true });
  else initialize();
})();
