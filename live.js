(() => {
  const requestType = "linux-do-reader:native-request";
  const responseType = "linux-do-reader:native-response";
  const id = value => Number.isSafeInteger(value) && value > 0;
  const uniqueId = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  // This client never fetches or publishes a reply. The MAIN-world adapter only
  // reads preloaded native context and opens Discourse's own composer.
  class NativeClient {
    constructor({ window: target = globalThis.window, timeout = 8000 } = {}) {
      this.window = target;
      this.timeout = timeout;
      this.clientId = uniqueId();
      this.pending = new Map();
      this.receive = event => {
        const message = event.data;
        if (event.source !== target || event.origin !== target.location.origin || message?.clientId !== this.clientId) return;
        if (message.type === responseType) {
          const pending = this.pending.get(message.requestId);
          if (!pending) return;
          this.pending.delete(message.requestId);
          clearTimeout(pending.timer);
          if (message.ok) pending.resolve(message.result);
          else {
            const detail = message.error;
            const error = new Error(typeof detail === "string" ? detail : detail?.message || "原站功能暂不可用。");
            if (detail && typeof detail === "object") Object.assign(error, detail);
            pending.reject(error);
          }
        }
      };
      target.addEventListener("message", this.receive);
    }

    send(action, payload, requestId) {
      this.window.postMessage({ type: requestType, clientId: this.clientId, requestId, action, payload }, this.window.location.origin);
    }

    request(action, payload = {}) {
      if (this.closed || this.window.location.pathname !== "/") return Promise.reject(new Error("阅读器仅在 Linux.do 首页启用。"));
      const requestId = uniqueId();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(requestId);
          reject(new Error("原站功能尚未就绪，请重试或在原站打开话题。"));
        }, this.timeout);
        this.pending.set(requestId, { resolve, reject, timer });
        try { this.send(action, payload, requestId); }
        catch (error) { clearTimeout(timer); this.pending.delete(requestId); reject(error); }
      });
    }

    context() { return this.request("context"); }
    reply(topic, post, quote) {
      const payload = { topic, post: post || null };
      if (quote) payload.quote = quote;
      return this.request("reply", payload);
    }

    cancelReply(topicId) {
      if (this.closed || !id(topicId)) return;
      this.send("cancel-reply", { topicId });
    }

    close() {
      if (this.closed) return;
      this.send("dispose", {});
      this.closed = true;
      this.window.removeEventListener("message", this.receive);
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new DOMException("Reader closed", "AbortError"));
      }
      this.pending.clear();
    }
  }

  globalThis.LDLive = Object.freeze({ NativeClient });
})();
