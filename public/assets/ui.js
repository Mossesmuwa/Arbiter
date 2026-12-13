import { $, h, frag, toText } from "./util.js";
import { icon } from "./icons.js";

const TOAST_ICONS = { success: "checkCircle", error: "alert", warning: "warning", info: "info" };
let toastSeq = 0;
let activeModal = null;
let modalKeydownBound = false;

export function toast({ tone = "info", title, message = "", timeout = 5200, actions = [] } = {}) {
  const region = $("#toast-region");
  if (!region) return () => {};
  while (region.children.length >= 4) region.firstElementChild?.remove();

  const safeTone = ["success", "error", "warning", "info"].includes(tone) ? tone : "info";
  let timer = 0;
  let remaining = timeout;
  let startedAt = Date.now();
  let paused = false;

  const id = `toast-${++toastSeq}`;
  const close = () => {
    if (!el.isConnected || el.classList.contains("is-leaving")) return;
    clearTimeout(timer);
    el.classList.add("is-leaving");
    window.setTimeout(() => el.remove(), 190);
  };

  const startTimer = () => {
    if (!timeout) return;
    startedAt = Date.now();
    timer = window.setTimeout(close, remaining);
  };

  const el = h("div", { class: `toast toast-${safeTone}`, dataset: { toastId: id } },
    h("span", { class: "toast-icon", "aria-hidden": "true" }, icon(TOAST_ICONS[safeTone], { size: 14 })),
    h("div", { class: "toast-copy" },
      h("div", { class: "toast-title", text: toText(title, safeTone === "error" ? "Something went wrong" : "Notice") }),
      message ? h("div", { class: "toast-message", text: toText(message) }) : null,
      actions.length
        ? h("div", { class: "toast-actions" }, actions.map((action) => h("button", {
            type: "button",
            class: "btn btn-sm",
            onClick: () => {
              try { action.onClick?.(); } finally { close(); }
            },
          }, action.label)))
        : null,
    ),
    h("button", { type: "button", class: "toast-close", "aria-label": "Dismiss notification", onClick: close }, icon("x", { size: 12 })),
  );

  el.addEventListener("mouseenter", () => {
    if (!timeout || paused) return;
    paused = true;
    clearTimeout(timer);
    remaining = Math.max(900, remaining - (Date.now() - startedAt));
  });
  el.addEventListener("mouseleave", () => {
    if (!timeout || !paused) return;
    paused = false;
    startTimer();
  });

  region.appendChild(el);
  startTimer();
  return close;
}

export function announce(message, polite = false) {
  const el = document.getElementById(polite ? "sr-polite" : "sr-announcer");
  if (!el) return;
  el.textContent = "";
  window.setTimeout(() => { el.textContent = toText(message); }, 30);
}

export function emptyState({ iconName = "info", tone = "", title, message, actions = [] } = {}) {
  const actionList = Array.isArray(actions) ? actions.filter(Boolean) : [];
  return h("div", { class: "empty-state" },
    h("span", { class: "empty-icon", dataset: tone ? { tone } : undefined, "aria-hidden": "true" }, icon(iconName, { size: 22 })),
    h("div", { class: "empty-title", text: toText(title, "Nothing here yet") }),
    message ? h("p", { class: "empty-message", text: toText(message) }) : null,
    actionList.length
      ? h("div", { class: "empty-actions" }, actionList.map((action) => (
          action instanceof Node
            ? action
            : h("button", {
                type: "button",
                class: action.class || "btn btn-sm",
                disabled: Boolean(action.disabled),
                title: action.title || undefined,
                onClick: action.onClick,
              }, action.icon ? icon(action.icon, { size: 13 }) : null, action.label)
        )))
      : null,
  );
}

export function notice({ tone = "", iconName = "info", title = "", message = "" } = {}) {
  return h("div", { class: `notice${tone ? ` is-${tone}` : ""}`, role: "note" },
    icon(iconName, { size: 14 }),
    h("div", null,
      title ? h("strong", { text: toText(title) }) : null,
      message ? h("span", { text: toText(message) }) : null,
    ),
  );
}

export async function copyText(text, { label = "Copied to clipboard" } = {}) {
  const value = toText(text);
  if (!value) {
    toast({ tone: "warning", title: "Nothing to copy", message: "The value is empty." });
    return false;
  }
  let ok = false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(value);
      ok = true;
    }
  } catch {
    ok = false;
  }
  if (!ok) {
    try {
      const area = h("textarea", {
        class: "visually-hidden",
        value,
        readOnly: true,
        "aria-hidden": "true",
      });
      document.body.appendChild(area);
      area.focus();
      area.select();
      ok = document.execCommand("copy");
      area.remove();
    } catch {
      ok = false;
    }
  }
  if (ok) toast({ tone: "success", title: label, timeout: 2600 });
  else toast({ tone: "error", title: "Could not copy", message: "Select the text and press Ctrl+C instead." });
  return ok;
}

/* ---------- Modal ---------- */

function getFocusable(container) {
  const selector = [
    "a[href]",
    "button:not([disabled])",
    "input:not([disabled]):not([type=hidden])",
    "select:not([disabled])",
    "textarea:not([disabled])",
    "[tabindex]:not([tabindex='-1'])",
    "summary",
  ].join(",");
  return Array.from(container.querySelectorAll(selector)).filter((el) => el.offsetParent !== null || el === document.activeElement);
}

function bindModalKeys() {
  if (modalKeydownBound) return;
  modalKeydownBound = true;
  document.addEventListener("keydown", (event) => {
    if (!activeModal) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (activeModal.dismissible) closeModal();
      return;
    }
    if (event.key !== "Tab") return;
    const focusables = getFocusable(activeModal.dialog);
    if (!focusables.length) {
      event.preventDefault();
      activeModal.dialog.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (!activeModal.dialog.contains(document.activeElement)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
      return;
    }
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }, true);
}

export function openModal({
  title,
  subtitle = "",
  content = null,
  footer = null,
  size = "md",
  iconName = "info",
  iconTone = "",
  dismissible = true,
  onClose = null,
  initialFocus = null,
} = {}) {
  const root = $("#modal-root");
  if (!root) return null;
  bindModalKeys();
  if (activeModal) closeModal({ silent: true });

  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const titleId = `modal-title-${Date.now().toString(36)}`;
  const body = h("div", { class: "modal-body" }, content);
  const dialog = h("div", {
    class: `modal${size === "wide" ? " is-wide" : size === "narrow" ? " is-narrow" : ""}`,
    role: "dialog",
    "aria-modal": "true",
    "aria-labelledby": titleId,
    tabindex: "-1",
  },
    h("div", { class: "modal-head" },
      h("span", { class: `modal-head-icon${iconTone ? ` is-${iconTone}` : ""}`, "aria-hidden": "true" }, icon(iconName, { size: 17 })),
      h("div", { class: "modal-head-copy" },
        h("h2", { class: "modal-title", id: titleId, text: toText(title, "Dialog") }),
        subtitle ? h("p", { class: "modal-subtitle", text: toText(subtitle) }) : null,
      ),
      dismissible
        ? h("button", { type: "button", class: "modal-close", "aria-label": "Close dialog", onClick: () => closeModal() }, icon("x", { size: 15 }))
        : null,
    ),
    body,
    footer ? h("div", { class: "modal-foot" }, footer) : null,
  );

  const overlay = h("div", { class: "modal-overlay" }, dialog);
  if (dismissible) {
    overlay.addEventListener("mousedown", (event) => {
      if (event.target === overlay) closeModal();
    });
  }

  const api = {
    overlay,
    dialog,
    body,
    previousFocus,
    dismissible,
    onClose,
    closed: false,
  };
  activeModal = api;
  document.body.classList.add("modal-open");
  const appFrame = document.getElementById("app-frame");
  if (appFrame) appFrame.setAttribute("inert", "");
  root.appendChild(overlay);

  window.requestAnimationFrame(() => {
    let target = null;
    if (initialFocus && typeof initialFocus === "function") target = initialFocus(dialog);
    if (!target) target = dialog.querySelector("[data-autofocus]");
    if (!target) {
      const focusables = getFocusable(dialog);
      target = focusables.find((el) => el.tagName !== "BUTTON") || focusables[0] || dialog;
    }
    target?.focus?.();
  });

  return api;
}

export function closeModal({ silent = false } = {}) {
  const modal = activeModal;
  if (!modal || modal.closed) return;
  modal.closed = true;
  activeModal = null;
  modal.overlay.remove();
  document.body.classList.remove("modal-open");
  const appFrame = document.getElementById("app-frame");
  if (appFrame && !activeModal) appFrame.removeAttribute("inert");
  if (modal.previousFocus && modal.previousFocus.isConnected) {
    try { modal.previousFocus.focus({ preventScroll: true }); } catch { /* ignore */ }
  } else {
    const root = document.getElementById("view-root");
    try { root?.focus({ preventScroll: true }); } catch { /* ignore */ }
  }
  if (!silent) {
    try { modal.onClose?.(); } catch { /* ignore */ }
  }
}

export function isModalOpen() {
  return Boolean(activeModal);
}

export function confirmDialog({
  title = "Are you sure?",
  message = "",
  detail = "",
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  danger = false,
  iconName = danger ? "warning" : "info",
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    let modal = null;
    const footer = h("div", { class: "modal-foot" },
      h("button", {
        type: "button",
        class: "btn",
        onClick: () => { finish(false); closeModal(); },
      }, cancelLabel),
      h("button", {
        type: "button",
        class: `btn ${danger ? "btn-danger" : "btn-primary"}`,
        onClick: () => { finish(true); closeModal(); },
      }, confirmLabel),
    );

    modal = openModal({
      title,
      iconName,
      iconTone: danger ? "danger" : "lime",
      size: "narrow",
      content: h("div", null,
        h("p", { class: "confirm-copy", text: toText(message) }),
        detail ? h("div", { class: "confirm-detail", text: toText(detail) }) : null,
      ),
      footer,
      onClose: () => finish(false),
      initialFocus: (dialog) => dialog.querySelector(".modal-foot .btn:first-child"),
    });
    if (!modal) finish(false);
  });
}
