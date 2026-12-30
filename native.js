(() => {
  "use strict";
  const origin = "https://linux.do";
  if (location.origin !== origin || window.__LDReaderNativeReady) return;
  window.__LDReaderNativeReady = true;

  const requestType = "linux-do-reader:native-request";
  const responseType = "linux-do-reader:native-response";
  let eventService, routerService, routeEpoch = 0;
  let replySession, saveGuard, openingToken;
  const pendingReplies = new Map();
  const home = () => location.pathname === "/";
  const positive = value => Number.isSafeInteger(value) && value > 0;
  const token = value => typeof value === "string" && value.length > 0 && value.length <= 160 && !/[\u0000-\u001f\u007f]/.test(value);
  const identifier = value => token(value) || positive(value);

  class NativeError extends Error {
    constructor(code, message) { super(message); this.code = code; }
  }

  function requireModule(name) {
    const loader = window.require;
    if (typeof loader !== "function") return null;
    try { return loader(name); } catch { return null; }
  }

  function owner() {
    // Discourse's inject-objects initializer sets the fallback owner. The
    // fallback is required: @ember/owner.getOwner() cannot find a bare window.
    const module = requireModule("discourse/lib/get-owner");
    try {
      const value = module?.getOwnerWithFallback?.() || window.Discourse?.__container__ || window.Discourse;
      return typeof value?.lookup === "function" ? value : null;
    } catch { return null; }
  }

  function lookup(container, name) {
    try { return container?.lookup(name); } catch { return null; }
  }

  function get(model, key) {
    if (typeof model?.get === "function") return model.get(key);
    return key.split(".").reduce((value, part) => value?.[part], model);
  }

  function pick(value, fields) {
    const result = {};
    if (!value || typeof value !== "object") return result;
    for (const key of fields) {
      const item = get(value, key);
      if (typeof item === "string") result[key] = item.slice(0, 4096);
      else if (typeof item === "boolean" || item === null) result[key] = item;
      else if (typeof item === "number" && Number.isFinite(item)) result[key] = item;
    }
    return result;
  }

  const userFields = ["id", "username", "name", "display_username", "avatar_template", "admin", "moderator", "staff", "whisperer", "trust_level"];
  const publicUser = value => pick(value, userFields);

  function post(message) {
    try { window.postMessage(message, origin); } catch { /* A page can disappear during delivery. */ }
  }

  function restoreSaveGuard() {
    const guard = saveGuard;
    saveGuard = null;
    if (!guard) return;
    guard.active = false;
    // Do not overwrite a plugin's later save wrapper. If it still delegates to
    // ours, our now-inactive wrapper transparently calls the original method.
    try {
      if (guard.composer.save !== guard.wrapper) return;
      if (guard.descriptor) Object.defineProperty(guard.composer, "save", guard.descriptor);
      else delete guard.composer.save;
    } catch { /* A changed descriptor may forbid restoration; inactive is safe. */ }
  }

  function guardSave(composer, model, clientId) {
    if (saveGuard?.composer === composer && saveGuard.model === model && saveGuard.clientId === clientId) return;
    restoreSaveGuard();
    const original = composer.save;
    if (typeof original !== "function") throw new NativeError("COMPOSER_UNAVAILABLE", "原站提交接口不兼容，请使用原版页面回复。");
    const guard = { composer, model, clientId, topicId: get(model, "topic.id"), original, descriptor: Object.getOwnPropertyDescriptor(composer, "save"), epoch: routeEpoch, active: true };
    guard.wrapper = function (...args) {
      if (guard.active && this === composer && this.model !== model && saveGuard === guard) restoreSaveGuard();
      if (guard.active && home() && routeEpoch === guard.epoch && this === composer && this.model === model) {
        if (replySession?.clientId === clientId) {
          replySession.topicId = get(model, "topic.id");
          replySession.postId = get(model, "post.id");
        }
        // Discourse save(false, {jump:false}) recurses into this.save(true)
        // without forwarding options on the homepage. Keep native this/force,
        // permissions, slow-mode checks and confirmation flow completely intact.
        // Only the owned native session's jump option is supplied again.
        const next = [...args];
        next[1] = { ...(args[1] || {}), jump: false };
        return Reflect.apply(original, this, next);
      }
      return Reflect.apply(original, this, args);
    };
    try {
      const descriptor = guard.descriptor;
      Object.defineProperty(composer, "save", descriptor && !descriptor.configurable
        ? { ...descriptor, value: guard.wrapper }
        : { value: guard.wrapper, writable: true, configurable: true, enumerable: descriptor?.enumerable || false });
    } catch { guard.active = false; throw new NativeError("COMPOSER_UNSUPPORTED", "无法安全保留首页，请使用原版页面回复。"); }
    saveGuard = guard;
  }

  function cancelReply(clientId, topicId) {
    const token = pendingReplies.get(clientId);
    if (token && (topicId == null || token.topicId === topicId)) token.cancelled = true;
    if (saveGuard?.clientId === clientId && (topicId == null || saveGuard.topicId === topicId)) restoreSaveGuard();
    if (replySession?.clientId === clientId && (topicId == null || replySession.topicId === topicId)) replySession = null;
  }

  function dispose(clientId) {
    cancelReply(clientId);
    return { disposed: true };
  }

  function cleanup() {
    routeEpoch++;
    for (const token of pendingReplies.values()) token.cancelled = true;
    restoreSaveGuard();
    replySession = null;
  }

  function onRouteChanged() { if (!home()) cleanup(); }

  function onComposerWillOpen() {
    // UI hooks may arrive after our open() promise. The same native model is
    // still our session; only an actual model replacement relinquishes it.
    if (saveGuard && saveGuard.composer.model === saveGuard.model) return;
    restoreSaveGuard();
    replySession = null;
  }

  function attachEvents(container) {
    const service = lookup(container, "service:app-events");
    if (service && service !== eventService && typeof service.on === "function" && typeof service.off === "function") {
      detachEvents();
      eventService = service;
      service.on("page:changed", onRouteChanged);
      service.on("composer:will-open", onComposerWillOpen);
    }
    const router = lookup(container, "service:router");
    if (router && router !== routerService && typeof router.on === "function" && typeof router.off === "function") {
      routerService?.off("routeDidChange", onRouteChanged);
      routerService = router;
      router.on("routeDidChange", onRouteChanged);
    }
  }

  function detachEvents() {
    if (eventService) {
      eventService.off("page:changed", onRouteChanged);
      eventService.off("composer:will-open", onComposerWillOpen);
      eventService = null;
    }
    routerService?.off("routeDidChange", onRouteChanged);
    routerService = null;
  }

  function preload(key) {
    const store = requireModule("discourse/lib/preload-store")?.default;
    try {
      const value = store?.get?.(key);
      if (value !== undefined && value !== null) return value;
      const el = document.getElementById("data-preloaded");
      const raw = el?.textContent?.trim() ? el.textContent : (el?.dataset?.preloaded || el?.getAttribute?.("data-preloaded") || "{}");
      const data = JSON.parse(raw);
      return typeof data[key] === "string" ? JSON.parse(data[key]) : data[key];
    } catch { return null; }
  }

  const emojiSettingFields = [
    "emoji_set",
    "enable_emoji",
    "discourse_reactions_reaction_for_like",
    "discourse_reactions_enabled_reactions",
    "discourse_reactions_allow_any_emoji"
  ];
  const maxCustomEmojis = 2000;

  function readSettings(container) {
    return lookup(container, "service:site-settings") || preload("siteSettings") || {};
  }

  function normalizeCustomEmojiEntry(name, entry, fallbackGroup) {
    if (typeof name !== "string") return null;
    const cleanName = name.trim().slice(0, 120);
    if (!cleanName) return null;
    const rawUrl = typeof entry === "string" ? entry : entry?.url;
    if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
    const url = rawUrl.trim().slice(0, 4096);
    const rawGroup = typeof entry?.group === "string" && entry.group.trim() ? entry.group.trim() : fallbackGroup;
    return rawGroup ? { name: cleanName, url, group: rawGroup.slice(0, 120) } : { name: cleanName, url };
  }

  function appendCustomEmoji(list, seen, name, entry, fallbackGroup) {
    if (list.length >= maxCustomEmojis) return;
    const normalized = normalizeCustomEmojiEntry(name, entry, fallbackGroup);
    if (!normalized) return;
    const key = normalized.name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    list.push(normalized);
  }

  function readCustomEmojis(settings) {
    const list = [];
    const seen = new Set();
    const raw = preload("customEmoji");
    if (Array.isArray(raw)) {
      for (const entry of raw) appendCustomEmoji(list, seen, entry?.name, entry, "表情");
    } else if (raw && typeof raw === "object") {
      for (const [name, entry] of Object.entries(raw)) appendCustomEmoji(list, seen, name, entry, "表情");
    }
    if (list.length) return list;

    const emojiModule = requireModule("pretty-text/emoji");
    if (typeof emojiModule?.isCustomEmoji !== "function" || typeof emojiModule?.buildEmojiUrl !== "function") return list;
    const getUrlMod = requireModule("discourse/lib/get-url");
    const getURL = getUrlMod?.getURLWithCDN || getUrlMod?.default || (value => value);
    const opts = {
      getURL,
      emojiSet: typeof settings?.emoji_set === "string" && settings.emoji_set ? settings.emoji_set : "twemoji",
      enableEmojiShortcuts: true,
      externalEmojiUrl: typeof settings?.external_emoji_url === "string" ? settings.external_emoji_url : ""
    };
    const candidates = [];
    try {
      const searched = emojiModule.emojiSearch?.("");
      if (Array.isArray(searched)) candidates.push(...searched);
    } catch { /* Missing search index still allows checking configured reaction ids. */ }
    if (typeof settings?.discourse_reactions_enabled_reactions === "string") {
      candidates.push(...settings.discourse_reactions_enabled_reactions.split("|"));
    }
    if (typeof settings?.discourse_reactions_reaction_for_like === "string") {
      candidates.push(settings.discourse_reactions_reaction_for_like);
    }
    for (const candidate of candidates) {
      if (list.length >= maxCustomEmojis) break;
      const name = typeof candidate === "string" ? candidate.trim() : "";
      if (!name || seen.has(name.toLowerCase())) continue;
      let isCustom = false;
      try { isCustom = !!emojiModule.isCustomEmoji(name); } catch { isCustom = false; }
      if (!isCustom) continue;
      let url = null;
      try { url = emojiModule.buildEmojiUrl(name, opts); } catch { url = null; }
      if (typeof url === "string" && url.trim()) appendCustomEmoji(list, seen, name, url, "自定义");
    }
    return list;
  }

  function context() {
    const container = owner();
    if (container) attachEvents(container);
    const currentUser = lookup(container, "service:current-user") || preload("currentUser");
    const site = lookup(container, "service:site") || preload("site") || {};
    const settings = readSettings(container);
    const categories = get(site, "categories") || [];
    const tags = get(site, "top_tags") || get(site, "tags") || [];
    return {
      user: currentUser && positive(get(currentUser, "id")) ? {
        ...publicUser(currentUser),
        visibleGroups: Array.isArray(get(currentUser, "visibleGroups") || get(currentUser, "groups"))
          ? (get(currentUser, "visibleGroups") || get(currentUser, "groups")).slice(0, 1000).map(group => pick(group, ["id", "name"])) : []
      } : null,
      categories: Array.isArray(categories) ? categories.slice(0, 1000).map(category => pick(category, ["id", "name", "slug", "color", "text_color", "parent_category_id", "position", "description_text", "read_restricted"])) : [],
      tags: Array.isArray(tags) ? tags.slice(0, 1000).map(tag => typeof tag === "string" ? { name: tag.slice(0, 256) } : pick(tag, ["id", "name", "slug", "count", "topic_count"])) : [],
      siteSettings: pick(settings, emojiSettingFields),
      customEmoji: readCustomEmojis(settings)
    };
  }

  const quoteMaxLength = 16000;

  function normalizeQuoteInput(raw) {
    if (raw == null) return null;
    if (!raw || typeof raw !== "object" || typeof raw.text !== "string") {
      throw new NativeError("INVALID_QUOTE", "无法引用当前选中的内容。");
    }
    const text = raw.text.replace(/\r\n?/g, "\n").trim();
    if (!text || text.length > quoteMaxLength) {
      throw new NativeError("INVALID_QUOTE", "无法引用当前选中的内容。");
    }
    let username;
    if (raw.username != null) {
      if (typeof raw.username !== "string") throw new NativeError("INVALID_QUOTE", "无法引用当前选中的内容。");
      const trimmed = raw.username.trim();
      if (!token(trimmed) || /[\s",\]]/.test(trimmed)) throw new NativeError("INVALID_QUOTE", "无法引用当前选中的内容。");
      username = trimmed;
    }
    let post;
    if (raw.post != null) {
      if (!positive(raw.post)) throw new NativeError("INVALID_QUOTE", "无法引用当前选中的内容。");
      post = raw.post;
    }
    let topic;
    if (raw.topic != null) {
      if (!positive(raw.topic)) throw new NativeError("INVALID_QUOTE", "无法引用当前选中的内容。");
      topic = raw.topic;
    }
    return {
      text,
      ...(username ? { username } : {}),
      ...(post ? { post } : {}),
      ...(topic ? { topic } : {}),
      ...(raw.full === true ? { full: true } : {})
    };
  }

  function buildQuoteBlock(post, quote) {
    const quoteTarget = {
      username: post.username,
      name: post.name,
      post_number: post.post_number,
      topic_id: post.topic_id || post.topic?.id
    };
    const opts = {
      ...(quote.username ? { username: quote.username } : {}),
      ...(quote.post ? { post: quote.post } : {}),
      ...(quote.topic ? { topic: quote.topic } : {}),
      ...(quote.full ? { full: true } : {})
    };
    const nativeBuildQuote = requireModule("discourse/lib/quote")?.buildQuote;
    if (typeof nativeBuildQuote === "function") {
      try {
        const built = nativeBuildQuote(quoteTarget, quote.text, opts);
        if (typeof built === "string" && built.trim()) return built;
      } catch { /* Fallback to canonical Discourse quote formatting below. */ }
    }
    const author = String(opts.username || quoteTarget.username || "").replace(/["\],\r\n]/g, "").trim();
    if (!author) throw new NativeError("INVALID_QUOTE", "无法确定被引用楼层的作者。");
    const postNumber = positive(opts.post) ? opts.post : quoteTarget.post_number;
    const topicId = positive(opts.topic) ? opts.topic : quoteTarget.topic_id;
    const params = [author, `post:${postNumber}`, `topic:${topicId}`];
    if (opts.full) params.push("full:true");
    return `[quote="${params.join(", ")}"]\n${quote.text}\n[/quote]\n\n`;
  }

  function appendQuoteToReply(existing, quotedText) {
    if (typeof existing !== "string" || !existing) return quotedText;
    const separator = existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
    return `${existing}${separator}${quotedText}`;
  }

  async function reply(clientId, payload, requestToken) {
    const input = payload?.topic;
    if (!positive(input?.id)) throw new NativeError("INVALID_TOPIC", "无法确定回复的话题，请重新打开帖子。");
    const container = owner();
    const currentUser = lookup(container, "service:current-user");
    if (!currentUser) {
      // Invoke the site's actual login control rather than guessing an Ember
      // login service API or navigating the reader to a different route.
      const control = document.querySelector("button.login-button");
      if (control && !control.disabled && typeof control.click === "function") { control.click(); return { opened: false, login: true }; }
      throw new NativeError("LOGIN_REQUIRED", "请先在 Linux.do 原版登录，再回复话题。");
    }
    if (input.details?.can_create_post !== true) {
      throw new NativeError("REPLY_FORBIDDEN", input.archived ? "该话题已归档，当前账号不能回复。" : input.closed ? "该话题已关闭，当前账号不能回复。" : "当前账号没有回复该话题的权限。");
    }
    const settings = readSettings(container);
    if (settings?.site_archived === true) throw new NativeError("SITE_ARCHIVED", "原站当前只读，不能回复。");
    const composer = lookup(container, "service:composer") || lookup(container, "controller:composer");
    const store = lookup(container, "service:store");
    const Composer = requireModule("discourse/models/composer")?.default;
    const Draft = requireModule("discourse/models/draft")?.default;
    const saveDescriptor = composer && Object.getOwnPropertyDescriptor(composer, "save");
    const protectedSave = saveDescriptor && !saveDescriptor.configurable && (!Object.hasOwn(saveDescriptor, "value") || !saveDescriptor.writable);
    if (!composer || typeof composer.open !== "function" || typeof composer.save !== "function" || protectedSave || (!saveDescriptor && !Object.isExtensible(composer)) || typeof store?.createRecord !== "function" || !Composer?.REPLY || !Composer?.OPEN) {
      throw new NativeError("COMPOSER_UNAVAILABLE", "原站编辑器尚未就绪，请使用原版页面回复。");
    }
    if (get(composer.model, "loading") === true || get(composer.model, "isSaving") === true || (Composer.SAVING && get(composer.model, "composeState") === Composer.SAVING)) {
      throw new NativeError("COMPOSER_BUSY", "原版编辑器正在处理提交，请稍候再回复。");
    }
    if (!token(input.draft_key) || !Number.isSafeInteger(input.draft_sequence) || input.draft_sequence < 0) {
      throw new NativeError("DRAFT_UNAVAILABLE", "原站草稿状态未就绪，请更新帖子后再回复。");
    }
    const target = payload.post;
    if (target != null && (!positive(target.id) || !positive(target.post_number) || (target.topic_id != null && target.topic_id !== input.id))) {
      throw new NativeError("INVALID_POST", "回复楼层与当前话题不符。");
    }
    if (target?.deleted_at || target?.user_deleted || target?.hidden) throw new NativeError("POST_UNAVAILABLE", "该楼层已删除或隐藏，请回复话题而非该楼层。");
    let quotedText = null;
    if (payload?.quote != null) {
      if (!target || !token(target.username)) throw new NativeError("INVALID_QUOTE", "无法引用当前选中的内容。");
      const quote = normalizeQuoteInput(payload.quote);
      quotedText = buildQuoteBlock({ ...target, topic_id: target.topic_id || input.id }, quote);
    }
    const epoch = routeEpoch;
    // Discourse's cached-record hydration consumes attrs in place, including
    // deleting unchanged draft_key/draft_sequence. Never read request identity
    // back from the object given to store.createRecord().
    const topicId = input.id, draftKey = input.draft_key, draftSequence = input.draft_sequence;
    requestToken.topicId = topicId;
    const ensureCurrent = () => {
      if (!home() || epoch !== routeEpoch) throw new NativeError("LEFT_HOMEPAGE", "已离开首页，取消阅读器回复会话。");
      if (requestToken.cancelled) throw new NativeError("REPLY_CANCELLED", "已关闭或切换阅读区，取消打开原版编辑器。");
    };
    ensureCurrent();
    const topic = store.createRecord("topic", { ...input, details: { ...input.details } });
    if (get(topic, "details.can_create_post") !== true) throw new NativeError("REPLY_FORBIDDEN", "原站不允许当前账号回复该话题。");
    if (input.post_stream && typeof get(topic, "postStream")?.updateFromJson === "function") get(topic, "postStream").updateFromJson(input.post_stream);
    const targetPost = target && target.post_number > 1 ? store.createRecord("post", { ...pick(target, ["id", "topic_id", "post_number", "username", "name", "display_username", "user_id", "avatar_template", "post_type", "reply_to_post_number"]), topic }) : null;
    const opts = { action: Composer.REPLY, topic, draftKey, draftSequence, skipJumpOnSave: true };
    if (targetPost) opts.post = targetPost;
    attachEvents(container);
    eventService?.trigger("page:compose-reply", topic);
    ensureCurrent();
    // Match the native reply action: a persisted draft must be restored before
    // open; a malformed or unrecognized draft is never cleared automatically.
    const model = composer.model;
    const sameReply = get(model, "topic.id") === topicId && get(model, "action") === Composer.REPLY && get(model, "draftKey") === draftKey;
    if (sameReply && typeof model?.setProperties === "function") {
      // Closing and collapsing are different native lifecycles: close() clears
      // model; collapse() keeps it in DRAFT at 40px. The site's reopen action
      // restores the saved height without reloading/replacing the unsaved body.
      const composeState = get(model, "composeState");
      if (quotedText) {
        if (composeState === Composer.DRAFT) {
          if (typeof composer.openIfDraft !== "function") throw new NativeError("COMPOSER_UNSUPPORTED", "原版草稿暂不能安全展开，请在原版页面继续回复。");
          ensureCurrent();
          if (composer.model !== model) throw new NativeError("COMPOSER_BUSY", "原版编辑器已切换，请重新选择回复。");
          model.setProperties({ reply: appendQuoteToReply(get(model, "reply"), quotedText) });
          composer.openIfDraft();
        } else if ([Composer.OPEN, Composer.FULLSCREEN].filter(Boolean).includes(composeState)) {
          ensureCurrent();
          if (composer.model !== model) throw new NativeError("COMPOSER_BUSY", "原版编辑器已切换，请重新选择回复。");
          if (typeof eventService?.trigger === "function") eventService.trigger("composer:insert-block", quotedText);
          else model.setProperties({ reply: appendQuoteToReply(get(model, "reply"), quotedText) });
        } else {
          throw new NativeError("COMPOSER_BUSY", "原版编辑器状态正在变化，请稍候再回复。");
        }
      } else {
        if (composeState === Composer.DRAFT) {
          if (typeof composer.openIfDraft !== "function") throw new NativeError("COMPOSER_UNSUPPORTED", "原版草稿暂不能安全展开，请在原版页面继续回复。");
          composer.openIfDraft();
        } else if (![Composer.OPEN, Composer.FULLSCREEN].filter(Boolean).includes(composeState)) {
          throw new NativeError("COMPOSER_BUSY", "原版编辑器状态正在变化，请稍候再回复。");
        }
        ensureCurrent();
        if (composer.model !== model) throw new NativeError("COMPOSER_BUSY", "原版编辑器已切换，请重新选择回复。");
        model.setProperties({ post: targetPost });
        // New Discourse models store reply_to_* independently from post; changing
        // only post leaves the outgoing reply aimed at the previous floor.
        if (typeof model.setReplyTo === "function") model.setReplyTo(targetPost?.post_number, targetPost && { ...pick(targetPost, ["username", "name", "avatar_template"]), id: get(targetPost, "user_id") });
      }
      if (typeof composer.set === "function") composer.set("skipJumpOnSave", true);
      else composer.skipJumpOnSave = true;
    } else {
      if (typeof Draft?.get !== "function") throw new NativeError("DRAFT_UNAVAILABLE", "原站草稿接口不可用，请使用原版页面回复，避免覆盖已有草稿。");
      requestToken.phase = "draft";
      const draft = await Draft.get(opts.draftKey);
      ensureCurrent();
      if (Number.isSafeInteger(draft?.draft_sequence) && draft.draft_sequence >= 0) opts.draftSequence = draft.draft_sequence;
      if (draft?.draft) {
        let data;
        try { data = typeof draft.draft === "string" ? JSON.parse(draft.draft) : draft.draft; } catch { throw new NativeError("INVALID_DRAFT", "原版草稿无法读取，请在原版处理；阅读器不会覆盖或删除它。"); }
        if (!data || typeof data !== "object" || typeof data.reply !== "string") throw new NativeError("INVALID_DRAFT", "原版草稿格式不兼容，请在原版处理；阅读器不会覆盖或删除它。");
        if (typeof Composer.isEditDraft === "function" && Composer.isEditDraft(data)) {
          if (quotedText) throw new NativeError("DRAFT_CONFLICT", "已有编辑中的原版草稿，请先在原版处理后再引用。");
          opts.reply = data.reply;
          if (typeof data.whisper === "boolean") opts.whisper = data.whisper;
          opts.draft = data;
        } else if (data.action && data.action !== Composer.REPLY) {
          throw new NativeError("DRAFT_CONFLICT", "已有其它操作的原版草稿，请先在原版处理。");
        } else {
          // Native loadDraft restores all registered fields, including reply
          // target, typing time and plugin metadata. Body-only restoration
          // would overwrite those fields on the next native autosave.
          const nextReply = quotedText ? appendQuoteToReply(data.reply, quotedText) : data.reply;
          opts.reply = nextReply;
          if (typeof data.whisper === "boolean") opts.whisper = data.whisper;
          opts.draft = { ...data, action: Composer.REPLY, ...(quotedText ? { reply: nextReply } : {}) };
        }
      } else if (quotedText) {
        opts.quote = quotedText;
      }
      requestToken.phase = "composer";
      await composer.open(opts); // The original service owns discard/dirty-draft confirmations.
    }
    ensureCurrent();
    const opened = get(composer.model, "topic.id") === topicId && [Composer.OPEN, Composer.FULLSCREEN].filter(Boolean).includes(get(composer.model, "composeState"));
    if (opened) {
      guardSave(composer, composer.model, clientId);
      replySession = { clientId, topicId, postId: get(composer.model, "post.id"), epoch };
    }
    return { opened };
  }

  function isChallengeError(error, status) {
    try {
      const xhr = error?.jqXHR || error;
      const mitigated = xhr?.getResponseHeader?.("cf-mitigated") || xhr?.getResponseHeader?.("CF-Mitigated");
      if (typeof mitigated === "string" && /\bchallenge\b/i.test(mitigated)) return true;
      const text = typeof xhr?.responseText === "string" ? xhr.responseText : "";
      if (!text || ![403, 429, 503].includes(status)) return false;
      const contentType = xhr?.getResponseHeader?.("content-type") || xhr?.getResponseHeader?.("Content-Type") || "";
      const looksHTML = /text\/html|application\/xhtml/i.test(contentType) || /^\s*</.test(text);
      if (!looksHTML) return false;
      return /(?:\/cdn-cgi\/challenge-platform\/|\b_cf_chl_opt\b|\bcf-browser-verification\b|\bchallenge-(?:running|error-title|form)\b|\bcf-turnstile\b|\bcf_chl_prog\b)/i.test(text);
    } catch { return false; }
  }

  async function onMessage(event) {
    if (event.source !== window || event.origin !== origin) return;
    const data = event.data;
    if (!data || data.type !== requestType || !token(data.clientId)) return;
    if (data.action !== "cancel-reply" && data.action !== "dispose" && !identifier(data.requestId)) return;
    let result, replyPhase;
    try {
      // Cleanup actions remain valid after navigation; every other action is
      // strictly the exact homepage, including /topic, /t and /latest exclusions.
      if (data.action !== "cancel-reply" && data.action !== "dispose" && !home()) { cleanup(); throw new NativeError("NOT_HOMEPAGE", "阅读器仅限 Linux.do 首页，其它页面保留原版。"); }
      switch (data.action) {
        case "context": result = context(); break;
        case "cancel-reply": {
          const topicId = positive(data.payload?.topicId) ? data.payload.topicId : undefined;
          if (topicId !== undefined) cancelReply(data.clientId, topicId);
          result = { cancelled: topicId !== undefined };
          break;
        }
        case "dispose": result = dispose(data.clientId); break;
        case "reply": {
          if (openingToken && (!openingToken.cancelled || openingToken.phase === "composer")) throw new NativeError("COMPOSER_BUSY", "正在打开原版编辑器，请稍候再操作。");
          const token = { clientId: data.clientId, topicId: data.payload?.topic?.id, cancelled: false };
          openingToken = token;
          pendingReplies.set(data.clientId, token);
          try { result = await reply(data.clientId, data.payload, token); }
          finally {
            replyPhase = token.phase;
            if (pendingReplies.get(data.clientId) === token) pendingReplies.delete(data.clientId);
            if (openingToken === token) openingToken = null;
          }
          break;
        }
        default: throw new NativeError("UNKNOWN_ACTION", "不支持的阅读器原生操作。");
      }
      if (identifier(data.requestId)) post({ type: responseType, clientId: data.clientId, requestId: data.requestId, ok: true, result });
    } catch (error) {
      const statusValue = error?.status ?? error?.jqXHR?.status;
      const status = Number.isInteger(statusValue) && statusValue >= 400 && statusValue <= 599 ? statusValue : undefined;
      const challenge = !(error instanceof NativeError) && isChallengeError(error, status);
      const failure = error instanceof NativeError ? { code: error.code, message: error.message }
        : challenge ? { code: "CF_CHALLENGE", challenge: true, message: "原站触发了 Cloudflare 人机验证，请前往原站完成验证后再打开编辑器。" }
        : { code: "NATIVE_UNAVAILABLE", message: status === 429 ? "原站限流，已停止打开编辑器，请稍后手动重试。" : "原站编辑器暂不可用，请手动重试或使用原版页面。" };
      if (status) {
        failure.status = status;
        if (data.action === "reply") failure.requestSource = replyPhase === "draft" ? "draft" : "composer";
      }
      if (!challenge && (status === 429 || [502, 503, 504].includes(status))) {
        // Read the already received native AJAX headers. No retry, timer or
        // separate request is introduced; the isolated queue owns the cooldown.
        try {
          const xhr = error?.jqXHR || error;
          const header = xhr?.getResponseHeader?.("Retry-After")?.trim();
          const now = Date.now();
          const serverDate = Date.parse(xhr?.getResponseHeader?.("Date"));
          const seconds = typeof header === "string" && /^\d+(?:\.\d+)?$/.test(header) ? Number(header) : NaN;
          const date = header ? Date.parse(header) : NaN;
          const ms = Number.isFinite(seconds) ? Math.ceil(seconds * 1000) : Number.isFinite(date) ? Math.max(0, date - (Number.isFinite(serverDate) ? serverDate : now)) : NaN;
          if (Number.isSafeInteger(ms) && ms >= 0 && Number.isSafeInteger(now + ms)) { failure.retryAfter = ms; failure.retryAt = now + ms; }
        } catch { /* Missing headers are left to the queue's documented fallback. */ }
      }
      if (identifier(data.requestId)) post({ type: responseType, clientId: data.clientId, requestId: data.requestId, ok: false, error: failure });
    }
  }

  window.addEventListener("message", onMessage);
  window.addEventListener("popstate", onRouteChanged);
  window.addEventListener("hashchange", onRouteChanged);
  window.addEventListener("pagehide", () => { cleanup(); detachEvents(); });
  // Navigation API catches same-document pushState before the Ember page event;
  // it is optional, and no history/router/global transport methods are patched.
  window.navigation?.addEventListener?.("navigate", event => {
    try { if (new URL(event.destination.url).pathname !== "/") cleanup(); } catch { cleanup(); }
  });
})();
