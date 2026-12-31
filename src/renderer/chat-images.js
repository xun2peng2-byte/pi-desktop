"use strict";

// 只在图片接近视口时请求文件。历史分页、流式重绘和会话切换都会移除节点，
// 每张图独立释放自己的预览令牌，不影响侧栏和同一文件的其他预览。
(() => {
  const observeIn = (root) => new IntersectionObserver((entries, observer) => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting || !target.isConnected) continue;
      observer.unobserve(target);
      target.loadImage();
    }
  }, { root, rootMargin: "500px 0px" });
  const nearby = observeIn(els.chat);
  const side = observeIn(document.querySelector(".side-log"));

  class ChatImage extends HTMLElement {
    connectedCallback() {
      if (this.active || !this.closest(".assistant-body, .user-copy") || !this.dataset.src) return;
      this.active = true;
      this.cwd = state.cwd;
      const src = this.dataset.src;
      if (/^https:\/\//i.test(src)) {
        let url;
        try { url = new URL(src); } catch { this.textContent = "无效的图片地址"; return; }
        this.showAction("加载网络图片 · " + url.host, src);
        return;
      }
      this.textContent = this.dataset.alt;
      (this.closest(".side-log") ? side : nearby).observe(this);
    }

    disconnectedCallback() {
      // 同一帧内在聊天列表中移动节点时保留已经加载的图片。
      queueMicrotask(() => {
        if (this.isConnected) return;
        nearby.unobserve(this);
        side.unobserve(this);
        this.active = false;
        this.request = null;
        this.release();
      });
    }

    release() {
      if (this.token) api.previewRelease(this.token);
      this.token = null;
    }

    showAction(label, title) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "chat-image-action";
      button.textContent = label;
      button.title = title;
      button.addEventListener("click", () => this.loadImage(), { once: true });
      this.replaceChildren(button);
    }

    async loadImage() {
      const request = this.request = {};
      const current = () => this.isConnected && this.request === request;
      const { src, alt } = this.dataset;
      this.textContent = "正在加载图片…";
      const remote = /^https:\/\//i.test(src);
      const data = /^data:image\/(?:png|jpeg|gif|webp|avif|bmp);base64,/i.test(src);
      try {
        let url = src;
        let localFile;
        if (!remote && !data) {
          const result = await api.previewChatImage(src, this.cwd);
          if (!result.ok) throw new Error(result.error);
          if (!current()) { api.previewRelease(result.token); return; }
          this.token = result.token;
          url = result.url;
          localFile = result.resolved;
        }
        const img = new Image();
        img.alt = alt;
        img.referrerPolicy = "no-referrer";
        if (!data) img.crossOrigin = "anonymous";
        img.src = url;
        await img.decode();
        if (!current()) return;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "message-image-trigger";
        button.dataset.imagePreview = "";
        button.setAttribute("aria-label", "放大查看 " + alt);
        button.appendChild(img);
        this.replaceChildren(button);
        if (localFile && this.closest("#chat .assistant-body")) {
          button.dataset.resolved = localFile;
          const attach = document.createElement("button");
          attach.type = "button";
          attach.dataset.outputAction = "attach";
          attach.dataset.tip = "引用到下一条消息";
          attach.textContent = "引用图片";
          this.append(attach);
        }
        if (els.chat.contains(this)) scrollToBottom();
      } catch (error) {
        // 节点重新挂载后，旧请求的解码错误不能释放新请求的预览或覆盖新图。
        if (!current()) return;
        this.release();
        this.showAction(alt + " · 加载失败，点击重试", (data ? "" : src + "\n") + error.message);
        if (remote) {
          const link = document.createElement("a");
          link.href = src;
          link.textContent = "打开原图";
          this.append(" ", link);
        }
      }
    }
  }
  customElements.define("pi-chat-image", ChatImage);
})();
