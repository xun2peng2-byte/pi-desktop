"use strict";

(() => {
  const overlay = els.imagePreviewOverlay;
  const stage = els.imagePreviewStage;
  const image = els.imagePreviewImage;
  const closeButton = els.imagePreviewClose;
  const copyButton = $("image-preview-copy");
  const saveButton = $("image-preview-save");
  const zoomIn = $("image-preview-zoom-in");
  const zoomOut = $("image-preview-zoom-out");
  const scaleInput = $("image-preview-scale");
  const status = $("image-preview-status");
  const gallery = $("image-preview-gallery");
  const position = $("image-preview-index");
  const caption = $("image-preview-caption");
  let slides = [];
  let index = 0;
  const ZOOM_FACTOR = 1.25;
  const PERCENT = 100;
  const DRAG_THRESHOLD = 4;
  let scale = 1;
  let fitting = true;
  let returnFocus = null;
  let drag = null;
  let dragged = false;

  function fitScale() {
    if (!image.naturalWidth || !image.naturalHeight) return 1;
    return Math.min(1, stage.clientWidth / image.naturalWidth, stage.clientHeight / image.naturalHeight);
  }

  function setScale(value) {
    if (!image.naturalWidth) return;
    scale = value;
    image.style.width = `${image.naturalWidth * scale}px`;
    image.style.height = `${image.naturalHeight * scale}px`;
    scaleInput.value = String(Math.round(scale * PERCENT));
    stage.scrollLeft = (stage.scrollWidth - stage.clientWidth) / 2;
    stage.scrollTop = (stage.scrollHeight - stage.clientHeight) / 2;
    image.classList.toggle("is-pannable", stage.scrollWidth > stage.clientWidth || stage.scrollHeight > stage.clientHeight);
  }

  function fitImage() {
    fitting = true;
    setScale(fitScale());
  }

  function zoom(factor) {
    fitting = false;
    setScale(scale * factor);
  }

  function setReady(ready) {
    for (const control of [copyButton, saveButton, zoomIn, zoomOut, scaleInput]) control.disabled = !ready;
    image.style.visibility = ready ? "visible" : "hidden";
  }

  function open(trigger) {
    returnFocus = trigger;
    const group = trigger.closest(".assistant-body, .user-text, .tool-images");
    slides = group ? [...group.querySelectorAll("[data-image-preview]")].filter((el) => el.querySelector("img")) : [trigger];
    gallery.hidden = slides.length < 2;
    showSlide(slides.indexOf(trigger));
    overlay.classList.remove("hidden");
    closeButton.focus();
  }

  function showSlide(next) {
    index = (next + slides.length) % slides.length;
    const source = slides[index].querySelector("img");
    position.textContent = (index + 1) + " / " + slides.length;
    caption.textContent = source.alt;
    fitting = true;
    dragged = false;
    drag = null;
    status.textContent = "";
    setReady(false);
    image.style.removeProperty("width");
    image.style.removeProperty("height");
    const nextSrc = source.currentSrc || source.src;
    if (/^pi-preview:/i.test(nextSrc) || source.crossOrigin === "anonymous") image.crossOrigin = "anonymous";
    else image.removeAttribute("crossorigin");
    image.alt = source.alt || "图片预览";
    image.src = nextSrc;
  }

  function close() {
    overlay.classList.add("hidden");
    image.removeAttribute("src");
    slides = [];
    drag = null;
    if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    returnFocus = null;
  }

  function imageToPngDataUrl() {
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth || image.clientWidth || 512;
    canvas.height = image.naturalHeight || image.clientHeight || 512;
    canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png");
  }

  async function runAction(action) {
    status.textContent = "";
    try {
      let result;
      if (action === "copy") {
        // 以原始像素写入剪贴板，不复制缩放后的画面；浏览器负责解码 GIF/WebP 等格式。
        result = await api.copyImage(imageToPngDataUrl());
      } else {
        const payload = /^data:image\//i.test(image.src) ? image.src : imageToPngDataUrl();
        result = await api.saveImage(payload);
      }
      if (!result.ok) throw new Error(result.error);
      if (!result.cancelled) status.textContent = action === "copy" ? "已复制图像" : "已保存图像";
    } catch (error) {
      status.textContent = `${action === "copy" ? "复制" : "保存"}图像失败：${error.message}`;
    }
  }

  document.addEventListener("click", (event) => {
    const trigger = event.target.closest("[data-image-preview]");
    if (!trigger) return;
    event.preventDefault();
    open(trigger);
  });
  image.addEventListener("load", () => {
    setReady(true);
    fitImage();
  });
  image.addEventListener("error", () => {
    if (!image.hasAttribute("src")) return;
    setReady(false);
    status.textContent = "图片加载失败";
  });
  closeButton.addEventListener("click", close);
  $("image-preview-prev").addEventListener("click", () => showSlide(index - 1));
  $("image-preview-next").addEventListener("click", () => showSlide(index + 1));
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay || event.target === stage) close();
  });
  copyButton.addEventListener("click", () => runAction("copy"));
  saveButton.addEventListener("click", () => runAction("save"));
  zoomIn.addEventListener("click", () => zoom(ZOOM_FACTOR));
  zoomOut.addEventListener("click", () => zoom(1 / ZOOM_FACTOR));
  scaleInput.addEventListener("change", () => {
    if (!scaleInput.value || !scaleInput.reportValidity()) return;
    fitting = false;
    setScale(scaleInput.valueAsNumber / PERCENT);
  });
  image.addEventListener("click", () => {
    if (dragged) return;
    if (fitting) { fitting = false; setScale(1); }
    else fitImage();
  });
  image.addEventListener("contextmenu", async (event) => {
    event.preventDefault();
    if (copyButton.disabled) return;
    try {
      const result = await api.showImageContextMenu();
      if (!result.ok) throw new Error(result.error);
      if (result.action && !overlay.classList.contains("hidden")) await runAction(result.action);
    } catch (error) {
      status.textContent = `打开图像菜单失败：${error.message}`;
    }
  });
  image.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    dragged = false;
    drag = { x: event.clientX, y: event.clientY, left: stage.scrollLeft, top: stage.scrollTop };
    image.setPointerCapture(event.pointerId);
  });
  image.addEventListener("pointermove", (event) => {
    if (!drag) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (Math.hypot(dx, dy) > DRAG_THRESHOLD) dragged = true;
    stage.scrollLeft = drag.left - dx;
    stage.scrollTop = drag.top - dy;
  });
  image.addEventListener("lostpointercapture", () => { drag = null; });
  stage.addEventListener("wheel", (event) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    zoom(event.deltaY < 0 ? ZOOM_FACTOR : 1 / ZOOM_FACTOR);
  }, { passive: false });
  new ResizeObserver(() => {
    if (!overlay.classList.contains("hidden") && fitting) fitImage();
  }).observe(stage);

  function handleKey(event) {
    if (overlay.classList.contains("hidden")) return;
    event.stopImmediatePropagation();
    if (event.key === "Escape") { event.preventDefault(); close(); return; }
    if (event.key === "Tab") {
      const controls = [...overlay.querySelectorAll("button:not(:disabled), input:not(:disabled)")].filter((el) => el.getClientRects().length);
      const index = controls.indexOf(document.activeElement);
      const next = (index + (event.shiftKey ? -1 : 1) + controls.length) % controls.length;
      event.preventDefault();
      controls[next].focus();
      return;
    }
    if (event.target === scaleInput) {
      if (event.key === "Enter") scaleInput.blur();
      return;
    }
    if (slides.length > 1 && (event.key === "ArrowRight" || event.key === "ArrowLeft")) {
      event.preventDefault();
      showSlide(index + (event.key === "ArrowRight" ? 1 : -1));
      return;
    }
    const shortcuts = {
      "+": () => zoom(ZOOM_FACTOR), "=": () => zoom(ZOOM_FACTOR), "-": () => zoom(1 / ZOOM_FACTOR),
      "0": fitImage, "1": () => { fitting = false; setScale(1); },
    };
    if (shortcuts[event.key]) { event.preventDefault(); shortcuts[event.key](); }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c" && !copyButton.disabled) {
      event.preventDefault();
      runAction("copy");
    }
  }
  document.addEventListener("keydown", handleKey, true);
})();
