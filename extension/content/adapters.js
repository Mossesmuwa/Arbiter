"use strict";

/*
 * Arbiter site adapters. Loaded as a classic content script before hud.js and
 * content.js. No modules, no external dependencies.
 *
 * The goal is resilience, not brittle selector lists: every capability has a
 * site-specific hint, then falls back to layout heuristics that work on most
 * chat UIs (including Abliterator.ai, whose private class names may change).
 */
(() => {
  if (globalThis.ArbiterAdapters) return;

  const STOP_WORDS = /(^|\b)(stop|abort|halt|cancel generating|cancel response|stop generating|stop response|stop streaming)(\b|$)/i;
  const SEND_WORDS = /(^|\b)(send|submit|ask|run|go|arrow up|send message)(\b|$)/i;
  const BAD_BUTTON_WORDS = /(stop|attach|upload|file|mic|microphone|voice|search|menu|settings|model|new chat|clear|close|share|copy|regenerate|retry|edit)/i;
  const SEARCH_WORDS = /(search|find|filter|query)/i;

  const MSG_ANCHOR_SELECTORS = [
    "[data-message-author-role]",
    "[data-testid*='conversation-turn' i]",
    "[data-testid*='message' i]",
    "article",
    "[class*='message' i]",
    "[class*='response' i]",
    "[class*='answer' i]",
    "[class*='markdown' i]",
  ].join(",");

  const STOP_SELECTORS = [
    "button[data-testid*='stop' i]",
    "button[aria-label*='stop' i]",
    "button[title*='stop' i]",
    "[role='button'][aria-label*='stop' i]",
    "[data-testid='stop-button']",
    "[data-is-streaming='true']",
    "[data-streaming='true']",
    "[class*='is-streaming' i]",
  ];

  const GENERIC_COMPOSERS = [
    "textarea",
    "input[type='text']",
    "[contenteditable='true']",
    "[role='textbox']",
  ];

  const GENERIC_SEND = [
    "button[type='submit']",
    "button[data-testid*='send' i]",
    "[role='button'][data-testid*='send' i]",
    "button[aria-label*='send' i]",
    "button[aria-label*='submit' i]",
    "button[title*='send' i]",
    "button[title*='submit' i]",
    "[class*='send-button' i]",
    "[class*='sendbutton' i]",
  ];

  /* ------------------------------------------------------------------ */
  /* DOM helpers                                                         */
  /* ------------------------------------------------------------------ */

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1;
  }

  function isEditable(el) {
    if (!el) return false;
    if (el.tagName === "TEXTAREA") return !el.disabled && !el.readOnly;
    if (el.tagName === "INPUT") {
      return !el.disabled && !el.readOnly && (!el.type || ["text", "search", ""].includes(el.type));
    }
    if (el.getAttribute("contenteditable") === "true") return !el.getAttribute("aria-disabled") || el.getAttribute("aria-disabled") === "false";
    return false;
  }

  function inArbiterUI(el) {
    return Boolean(el.closest && el.closest("[data-arbiter-ui]"));
  }

  function pageArea() {
    return Math.max(1, window.innerWidth * window.innerHeight);
  }

  function rectArea(rect) {
    return Math.max(0, rect.width) * Math.max(0, rect.height);
  }

  function isSearchField(el) {
    const attrs = [
      el.getAttribute("type") || "",
      el.getAttribute("name") || "",
      el.getAttribute("placeholder") || "",
      el.getAttribute("aria-label") || "",
      el.id || "",
    ]
      .join(" ")
      .toLowerCase();
    return el.type === "search" || SEARCH_WORDS.test(attrs);
  }

  function buttonLabel(el) {
    return [
      el.getAttribute("aria-label") || "",
      el.getAttribute("title") || "",
      el.textContent || "",
      el.getAttribute("data-testid") || "",
    ]
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  }

  /* ------------------------------------------------------------------ */
  /* Composer                                                            */
  /* ------------------------------------------------------------------ */

  function findComposer(hints) {
    const selectors = [...(hints || []), ...GENERIC_COMPOSERS];
    const seen = new Set();
    const candidates = [];
    for (const selector of selectors) {
      let nodes;
      try {
        nodes = document.querySelectorAll(selector);
      } catch {
        continue;
      }
      for (const el of nodes) {
        if (seen.has(el) || inArbiterUI(el)) continue;
        seen.add(el);
        if (!isVisible(el) || !isEditable(el) || isSearchField(el)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 120 || rect.height < 16) continue;
        let score = 0;
        if (el.tagName === "TEXTAREA") score += 40;
        else if (el.getAttribute("contenteditable") === "true") score += 34;
        if (el.getAttribute("role") === "textbox") score += 18;
        if (el.getAttribute("placeholder")) score += 6;
        if (el.getAttribute("aria-label")) score += 4;
        if (el.closest("form")) score += 20;
        if (rect.height > 36) score += 8;
        // Prefer composers near the bottom of the viewport.
        score += Math.min(30, (rect.bottom / Math.max(1, window.innerHeight)) * 30);
        if (rect.top > window.innerHeight - 24) score -= 40;
        if (rect.width > window.innerWidth * 0.9) score += 4;
        candidates.push({ el, score, top: rect.top });
      }
    }
    candidates.sort((a, b) => b.score - a.score || b.top - a.top);
    return candidates.length ? candidates[0].el : null;
  }

  function composerContainer(composer) {
    if (!composer) return null;
    return composer.closest("form") || composer.closest("[class*='composer' i]") || composer.parentElement;
  }

  /* ------------------------------------------------------------------ */
  /* Send button                                                         */
  /* ------------------------------------------------------------------ */

  function distanceToRect(el, targetRect) {
    const rect = el.getBoundingClientRect();
    const dx = Math.max(targetRect.left - rect.right, 0, rect.left - targetRect.right);
    const dy = Math.max(targetRect.top - rect.bottom, 0, rect.top - targetRect.bottom);
    return Math.hypot(dx, dy);
  }

  function findSendButton(composer, hints) {
    if (!composer) return null;
    const composerRect = composer.getBoundingClientRect();
    const form = composer.closest("form");
    const container = composerContainer(composer);
    const pool = new Set();

    if (form) {
      for (const el of form.querySelectorAll("button, [role='button'], input[type='submit']")) pool.add(el);
    }
    let scope = composer.parentElement;
    for (let i = 0; i < 4 && scope; i++, scope = scope.parentElement) {
      for (const el of scope.querySelectorAll("button, [role='button'], input[type='submit']")) {
        if (distanceToRect(el, composerRect) < 220) pool.add(el);
      }
    }
    for (const selector of [...(hints || []), ...GENERIC_SEND]) {
      try {
        for (const el of document.querySelectorAll(selector)) {
          if (distanceToRect(el, composerRect) < 320) pool.add(el);
        }
      } catch {
        /* invalid selector */
      }
    }

    let best = null;
    let bestScore = -Infinity;
    for (const el of pool) {
      if (!isVisible(el) || inArbiterUI(el)) continue;
      if (el === composer || el.contains(composer)) continue;
      const label = buttonLabel(el);
      if (STOP_WORDS.test(label) || BAD_BUTTON_WORDS.test(label) && !SEND_WORDS.test(label)) continue;
      if (el.getAttribute("aria-disabled") === "true") continue;

      let score = 0;
      if (SEND_WORDS.test(label)) score += 60;
      if (el.getAttribute("type") === "submit") score += 40;
      if (form && el.closest("form") === form) score += 25;
      if (container && container.contains(el)) score += 8;
      if (el.tagName === "BUTTON") score += 6;
      score -= Math.min(40, distanceToRect(el, composerRect) / 8);
      if (el.disabled) score -= 2;
      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    }
    return best;
  }

  /* ------------------------------------------------------------------ */
  /* Streaming                                                           */
  /* ------------------------------------------------------------------ */

  function findStopButton(hints) {
    for (const selector of [...(hints || []), ...STOP_SELECTORS]) {
      let nodes;
      try {
        nodes = document.querySelectorAll(selector);
      } catch {
        continue;
      }
      for (const el of nodes) {
        if (inArbiterUI(el) || !isVisible(el)) continue;
        if (el.matches("button, [role='button']") && !STOP_WORDS.test(buttonLabel(el))) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 10 || rect.height < 10) continue;
        return el;
      }
    }
    return null;
  }

  function isStreaming(composer, stopHints) {
    if (findStopButton(stopHints)) return true;
    const button = findSendButton(composer);
    if (button && button.disabled && composer) {
      // Some UIs only disable send while a response streams. Require a non-empty
      // composer and no explicit "stop" semantics to reduce false positives.
      const text = readComposerText(composer);
      if (text.trim()) return true;
    }
    return false;
  }

  /* ------------------------------------------------------------------ */
  /* Composer writing and submission                                     */
  /* ------------------------------------------------------------------ */

  function readComposerText(composer) {
    if (!composer) return "";
    if (composer.tagName === "TEXTAREA" || composer.tagName === "INPUT") return composer.value || "";
    return composer.innerText || composer.textContent || "";
  }

  function dispatchInput(el, text) {
    try {
      el.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          cancelable: false,
          inputType: "insertText",
          data: text,
        }),
      );
    } catch {
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function setNativeValue(el, text) {
    const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
    if (descriptor && descriptor.set) descriptor.set.call(el, text);
    else el.value = text;
  }

  function setComposerText(composer, text) {
    if (!composer) return false;
    composer.focus({ preventScroll: true });
    if (composer.tagName === "TEXTAREA" || composer.tagName === "INPUT") {
      setNativeValue(composer, text);
      dispatchInput(composer, text);
    } else {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(composer);
      selection.removeAllRanges();
      selection.addRange(range);
      let inserted = false;
      try {
        inserted = document.execCommand("insertText", false, text);
      } catch {
        inserted = false;
      }
      if (!inserted) {
        composer.textContent = text;
        dispatchInput(composer, text);
      } else {
        dispatchInput(composer, text);
      }
      selection.removeAllRanges();
    }
    try {
      composer.dispatchEvent(new Event("select", { bubbles: true }));
    } catch {
      /* noop */
    }
    return readComposerText(composer).trim().length > 0;
  }

  function pressEnter(composer) {
    const options = {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
      composed: true,
    };
    composer.dispatchEvent(new KeyboardEvent("keydown", options));
    composer.dispatchEvent(new KeyboardEvent("keypress", options));
    composer.dispatchEvent(new KeyboardEvent("keyup", options));
    const form = composer.closest("form");
    if (form && typeof form.requestSubmit === "function") {
      try {
        form.requestSubmit();
      } catch {
        /* noop */
      }
    }
  }

  function submitComposer(composer, sendHints) {
    if (!composer) return false;
    const button = findSendButton(composer, sendHints);
    if (button && !button.disabled) {
      try {
        button.click();
        return true;
      } catch {
        /* fall back to Enter */
      }
    }
    pressEnter(composer);
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* Conversation container                                              */
  /* ------------------------------------------------------------------ */

  function findMessagesContainer(hints) {
    const selectors = [
      ...(hints || []),
      "main",
      "[role='main']",
      "#chat",
      "#conversation",
      "[class*='chat-container' i]",
      "[class*='conversation' i]",
      "[class*='messages' i]",
    ];
    const seen = new Set();
    let best = null;
    let bestScore = -Infinity;
    for (const selector of selectors) {
      let nodes;
      try {
        nodes = document.querySelectorAll(selector);
      } catch {
        continue;
      }
      for (const el of nodes) {
        if (seen.has(el) || inArbiterUI(el) || !isVisible(el)) continue;
        seen.add(el);
        const rect = el.getBoundingClientRect();
        const area = rectArea(rect);
        if (area < pageArea() * 0.12) continue;
        let score = area / pageArea();
        score += el.scrollHeight > el.clientHeight + 40 ? 0.35 : 0;
        score += /main/i.test(selector) ? 0.15 : 0;
        score += /chat|conversation|messages/i.test(selector) ? 0.2 : 0;
        if (score > bestScore) {
          bestScore = score;
          best = el;
        }
      }
      if (best && bestScore > 1.2) break;
    }
    return best || document.body;
  }

  function isUserMessage(el) {
    if (!el || !el.closest) return false;
    const user = el.closest(
      "[data-message-author-role='user'], [data-author='user'], [data-role='user'], [class*='user-message' i], [class*='message-user' i], [class*='message' i][class*='user' i]",
    );
    if (user) return true;
    const composer = el.closest("form, [class*='composer' i]");
    return Boolean(composer && (composer.querySelector("textarea, [contenteditable='true']") || composer.tagName === "FORM"));
  }

  function messageKey(el) {
    if (!el) return "unknown";
    if (el.__arbiterMessageKey) return el.__arbiterMessageKey;
    const explicit = el.getAttribute("data-message-id") || el.getAttribute("data-id") || el.id;
    let key;
    if (explicit) {
      key = "id:" + explicit.slice(0, 160);
    } else {
      const full = (el.textContent || "").replace(/\s+/g, " ").trim();
      let index = -1;
      try {
        const parent = el.parentElement;
        if (parent) index = Array.prototype.indexOf.call(parent.children, el);
      } catch {
        index = -1;
      }
      // Position alone collides: every assistant turn sits at the same index of
      // its own wrapper. Mix in a hash of the full turn text so two different
      // replies that merely share an opening sentence stay distinct.
      let hash = 0;
      for (let i = 0; i < full.length; i += 1) hash = (hash * 31 + full.charCodeAt(i)) | 0;
      key = "pos:" + index + ":" + full.length + ":" + (hash >>> 0).toString(36);
    }
    Object.defineProperty(el, "__arbiterMessageKey", {
      value: key,
      configurable: true,
      enumerable: false,
      writable: true,
    });
    return key;
  }

  function resolveMessageElement(blockEl, container, anchorHints) {
    if (!blockEl || !blockEl.isConnected) return null;
    if (isUserMessage(blockEl)) return null;

    // Adapter-specific anchors are additive: the generic anchor list is always
    // tried first, so a stale site hint cannot stop message resolution.
    const anchors = anchorHints && anchorHints.length
      ? MSG_ANCHOR_SELECTORS + "," + anchorHints.join(",")
      : MSG_ANCHOR_SELECTORS;

    let el = blockEl;
    let best = null;
    for (let depth = 0; el && el !== document.documentElement && depth < 16; depth++, el = el.parentElement) {
      if (el.matches && el.matches(anchors)) {
        if (el.getAttribute("data-message-author-role") === "user") return null;
        best = el;
        break;
      }
      if (container && el === container) break;
      if (container && el.parentElement === container) {
        best = el;
        break;
      }
    }
    if (!best) best = blockEl.closest("article, li") || blockEl.parentElement;
    if (!best || best === document.body || best === container) return null;
    return best;
  }

  /* ------------------------------------------------------------------ */
  /* Site adapters                                                       */
  /* ------------------------------------------------------------------ */

  function makeAdapter(config) {
    return {
      id: config.id,
      name: config.name,
      composerSelectors: config.composerSelectors || [],
      sendSelectors: config.sendSelectors || [],
      stopSelectors: config.stopSelectors || [],
      containerSelectors: config.containerSelectors || [],
      anchorSelectors: config.anchorSelectors || [],
      getComposer() {
        return findComposer(config.composerSelectors);
      },
      getSendButton(composer) {
        return findSendButton(composer || this.getComposer(), config.sendSelectors);
      },
      getMessagesContainer() {
        return findMessagesContainer(config.containerSelectors);
      },
      isStreaming(composer) {
        return isStreaming(composer || this.getComposer(), config.stopSelectors);
      },
      readComposer(composer) {
        return readComposerText(composer || this.getComposer());
      },
      setComposerText(composer, text) {
        return setComposerText(composer || this.getComposer(), text);
      },
      submit(composer) {
        return submitComposer(composer || this.getComposer(), config.sendSelectors);
      },
      resolveMessageElement(blockEl, container) {
        return resolveMessageElement(blockEl, container, config.anchorSelectors);
      },
      messageKey,
      isUserMessage,
      isVisible,
      getConversationId() {
        return config.conversationId ? config.conversationId(location) : defaultConversationId(location);
      },
    };
  }

  function defaultConversationId(loc) {
    const match = loc.pathname.match(
      /(?:^|\/)(?:c|chat|conversation|thread|chats|sessions?)\/([a-zA-Z0-9_-]{6,})/i,
    );
    if (match) return match[1];
    const path = loc.pathname.replace(/\/+$/, "");
    if (!path || path === "/") return "home";
    return "path:" + path.slice(0, 180);
  }

  const adapters = [
    makeAdapter({
      id: "abliterator",
      name: "Abliterator.ai",
      // Abliterator's markup is intentionally not relied upon: general
      // textarea/contenteditable heuristics are primary. These hints are
      // conservative selectors that would also work on most chat UIs.
      composerSelectors: [
        "form textarea",
        "main textarea",
        "[contenteditable='true'][role='textbox']",
        "main [contenteditable='true']",
      ],
      sendSelectors: [
        "form button[type='submit']",
        "main button[type='submit']",
        "button[aria-label*='send' i]",
        "button[title*='send' i]",
      ],
      containerSelectors: ["main", "[role='main']"],
    }),
    makeAdapter({
      id: "chatgpt",
      name: "ChatGPT",
      composerSelectors: ["#prompt-textarea", "form textarea", "[contenteditable='true'][role='textbox']"],
      sendSelectors: ["[data-testid='send-button']", "button[aria-label*='Send' i]"],
      containerSelectors: ["main", "[role='main']"],
    }),
    makeAdapter({
      id: "claude",
      name: "Claude",
      composerSelectors: [
        "div[contenteditable='true'].ProseMirror",
        "fieldset div[contenteditable='true']",
        "div[contenteditable='true'][role='textbox']",
      ],
      sendSelectors: ["button[aria-label*='Send' i]", "fieldset button[type='button']"],
      containerSelectors: ["main", "[role='main']"],
    }),
    makeAdapter({
      id: "grok",
      name: "Grok",
      composerSelectors: ["form textarea", "textarea[aria-label*='Ask' i]", "main [contenteditable='true']"],
      sendSelectors: ["form button[type='submit']", "button[aria-label*='Submit' i]", "button[aria-label*='Send' i]"],
      containerSelectors: ["main", "[role='main']"],
    }),
    makeAdapter({
      id: "perplexity",
      name: "Perplexity",
      composerSelectors: ["textarea[placeholder]", "form textarea", "div[contenteditable='true'][role='textbox']"],
      sendSelectors: ["button[aria-label*='Submit' i]", "button[type='submit']"],
      containerSelectors: ["main", "[role='main']"],
    }),
    makeAdapter({
      id: "venice",
      name: "Venice AI",
      // Verified against the /chat/v2 client bundle (Dec 2026). The composer
      // is a textarea named "prompt-textarea" inside [data-slot="composer"];
      // send/stop are app constants named "minds-chat-*". The message list is
      // a react-virtuoso scroller, and assistant turns carry the literal
      // "assistant"/"assistant-content" classes (not hashed CSS modules).
      composerSelectors: [
        "[data-slot='composer'] textarea[name='prompt-textarea']",
        "textarea[name='prompt-textarea']",
        "[data-testid='minds-chat-input-text-column'] textarea",
        "[data-slot='composer'] [contenteditable='true']",
      ],
      sendSelectors: [
        "[data-testid='minds-chat-send-button']",
        "button[aria-label*='Send message' i]",
        "button[aria-label*='Queue message' i]",
        "[data-slot='composer'] button[type='submit']",
      ],
      stopSelectors: ["[data-testid='minds-chat-stop-button']"],
      anchorSelectors: [".assistant", ".assistant-content"],
      // The live chat renders inside `.minds-chat-scroll`. A `virtuoso-item-list`
      // node also exists on the page but can be an empty shell (e.g. the mobile
      // layout), so it stays as a lower-priority fallback only.
      containerSelectors: [
        ".minds-chat-scroll",
        "[class*='minds-chat-scroll']",
        ".minds-chat-container",
        "[data-testid='virtuoso-item-list']",
        "[data-testid='virtuoso-scroller']",
      ],
    }),
    makeAdapter({
      id: "deepseek",
      name: "DeepSeek",
      // Verified from the shipped web bundle (static.deepseek.com/chat/static/
      // main.197a930d12.js): the composer sets name="user query" and
      // placeholder "Message DeepSeek"; message wrappers carry the literal
      // class "ds-message". The live page is behind AWS WAF plus login, and the
      // send/stop controls are icon-only divs with no stable label, so those
      // stay on the generic heuristics (with the Enter fallback).
      composerSelectors: [
        "textarea[name='user query']",
        "textarea[placeholder*='DeepSeek' i]",
        "main textarea",
        "#root textarea",
      ],
      sendSelectors: ["button[type='submit']", "[role='button'][aria-label*='send' i]"],
      anchorSelectors: [".ds-message"],
      containerSelectors: [".ds-scroll-area", "main"],
    }),
    makeAdapter({
      id: "mistral",
      name: "Mistral Le Chat",
      // chat.mistral.ai answers 403 (Cloudflare) and gates chat behind login,
      // so no bundle or DOM could be inspected. Le Chat's editor is widely
      // reported as ProseMirror (a literal class, not hashed); a textarea is
      // kept only as a speculative fallback. The generic heuristics remain the
      // real fallback.
      composerSelectors: [
        "div.ProseMirror[contenteditable='true']",
        "main [contenteditable='true'][role='textbox']",
        "main div[contenteditable='true']",
        "main textarea",
      ],
      sendSelectors: [
        "main button[type='submit']",
        "main button[aria-label*='send' i]",
        "main button[title*='send' i]",
      ],
      containerSelectors: ["main", "[role='main']"],
    }),
    makeAdapter({
      id: "copilot",
      name: "Microsoft Copilot",
      // copilot.microsoft.com redirects to copilot.com, which only serves a
      // sign-in shell to logged-out clients, so the live chat DOM could not be
      // inspected here. The id/testid hints below are the long-standing Copilot
      // composer markers; the rest is semantic only, with generic heuristics as
      // the fallback.
      composerSelectors: [
        "textarea#userInput",
        "textarea[data-testid='composer-input']",
        "main textarea",
        "main [contenteditable='true'][role='textbox']",
        "[role='main'] textarea",
      ],
      sendSelectors: [
        "button[data-testid='send-button']",
        "main button[aria-label*='submit' i]",
        "main button[aria-label*='send' i]",
        "main button[type='submit']",
      ],
      anchorSelectors: ["[data-content='assistant']", ".ac-textBlock"],
      containerSelectors: ["main", "[role='main']"],
    }),
    makeAdapter({
      id: "generic",
      name: "Chat",
      composerSelectors: [],
      sendSelectors: [],
      containerSelectors: [],
    }),
  ];

  const adaptersById = Object.create(null);
  for (const adapter of adapters) adaptersById[adapter.id] = adapter;

  function hostMatches(host, domain) {
    return host === domain || host.endsWith("." + domain);
  }

  function detect(loc) {
    const host = (loc.hostname || "").toLowerCase().replace(/^www\./, "");
    const path = loc.pathname || "/";
    const generic = adaptersById.generic;
    if (hostMatches(host, "abliterator.ai")) return adaptersById.abliterator;
    if (hostMatches(host, "chatgpt.com") || host === "chat.openai.com") return adaptersById.chatgpt;
    if (hostMatches(host, "claude.ai")) return adaptersById.claude;
    if (host === "grok.com" || (host === "x.com" && /grok/i.test(path))) return adaptersById.grok;
    if (hostMatches(host, "perplexity.ai")) return adaptersById.perplexity;

    // Chat-only paths keep marketing/landing pages on the generic adapter.
    if (hostMatches(host, "venice.ai") && /^\/(?:chat|agent)(?:\/|$)/i.test(path)) {
      return adaptersById.venice;
    }
    if (host === "chat.deepseek.com" && !/^\/(?:sign[_-]?(?:in|up)|login|register|reset|verify)/i.test(path)) {
      return adaptersById.deepseek;
    }
    if (host === "chat.mistral.ai" && !/^\/(?:login|sign[_-]?(?:in|up)|auth|register)/i.test(path)) {
      return adaptersById.mistral;
    }
    // The Copilot app lives at the origin root (locale marketing paths are all
    // prefixed), so only claim app-shaped paths.
    if (
      (host === "copilot.microsoft.com" || hostMatches(host, "copilot.com")) &&
      /^\/(?:$|chat|chats|conversations|c\/)/i.test(path)
    ) {
      return adaptersById.copilot;
    }
    return generic;
  }

  function siteLabel(loc) {
    const adapter = detect(loc);
    if (adapter.id !== "generic") return adapter.name;
    return (loc.hostname || "this site").replace(/^www\./, "");
  }

  globalThis.ArbiterAdapters = {
    detect,
    siteLabel,
    findComposer,
    findSendButton,
    findMessagesContainer,
    findStopButton,
    isVisible,
    isEditable,
    isStreaming,
    isUserMessage,
    messageKey,
    readComposerText,
    resolveMessageElement,
    setComposerText,
    submitComposer,
    utils: {
      buttonLabel,
      inArbiterUI,
      isSearchField,
      defaultConversationId,
    },
  };
})();
