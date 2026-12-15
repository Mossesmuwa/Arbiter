"use strict";

/*
 * Arbiter HUD + conversation result cards.
 *
 * Everything lives in Shadow DOM with `all: initial` so host page CSS cannot
 * break it, and key events inside the panel are stopped from reaching the page.
 * Exposes globalThis.ArbiterHUD = { createHud, createResultCard }.
 */
(() => {
  if (globalThis.ArbiterHUD) return;

  const STORAGE_KEY = "arbiter.hud.v1";

  const HUD_CSS = `
    :host {
      all: initial;
      position: fixed;
      top: 16px;
      right: 16px;
      z-index: 2147483001;
      width: 364px;
      max-width: calc(100vw - 24px);
      display: block;
      color-scheme: dark;
      font-family: "Archivo", "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif;
      font-size: 13px;
      line-height: 1.45;
      color: #e8ede9;
      -webkit-font-smoothing: antialiased;
      text-rendering: optimizeLegibility;
    }
    *, *::before, *::after { box-sizing: border-box; }
    button, input, textarea { font: inherit; color: inherit; }
    button { cursor: pointer; }
    [hidden] { display: none !important; }

    .root {
      --line: rgba(255, 255, 255, 0.08);
      --line-strong: rgba(255, 255, 255, 0.14);
      --text: #f3f1ed;
      --muted: #9a9790;
      --faint: #8a8780;
      --lime: #ffb43b;
      --ok: #6bd49f;
      --cyan: #78d3c4;
      --amber: #f0cf7a;
      --red: #ff6b6b;
      --mono: "JetBrains Mono", "Cascadia Code", ui-monospace, "SFMono-Regular", Consolas, monospace;
    }
    .panel {
      --bg: #141417;
      --bg-2: #0b0f14;
      --line: rgba(255, 255, 255, 0.08);
      --line-strong: rgba(255, 255, 255, 0.14);
      --text: #e8ede9;
      --muted: #9aa6a0;
      --faint: #84908a;
      --lime: #ffb43b;
      --ok: #6bd49f;
      --cyan: #78d3c4;
      --amber: #e9c36b;
      --red: #ff6b6b;
      --mono: "JetBrains Mono", "Cascadia Code", ui-monospace, "SFMono-Regular", Consolas, monospace;
      position: relative;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      border-radius: 14px;
      border: 1px solid var(--line);
      background: #0e0e11;
      box-shadow:
        0 24px 64px rgba(0, 0, 0, 0.55),
        0 2px 10px rgba(0, 0, 0, 0.35),
        inset 0 1px 0 rgba(255, 255, 255, 0.05);
      animation: panel-in 320ms cubic-bezier(0.34, 1.56, 0.64, 1);
    }
    @keyframes panel-in {
      from { opacity: 0; transform: translateY(-6px) scale(0.985); }
      to { opacity: 1; transform: none; }
    }

    .hdr {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 11px 11px 10px 13px;
      border-bottom: 1px solid var(--line);
      background: rgba(255, 255, 255, 0.022);
      cursor: grab;
      touch-action: none;
      user-select: none;
    }
    .hdr:active { cursor: grabbing; }
    .brand { display: flex; align-items: center; gap: 9px; min-width: 0; flex: 1; }
    .mark {
      display: inline-flex;
      align-items: baseline;
      gap: 1px;
      font-family: var(--mono);
      font-size: 13px;
      font-weight: 700;
      letter-spacing: -0.5px;
      color: #1b1100;
      background: var(--lime);
      padding: 4px 7px;
      border-radius: 6px;
    }
    .mark .cursor { color: #1b1100; animation: caret 1s steps(1) infinite; }
    .titles { min-width: 0; display: flex; flex-direction: column; gap: 1px; }
    .name {
      font-size: 13px;
      font-weight: 650;
      letter-spacing: 0.2px;
      line-height: 1.2;
      color: var(--text);
    }
    .status {
      display: flex;
      align-items: center;
      gap: 5px;
      font-size: 10.5px;
      color: var(--muted);
      letter-spacing: 0.2px;
      white-space: nowrap;
    }
    .dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #7d8780;
      box-shadow: 0 0 0 3px rgba(125, 135, 128, 0.08);
      flex: none;
    }
    .dot[data-conn="connected"] {
      background: var(--ok);
      box-shadow: 0 0 0 3px rgba(107, 212, 159, 0.13), 0 0 9px rgba(107, 212, 159, 0.55);
    }
    .dot[data-conn="connecting"] {
      background: var(--cyan);
      box-shadow: 0 0 0 3px rgba(120, 211, 196, 0.12);
      animation: pulse 1.3s ease-in-out infinite;
    }
    .dot[data-conn="error"] {
      background: var(--red);
      box-shadow: 0 0 0 3px rgba(255, 107, 107, 0.12);
    }
    @keyframes pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(0.82); }
    }
    .hdr-actions { display: flex; align-items: center; gap: 4px; }

    .icon-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 26px;
      height: 26px;
      border-radius: 7px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--muted);
      transition: background 140ms ease, color 140ms ease, border-color 140ms ease;
    }
    .icon-btn:hover { background: rgba(255, 255, 255, 0.06); color: var(--text); border-color: var(--line); }
    .icon-btn:focus-visible, .btn:focus-visible, .switch input:focus-visible + .track,
    .copy:focus-visible, .link:focus-visible {
      outline: 2px solid var(--lime);
      outline-offset: 2px;
    }
    .stop-mini:focus-visible, pre.cmd:focus-visible, pre.out:focus-visible {
      outline: 2px solid var(--lime);
      outline-offset: -2px;
    }
    .icon-btn svg { width: 14px; height: 14px; display: block; }
    .badge-count {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 18px;
      height: 18px;
      padding: 0 5px;
      border-radius: 999px;
      background: var(--lime);
      color: #1a1209;
      font-size: 10px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
    }

    .body {
      display: flex;
      flex-direction: column;
      gap: 10px;
      padding: 11px;
      max-height: min(66vh, 560px);
      overflow-y: auto;
      overscroll-behavior: contain;
      scrollbar-width: thin;
      scrollbar-color: rgba(255, 255, 255, 0.16) transparent;
    }
    .body::-webkit-scrollbar { width: 7px; }
    .body::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.14); border-radius: 99px; }

    .banner {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      padding: 9px 10px;
      border-radius: 10px;
      border: 1px solid var(--line);
      background: rgba(255, 255, 255, 0.035);
      font-size: 11.5px;
      color: var(--muted);
    }
    .banner strong { display: block; color: var(--text); font-weight: 600; font-size: 12px; margin-bottom: 1px; }
    .banner .banner-icon { flex: none; margin-top: 1px; width: 14px; height: 14px; }
    .banner.danger {
      border-color: rgba(255, 107, 107, 0.32);
      background: rgba(255, 107, 107, 0.1);
      color: #ffc9c9;
    }
    .banner.danger strong { color: #ffdada; }
    .banner.warn {
      border-color: rgba(245, 196, 81, 0.26);
      background: rgba(245, 196, 81, 0.07);
      color: #f0d9a6;
    }
    .banner .banner-actions { display: flex; gap: 6px; margin-top: 7px; flex-wrap: wrap; }

    .agent-row {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 10px 11px;
      border-radius: 11px;
      border: 1px solid var(--line);
      background: rgba(255, 255, 255, 0.032);
    }
    .agent-row.on {
      border-color: rgba(255, 180, 59, 0.26);
      background: rgba(255, 180, 59, 0.06);
    }
    .agent-copy { flex: 1; min-width: 0; }
    .agent-title { display: flex; align-items: center; gap: 6px; font-size: 12.5px; font-weight: 620; color: var(--text); }
    .agent-hint { font-size: 10.5px; color: var(--muted); margin-top: 1px; }
    .access-row { flex-wrap: wrap; gap: 8px; padding-top: 8px; padding-bottom: 8px; }
    .access-row .agent-copy { flex: 1 1 100%; }
    .access-seg {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 2px;
      width: 100%;
      padding: 2px;
      border-radius: 9px;
      border: 1px solid var(--line-strong);
      background: var(--bg-2);
    }
    .access-seg button {
      appearance: none;
      border: 0;
      background: transparent;
      color: var(--muted);
      font: inherit;
      font-size: 11px;
      font-weight: 620;
      padding: 5px 4px;
      border-radius: 7px;
      cursor: pointer;
      transition: background 120ms ease, color 120ms ease, box-shadow 120ms ease;
    }
    .access-seg button:hover { color: var(--text); background: rgba(255, 255, 255, 0.06); }
    .access-seg button:focus-visible { outline: 2px solid var(--lime); outline-offset: 1px; }
    .access-seg button.is-active {
      background: rgba(255, 180, 59, 0.16);
      color: var(--text);
      box-shadow: inset 0 0 0 1px rgba(255, 180, 59, 0.35);
    }
    .access-row[data-mode="read"] .access-seg button.is-active {
      background: rgba(120, 180, 255, 0.16);
      box-shadow: inset 0 0 0 1px rgba(120, 180, 255, 0.35);
    }
    .access-row[data-mode="full"] .access-seg button.is-active {
      background: rgba(245, 196, 81, 0.18);
      box-shadow: inset 0 0 0 1px rgba(245, 196, 81, 0.4);
    }
    .access-row.full { border-color: rgba(245, 196, 81, 0.34); background: rgba(245, 196, 81, 0.06); }
    .switch { position: relative; display: inline-flex; flex: none; }
    .switch input { position: absolute; opacity: 0; width: 1px; height: 1px; }
    .switch .track {
      width: 34px;
      height: 20px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.12);
      border: 1px solid rgba(255, 255, 255, 0.12);
      transition: background 160ms ease, border-color 160ms ease;
    }
    .switch .track::after {
      content: "";
      display: block;
      width: 14px;
      height: 14px;
      margin: 2px;
      border-radius: 50%;
      background: #d5ddd5;
      transition: transform 180ms cubic-bezier(0.22, 1, 0.36, 1), background 160ms ease;
    }
    .switch input:checked + .track {
      background: var(--lime);
      border-color: rgba(255, 180, 59, 0.55);
    }
    .switch input:checked + .track::after { transform: translateX(14px); background: #1a1209; }
    .switch input:disabled + .track { opacity: 0.55; }

    .teach-row { display: flex; gap: 7px; align-items: center; }
    .teach-row .hint { font-size: 10.5px; color: var(--faint); }

    .section { display: flex; flex-direction: column; gap: 7px; }
    .section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 2px;
      font-size: 9.5px;
      font-weight: 700;
      letter-spacing: 1.1px;
      text-transform: uppercase;
      color: var(--faint);
    }
    .section-head .count { color: var(--muted); font-weight: 600; letter-spacing: 0.3px; text-transform: none; font-size: 10px; }
    .stack { display: flex; flex-direction: column; gap: 7px; }

    .card {
      border-radius: 11px;
      border: 1px solid var(--line);
      background: rgba(255, 255, 255, 0.032);
      padding: 10px;
      animation: card-in 180ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    @keyframes card-in {
      from { opacity: 0; transform: translateY(4px); }
      to { opacity: 1; transform: none; }
    }
    .card.approval {
      border-color: rgba(245, 196, 81, 0.28);
      box-shadow: inset 3px 0 0 rgba(245, 196, 81, 0.6);
      background: rgba(245, 196, 81, 0.06);
    }
    .card.approval.approved { border-color: rgba(255, 180, 59, 0.3); box-shadow: inset 3px 0 0 rgba(255, 180, 59, 0.65); }
    .card.approval.denied { border-color: rgba(255, 107, 107, 0.3); box-shadow: inset 3px 0 0 rgba(255, 107, 107, 0.65); }
    .card-top { display: flex; align-items: center; gap: 6px; justify-content: space-between; margin-bottom: 6px; }
    .risk {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      height: 17px;
      padding: 0 6px;
      border-radius: 5px;
      font-size: 9px;
      font-weight: 700;
      letter-spacing: 0.7px;
      text-transform: uppercase;
      border: 1px solid transparent;
    }
    .risk::before { content: ""; width: 4px; height: 4px; border-radius: 50%; background: currentColor; }
    .risk[data-level="low"] { color: #9df5e4; background: rgba(120, 211, 196, 0.09); border-color: rgba(120, 211, 196, 0.2); }
    .risk[data-level="medium"] { color: #ffd98a; background: rgba(245, 196, 81, 0.1); border-color: rgba(245, 196, 81, 0.24); }
    .risk[data-level="high"] { color: #ffb18a; background: rgba(255, 130, 80, 0.1); border-color: rgba(255, 130, 80, 0.24); }
    .risk[data-level="critical"] { color: #ff9b9b; background: rgba(255, 107, 107, 0.12); border-color: rgba(255, 107, 107, 0.3); }
    .time { font-size: 9.5px; color: var(--faint); font-variant-numeric: tabular-nums; }

    .cmd-wrap { position: relative; }
    pre.cmd {
      margin: 0;
      padding: 8px 9px;
      border-radius: 8px;
      background: rgba(0, 0, 0, 0.32);
      border: 1px solid rgba(255, 255, 255, 0.055);
      color: #dce6dc;
      font-family: var(--mono);
      font-size: 10.5px;
      line-height: 1.5;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 84px;
      overflow: auto;
      scrollbar-width: thin;
    }
    pre.cmd::selection, pre.out::selection { background: rgba(255, 180, 59, 0.25); }
    .cmd-wrap .copy {
      position: absolute;
      top: 4px;
      right: 4px;
      width: 22px;
      height: 22px;
      border-radius: 6px;
      border: 1px solid rgba(255, 255, 255, 0.08);
      background: rgba(16, 20, 16, 0.82);
      color: var(--muted);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      opacity: 0;
      transition: opacity 120ms ease, color 120ms ease;
    }
    .cmd-wrap:hover .copy, .cmd-wrap .copy:focus-visible { opacity: 1; }
    .copy svg { width: 12px; height: 12px; }
    .copy:hover { color: var(--text); }
    .meta { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
    .chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      height: 18px;
      padding: 0 6px;
      border-radius: 5px;
      background: rgba(255, 255, 255, 0.05);
      border: 1px solid rgba(255, 255, 255, 0.055);
      color: var(--muted);
      font-size: 9.5px;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .chip.path { font-family: var(--mono); }
    .chip.lime { color: #ffe2b6; background: rgba(255, 180, 59, 0.08); border-color: rgba(255, 180, 59, 0.2); }
    .chip.cyan { color: #b6fff2; background: rgba(120, 211, 196, 0.08); border-color: rgba(120, 211, 196, 0.2); }
    .chip.red { color: #ffc0c0; background: rgba(255, 107, 107, 0.1); border-color: rgba(255, 107, 107, 0.24); }
    .reason { margin: 6px 0 0; font-size: 11px; color: var(--muted); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }

    .actions { display: flex; gap: 6px; margin-top: 9px; }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      min-height: 28px;
      padding: 0 10px;
      border-radius: 7px;
      border: 1px solid var(--line-strong);
      background: rgba(255, 255, 255, 0.045);
      color: var(--text);
      font-size: 11px;
      font-weight: 600;
      white-space: nowrap;
      transition: background 140ms ease, border-color 140ms ease, transform 100ms ease, color 140ms ease;
    }
    .btn:hover { background: rgba(255, 255, 255, 0.08); }
    .btn:active { transform: translateY(1px); }
    .btn:disabled { opacity: 0.5; cursor: default; transform: none; }
    .btn.primary {
      background: var(--lime);
      border-color: rgba(255, 180, 59, 0.6);
      color: #1a1209;
    }
    .btn.primary:hover { background: #ffd08d; border-color: #ffe0af; }
    .btn.deny { color: #ffb3b3; border-color: rgba(255, 107, 107, 0.24); background: rgba(255, 107, 107, 0.07); }
    .btn.deny:hover { background: rgba(255, 107, 107, 0.14); }
    .btn.ghost { background: transparent; color: var(--muted); border-color: var(--line); }
    .btn.ghost:hover { color: var(--text); background: rgba(255, 255, 255, 0.05); }
    .btn.small { min-height: 25px; padding: 0 8px; font-size: 10.5px; }
    .actions .grow { flex: 1; }

    .decision-note {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-top: 8px;
      font-size: 10.5px;
      color: var(--muted);
    }
    .spinner {
      width: 11px;
      height: 11px;
      border-radius: 50%;
      border: 1.5px solid rgba(255, 255, 255, 0.16);
      border-top-color: var(--lime);
      animation: spin 0.8s linear infinite;
      flex: none;
    }
    @keyframes spin { to { transform: rotate(360deg); } }

    .run-head { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; }
    .run-title { font-size: 10px; font-weight: 600; color: var(--muted); letter-spacing: 0.2px; text-transform: uppercase; }
    .status-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      height: 17px;
      padding: 0 6px;
      border-radius: 5px;
      font-size: 9px;
      font-weight: 700;
      letter-spacing: 0.4px;
      text-transform: uppercase;
      border: 1px solid rgba(255, 255, 255, 0.08);
      color: var(--muted);
      background: rgba(255, 255, 255, 0.04);
      white-space: nowrap;
    }
    .status-chip::before { content: ""; width: 4px; height: 4px; border-radius: 50%; background: currentColor; }
    .status-chip[data-status="running"], .status-chip[data-status="approved"] { color: #ffe2b6; background: rgba(255, 180, 59, 0.08); border-color: rgba(255, 180, 59, 0.18); }
    .status-chip[data-status="running"]::before { animation: pulse 1.1s ease-in-out infinite; }
    .status-chip[data-status="awaiting_approval"], .status-chip[data-status="submitting"], .status-chip[data-status="queued"] { color: #ffe3a3; background: rgba(245, 196, 81, 0.09); border-color: rgba(245, 196, 81, 0.2); }
    .status-chip[data-status="done"] { color: var(--ok); background: rgba(107, 212, 159, 0.09); border-color: rgba(107, 212, 159, 0.22); }
    .status-chip[data-status="error"], .status-chip[data-status="denied"] { color: #ffb1b1; background: rgba(255, 107, 107, 0.09); border-color: rgba(255, 107, 107, 0.22); }
    .status-chip[data-status="cancelled"] { color: #ffd79a; background: rgba(245, 196, 81, 0.08); }
    .run-head .grow { flex: 1; }
    .session-head { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; min-width: 0; }
    .session-title { font-size: 12px; font-weight: 620; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .session-id {
      flex: none;
      max-width: 46%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      padding: 1px 5px;
      border-radius: 5px;
      border: 1px solid rgba(255, 255, 255, 0.07);
      background: rgba(255, 255, 255, 0.05);
      color: var(--muted);
      font-family: var(--mono);
      font-size: 9.5px;
    }
    .session-id:hover { color: var(--text); background: rgba(255, 255, 255, 0.09); }
    .stop-mini {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      height: 22px;
      padding: 0 7px;
      border-radius: 6px;
      border: 1px solid rgba(255, 107, 107, 0.22);
      background: rgba(255, 107, 107, 0.06);
      color: #ffb3b3;
      font-size: 10px;
      font-weight: 600;
    }
    .stop-mini:hover { background: rgba(255, 107, 107, 0.13); }
    .stop-mini:disabled { opacity: 0.5; cursor: default; }

    .out-wrap { display: flex; flex-direction: column; gap: 4px; margin-top: 7px; }
    pre.out {
      margin: 0;
      padding: 7px 8px;
      border-radius: 7px;
      background: rgba(0, 0, 0, 0.34);
      border: 1px solid rgba(255, 255, 255, 0.05);
      color: #cbd6cb;
      font-family: var(--mono);
      font-size: 10px;
      line-height: 1.5;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 150px;
      overflow: auto;
      scrollbar-width: thin;
    }
    pre.out.stderr { color: #ffc9a3; border-color: rgba(255, 160, 90, 0.14); background: rgba(60, 30, 10, 0.18); }
    pre.out:empty { display: none; }
    .out-label { font-size: 8.5px; letter-spacing: 0.7px; text-transform: uppercase; color: var(--faint); padding-left: 2px; }
    .run-foot { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 7px; font-size: 9.5px; color: var(--faint); font-variant-numeric: tabular-nums; }
    .run-foot .ok { color: var(--ok); }
    .run-foot .bad { color: #ff9e9e; }

    .skeleton { display: flex; flex-direction: column; gap: 5px; padding: 2px 0 0; }
    .skeleton span {
      display: block;
      height: 6px;
      border-radius: 3px;
      background: rgba(255, 255, 255, 0.07);
      animation: skeleton-pulse 1.4s ease-in-out infinite;
    }
    .skeleton span:nth-child(2) { width: 76%; }
    .skeleton span:nth-child(3) { width: 48%; }
    @keyframes skeleton-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }

    .empty {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 7px;
      padding: 20px 16px 16px;
      text-align: center;
      color: var(--faint);
    }
    .empty-art {
      width: 52px;
      height: 40px;
      border-radius: 9px;
      border: 1px solid rgba(255, 255, 255, 0.09);
      background: rgba(0, 0, 0, 0.24);
      display: flex;
      align-items: center;
      justify-content: center;
      font-family: var(--mono);
      font-size: 13px;
      color: var(--lime);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.05);
      position: relative;
    }
    .empty-art::before {
      content: "";
      position: absolute;
      inset: 5px;
      border-radius: 5px;
      border: 1px dashed rgba(255, 180, 59, 0.14);
    }
    .empty-title { font-size: 11.5px; font-weight: 600; color: var(--muted); }
    .empty-text { font-size: 10.5px; color: var(--faint); max-width: 250px; line-height: 1.5; }
    .empty code { font-family: var(--mono); color: #cfe9cf; background: rgba(255, 255, 255, 0.05); padding: 1px 4px; border-radius: 3px; font-size: 9.5px; }

    .foot {
      display: flex;
      align-items: center;
      gap: 5px;
      padding: 8px 10px;
      border-top: 1px solid var(--line);
      background: rgba(0, 0, 0, 0.16);
    }
    .foot .spacer { flex: 1; }
    .foot .btn { min-height: 26px; padding: 0 8px; font-size: 10px; }
    .foot .btn.danger { color: #ffb3b3; border-color: rgba(255, 107, 107, 0.2); background: transparent; }
    .foot .btn.danger:hover { background: rgba(255, 107, 107, 0.1); }
    .foot .btn.danger.armed {
      background: rgba(255, 107, 107, 0.18);
      border-color: rgba(255, 107, 107, 0.55);
      color: #ffdada;
      animation: armed 0.9s ease-in-out infinite;
    }
    @keyframes armed { 50% { box-shadow: 0 0 0 2px rgba(255, 107, 107, 0.18); } }

    .pill {
      position: relative;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      min-height: 38px;
      padding: 0 11px;
      border-radius: 999px;
      border: 1px solid var(--line-strong);
      background: rgba(11, 15, 20, 0.98);
      color: var(--text);
      box-shadow: 0 14px 34px rgba(0, 0, 0, 0.5), inset 0 1px 0 rgba(255, 255, 255, 0.06);
      backdrop-filter: blur(16px);
      cursor: pointer;
      animation: panel-in 180ms ease;
    }
    .pill:hover { border-color: rgba(255, 180, 59, 0.3); }
    .pill .mark { font-size: 11px; padding: 3px 5px; border-radius: 6px; }
    .pill .label { font-size: 11.5px; font-weight: 650; letter-spacing: 0.2px; }
    .pill .dot { width: 6px; height: 6px; }
    .pill .badge-count { height: 16px; min-width: 16px; font-size: 9px; }
    .pill .pill-mode {
      font-size: 9px;
      font-weight: 720;
      letter-spacing: 0.5px;
      padding: 2px 5px;
      border-radius: 5px;
      border: 1px solid var(--line-strong);
      background: rgba(255, 255, 255, 0.06);
      color: var(--muted);
    }
    .pill .pill-mode[data-mode="read"] {
      color: #c3dcff;
      border-color: rgba(120, 180, 255, 0.38);
      background: rgba(120, 180, 255, 0.12);
    }
    .pill .pill-mode[data-mode="full"] {
      color: #f7d79a;
      border-color: rgba(245, 196, 81, 0.42);
      background: rgba(245, 196, 81, 0.12);
    }

    /* --- collapsible run cards, filter bar, live state --- */
    @keyframes caret { 0%, 49% { opacity: 1; } 50%, 100% { opacity: 0.15; } }
    @keyframes sweep { from { background-position: -40% 0; } to { background-position: 140% 0; } }
    @keyframes card-in { from { opacity: 0; transform: translateY(8px) scale(0.985); } to { opacity: 1; transform: none; } }
    @keyframes pill-beat { 0%, 100% { box-shadow: 0 0 0 0 rgba(255, 180, 59, 0); } 50% { box-shadow: 0 0 0 5px rgba(255, 180, 59, 0.22); } }
    .card { animation: card-in 300ms cubic-bezier(0.34, 1.56, 0.64, 1) both; }
    .card.run { position: relative; overflow: hidden; transition: border-color 160ms ease; }
    .card.run[data-active="true"] { border-color: rgba(120, 211, 196, 0.3); }
    .card.run[data-active="true"]::after {
      content: "";
      position: absolute;
      top: 0; left: 0; right: 0;
      height: 2px;
      background: linear-gradient(90deg, transparent, var(--cyan), transparent);
      background-size: 40% 100%;
      background-repeat: no-repeat;
      animation: sweep 1.5s linear infinite;
    }
    .run-toggle {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 20px;
      height: 20px;
      margin-left: -4px;
      border: 0;
      border-radius: 5px;
      background: transparent;
      color: var(--faint);
      transition: transform 200ms cubic-bezier(0.34, 1.56, 0.64, 1), color 140ms ease, background 140ms ease;
    }
    .run-toggle:hover { background: rgba(255, 255, 255, 0.07); color: var(--text); }
    .run-toggle:focus-visible { outline: 2px solid var(--lime); outline-offset: 1px; }
    .run-toggle svg { width: 12px; height: 12px; display: block; }
    .card.run[data-collapsed="true"] .run-toggle { transform: rotate(-90deg); }
    .run-head { cursor: pointer; }
    .run-elapsed { font-family: var(--mono); font-size: 9.5px; color: var(--muted); font-variant-numeric: tabular-nums; }
    .card.run[data-collapsed="true"] .out-wrap,
    .card.run[data-collapsed="true"] .meta { display: none; }
    .card.run[data-collapsed="true"] .cmd-wrap pre.cmd { max-height: 2.9em; overflow: hidden; -webkit-mask-image: linear-gradient(#000 55%, transparent); mask-image: linear-gradient(#000 55%, transparent); }
    .run-summary { display: none; margin-top: 5px; font-family: var(--mono); font-size: 9.5px; color: var(--faint); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .card.run[data-collapsed="true"] .run-summary { display: block; }
    .card.run[data-collapsed="true"] .run-foot { display: none; }
    .out-tools { display: flex; align-items: center; gap: 4px; margin-top: 4px; }
    .out-tools .btn { min-height: 21px; padding: 0 7px; font-size: 9.5px; }
    pre.out.is-tall { max-height: 420px; }
    .filter-bar { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
    .filter-bar input {
      flex: 1 1 110px;
      min-width: 0;
      height: 24px;
      padding: 0 8px 0 24px;
      border-radius: 7px;
      border: 1px solid var(--line);
      background: rgba(255, 255, 255, 0.035) no-repeat 7px center / 11px url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%2384908a' stroke-width='2.2' stroke-linecap='round'%3E%3Ccircle cx='11' cy='11' r='7'/%3E%3Cpath d='m20 20-3.5-3.5'/%3E%3C/svg%3E");
      color: var(--text);
      font-size: 11px;
      outline: none;
      transition: border-color 140ms ease, background-color 140ms ease;
    }
    .filter-bar input::placeholder { color: var(--faint); }
    .filter-bar input:focus { border-color: rgba(255, 180, 59, 0.45); background-color: rgba(255, 255, 255, 0.05); }
    .filter-chip {
      height: 22px;
      padding: 0 8px;
      border-radius: 999px;
      border: 1px solid var(--line);
      background: transparent;
      color: var(--muted);
      font-size: 10px;
      font-weight: 600;
      transition: background 140ms ease, color 140ms ease, border-color 140ms ease;
    }
    .filter-chip:hover { color: var(--text); border-color: var(--line-strong); }
    .filter-chip[aria-pressed="true"] { color: #1b1100; background: var(--lime); border-color: transparent; }
    .section-tools { display: flex; align-items: center; gap: 6px; }
    .link-btn { border: 0; background: transparent; color: var(--muted); font-size: 10px; font-weight: 600; padding: 2px 5px; border-radius: 4px; text-transform: none; letter-spacing: 0; }
    .link-btn:hover { color: var(--text); background: rgba(255, 255, 255, 0.06); }
    .no-match { padding: 8px 2px; font-size: 10.5px; color: var(--faint); text-align: center; }
    .pill[data-busy="true"] .mark { animation: pill-beat 1.2s ease-in-out infinite; }

    .toasts {
      position: fixed;
      left: 50%;
      bottom: 22px;
      transform: translateX(-50%);
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 6px;
      z-index: 2147483002;
      pointer-events: none;
      max-width: min(360px, calc(100vw - 32px));
    }
    .toast {
      display: flex;
      align-items: center;
      gap: 7px;
      padding: 8px 11px;
      border-radius: 9px;
      border: 1px solid var(--line-strong);
      background: rgba(16, 20, 17, 0.96);
      color: var(--text);
      font-size: 11px;
      box-shadow: 0 12px 30px rgba(0, 0, 0, 0.45);
      animation: toast-in 180ms ease;
    }
    .toast::before { content: ""; width: 5px; height: 5px; border-radius: 50%; background: var(--cyan); flex: none; }
    .toast.success::before { background: var(--lime); }
    .toast.error::before { background: var(--red); }
    .toast.warn::before { background: var(--amber); }
    @keyframes toast-in { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }

    .sr-only {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      white-space: nowrap;
      border: 0;
    }

    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after {
        animation-duration: 0.001ms !important;
        animation-iteration-count: 1 !important;
        transition-duration: 0.001ms !important;
      }
    }
  `;

  const RESULT_CSS = `
    :host { all: initial; display: block; margin: 14px 0; }
    *, *::before, *::after { box-sizing: border-box; }
    .wrap {
      --line: rgba(255, 255, 255, 0.08);
      --muted: #9aa6a0;
      --faint: #84908a;
      --lime: #ffb43b;
      --ok: #6bd49f;
      --cyan: #78d3c4;
      --red: #ff6b6b;
      --amber: #e9c36b;
      --mono: "JetBrains Mono", "Cascadia Code", ui-monospace, "SFMono-Regular", Consolas, monospace;
      font-family: "Archivo", "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif;
      font-size: 13px;
      line-height: 1.45;
      color: #e8ede9;
      color-scheme: dark;
      border-radius: 12px;
      border: 1px solid var(--line);
      background: #0d1117;
      box-shadow: 0 8px 26px rgba(0, 0, 0, 0.26);
      overflow: hidden;
      max-width: 880px;
      border-left: 3px solid var(--lime);
    }
    .wrap[data-status="error"], .wrap[data-status="denied"] { border-left-color: var(--red); }
    .wrap[data-status="cancelled"] { border-left-color: var(--amber); }
    .hdr {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 9px 12px;
      border-bottom: 1px solid var(--line);
      background: rgba(255, 255, 255, 0.018);
    }
    .mark {
      display: inline-flex;
      font-family: var(--mono);
      font-size: 10px;
      font-weight: 700;
      color: #1b1100;
      background: var(--lime);
      padding: 2px 5px;
      border-radius: 5px;
    }
    .title { font-size: 10.5px; font-weight: 650; letter-spacing: 1px; text-transform: uppercase; color: var(--muted); }
    .spacer { flex: 1; }
    .chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      height: 19px;
      padding: 0 7px;
      border-radius: 5px;
      border: 1px solid rgba(255, 255, 255, 0.08);
      background: rgba(255, 255, 255, 0.045);
      color: var(--muted);
      font-size: 10px;
      white-space: nowrap;
    }
    .chip.ok { color: var(--ok); background: rgba(107, 212, 159, 0.08); border-color: rgba(107, 212, 159, 0.22); }
    .chip.bad { color: #ffb1b1; background: rgba(255, 107, 107, 0.09); border-color: rgba(255, 107, 107, 0.22); }
    .chip.warn { color: #ffe0a0; background: rgba(245, 196, 81, 0.09); border-color: rgba(245, 196, 81, 0.22); }
    .body { padding: 10px 12px 11px; display: flex; flex-direction: column; gap: 8px; }
    .cmd-row { position: relative; }
    pre.cmd {
      margin: 0;
      padding: 8px 9px;
      border-radius: 7px;
      border: 1px solid rgba(255, 255, 255, 0.055);
      background: rgba(0, 0, 0, 0.32);
      color: #dce6dc;
      font-family: var(--mono);
      font-size: 11px;
      line-height: 1.5;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 120px;
      overflow: auto;
      scrollbar-width: thin;
    }
    .meta { display: flex; flex-wrap: wrap; gap: 4px; }
    .meta .chip.path { font-family: var(--mono); max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
    .out-label { font-size: 8.5px; letter-spacing: 0.8px; text-transform: uppercase; color: var(--faint); margin-bottom: -4px; }
    pre.out {
      margin: 0;
      padding: 8px 9px;
      border-radius: 7px;
      border: 1px solid rgba(255, 255, 255, 0.055);
      background: rgba(0, 0, 0, 0.34);
      color: #cbd6cb;
      font-family: var(--mono);
      font-size: 10.5px;
      line-height: 1.5;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 280px;
      overflow: auto;
      scrollbar-width: thin;
    }
    pre.out.stderr { color: #ffc9a3; border-color: rgba(255, 160, 90, 0.16); background: rgba(60, 30, 10, 0.2); }
    pre.out:empty { display: none; }
    .note { font-size: 10.5px; color: var(--faint); }
    .foot {
      display: flex;
      align-items: center;
      gap: 7px;
      flex-wrap: wrap;
      padding: 8px 12px;
      border-top: 1px solid var(--line);
      background: rgba(0, 0, 0, 0.14);
      font-size: 10px;
      color: var(--faint);
    }
    .btn {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 26px;
      padding: 0 9px;
      border-radius: 6px;
      border: 1px solid rgba(255, 255, 255, 0.12);
      background: rgba(255, 255, 255, 0.045);
      color: #e8ede9;
      font-size: 10.5px;
      font-weight: 600;
      cursor: pointer;
      font-family: inherit;
    }
    .btn:hover { background: rgba(255, 255, 255, 0.085); }
    .btn.primary { background: var(--lime); border-color: rgba(255, 180, 59, 0.6); color: #1a1209; }
    .btn.primary:hover { background: #ffd08d; border-color: #ffe0af; }
    .btn:focus-visible { outline: 2px solid var(--lime); outline-offset: 2px; }
    pre.cmd:focus-visible, pre.out:focus-visible { outline: 2px solid var(--lime); outline-offset: -2px; }
    .btn[hidden] { display: none; }
    .foot .spacer { flex: 1; }
    .sent { color: var(--ok); display: inline-flex; align-items: center; gap: 4px; }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { transition-duration: 0.001ms !important; animation-duration: 0.001ms !important; }
    }
  `;

  /* ------------------------------------------------------------------ */
  /* Small helpers                                                       */
  /* ------------------------------------------------------------------ */

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtDuration(ms) {
    if (!Number.isFinite(Number(ms))) return "";
    const n = Math.max(0, Number(ms));
    if (n < 1000) return Math.round(n) + " ms";
    if (n < 60000) return (n / 1000).toFixed(n < 10000 ? 2 : 1).replace(/\.0$/, "") + " s";
    const m = Math.floor(n / 60000);
    const s = Math.round((n % 60000) / 1000);
    return m + "m " + s + "s";
  }

  function fmtAgo(ts) {
    if (!ts) return "";
    const diff = Math.max(0, Date.now() - Number(ts));
    if (diff < 4500) return "just now";
    if (diff < 60000) return Math.floor(diff / 1000) + "s ago";
    if (diff < 3600000) return Math.floor(diff / 60000) + "m ago";
    return Math.floor(diff / 3600000) + "h ago";
  }

  function statusLabel(status) {
    switch (status) {
      case "submitting": return "Submitting";
      case "queued": return "Queued";
      case "awaiting_approval": return "Awaiting approval";
      case "approved": return "Approved";
      case "starting": return "Starting";
      case "running": return "Running";
      case "stopping": return "Stopping";
      case "exited": return "Exited";
      case "done": return "Exit 0";
      case "error": return "Failed";
      case "denied": return "Denied";
      case "cancelled": return "Cancelled";
      default: return status ? String(status) : "Pending";
    }
  }

  function resultTone(result) {
    if (!result) return "";
    if (result.status === "denied") return "denied";
    if (result.status === "cancelled") return "cancelled";
    if (result.status === "error" || (result.code != null && result.code !== 0)) return "error";
    return "ok";
  }

  function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(text).then(() => true).catch(() => fallbackCopy(text));
      }
    } catch {
      /* fall through */
    }
    return Promise.resolve(fallbackCopy(text));
  }

  function fallbackCopy(text) {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      area.style.pointerEvents = "none";
      area.style.top = "0";
      area.style.left = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }

  const ICONS = {
    chevron: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>',
    gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.6-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z"/></svg>',
    external: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>',
    copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>',
    alert: '<svg class="banner-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 9v4"/><path d="M12 17h.01"/><path d="M10.3 3.9 2.4 17.6a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m4 12 5 5L20 6"/></svg>',
  };

  /* ------------------------------------------------------------------ */
  /* HUD                                                                 */
  /* ------------------------------------------------------------------ */

  function createHud(options) {
    const opts = options || {};
    const callbacks = opts.callbacks || {};
    const host = document.createElement("div");
    host.setAttribute("data-arbiter-ui", "hud");
    host.style.cssText =
      "position: fixed; top: 16px; right: 16px; z-index: 2147483001; display: block; " +
      "width: 364px; max-width: calc(100vw - 24px);";
    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = HUD_CSS;
    shadow.appendChild(style);

    const root = document.createElement("div");
    root.className = "root";
    root.innerHTML = `
      <section class="panel" role="region" aria-label="Arbiter execution panel">
        <header class="hdr" id="drag">
          <div class="brand">
            <span class="mark" aria-hidden="true">&gt;<span class="cursor">_</span></span>
            <div class="titles">
              <span class="name">Arbiter</span>
              <span class="status"><span class="dot" id="statusDot" data-conn="disconnected"></span><span id="statusText" aria-live="polite">Offline</span></span>
            </div>
          </div>
          <div class="hdr-actions">
            <span class="badge-count" id="headerCount" hidden aria-label="Pending items">0</span>
            <button class="icon-btn" id="collapseBtn" type="button" title="Collapse panel" aria-label="Collapse Arbiter panel" aria-expanded="true" aria-controls="body">${ICONS.chevron}</button>
          </div>
        </header>

        <div class="body" id="body">
          <div class="banner danger" id="emergencyBanner" hidden role="alert">
            ${ICONS.alert}
            <div style="flex:1">
              <strong>Emergency stop engaged</strong>
              <span id="emergencyReason">All execution is blocked until you reset.</span>
              <div class="banner-actions"><button class="btn small" id="emergencyReset" type="button">Reset emergency stop</button></div>
            </div>
          </div>

          <div class="banner warn" id="offlineBanner" hidden>
            ${ICONS.alert}
            <div style="flex:1">
              <strong id="offlineTitle">Service offline</strong>
              <span id="offlineText">Waiting for the local service.</span>
              <div class="banner-actions">
                <button class="btn small" id="retryBtn" type="button">Retry</button>
                <button class="btn small ghost" id="pairSettingsBtn" type="button">Settings</button>
              </div>
            </div>
          </div>

          <div class="agent-row" id="agentRow">
            <div class="agent-copy">
              <div class="agent-title">Agent mode <span class="chip lime" id="agentChip" hidden>ON</span></div>
              <div class="agent-hint" id="agentHint">Enable to let the AI request commands.</div>
            </div>
            <label class="switch" title="Toggle agent mode">
              <input type="checkbox" id="agentToggle" aria-label="Agent mode" aria-describedby="agentHint" />
              <span class="track" aria-hidden="true"></span>
            </label>
          </div>

          <div class="agent-row access-row" id="accessRow" data-mode="ask" hidden>
            <div class="agent-copy">
              <div class="agent-title">Access</div>
              <div class="agent-hint" id="accessHint">Ask before every command.</div>
            </div>
            <div class="access-seg" id="accessMode" role="radiogroup" aria-label="Access mode" aria-describedby="accessHint">
              <button type="button" role="radio" data-access="ask" aria-checked="true" title="Ask before every command">Ask</button>
              <button type="button" role="radio" data-access="read" aria-checked="false" title="Run read-only commands, deny anything that can change your PC">Read</button>
              <button type="button" role="radio" data-access="full" aria-checked="false" title="Run every non-critical command without a card">Full</button>
            </div>
          </div>

          <div class="teach-row" id="teachRow" hidden>
            <button class="btn small ghost" id="teachBtn" type="button">Teach AI to use Arbiter</button>
            <span class="hint">Sends setup instructions as a message in this chat.</span>
          </div>

          <section class="section" id="approvalsSection" hidden>
            <div class="section-head"><span role="heading" aria-level="2">Approvals</span><span class="count" id="approvalCount"></span></div>
            <div class="sr-only" id="approvalStatus" role="status" aria-live="polite"></div>
            <div class="stack" id="approvalList"></div>
          </section>

          <section class="section" id="runsSection" hidden>
            <div class="section-head"><span role="heading" aria-level="2">Activity</span><span class="section-tools"><button class="link-btn" id="clearFinishedBtn" type="button" hidden title="Remove finished commands from this list">Clear finished</button><span class="count" id="runCount"></span></span></div>
            <div class="filter-bar" id="filterBar" hidden>
              <input id="filterInput" type="search" placeholder="Search commands and output" aria-label="Search activity" autocomplete="off" spellcheck="false" />
              <button class="filter-chip" type="button" data-filter="all" aria-pressed="true">All</button>
              <button class="filter-chip" type="button" data-filter="running" aria-pressed="false">Running</button>
              <button class="filter-chip" type="button" data-filter="failed" aria-pressed="false">Failed</button>
            </div>
            <div class="stack" id="runList"></div>
            <div class="no-match" id="noMatch" hidden>No activity matches your search.</div>
          </section>

          <section class="section" id="sessionsSection" hidden>
            <div class="section-head"><span role="heading" aria-level="2">Terminals</span><span class="count" id="sessionCount"></span></div>
            <div class="stack" id="sessionList"></div>
          </section>

          <div class="empty" id="emptyState">
            <div class="empty-art" aria-hidden="true">&gt;_</div>
            <div class="empty-title" id="emptyTitle">Agent mode is off</div>
            <div class="empty-text" id="emptyText">Turn it on, then ask the AI to run a command. Arbiter only executes fences tagged <code>arbiter</code>.</div>
          </div>
        </div>

        <footer class="foot">
          <button class="btn ghost" id="stopAllBtn" type="button" title="Cancel every running command">Stop all</button>
          <button class="btn danger" id="emergencyBtn" type="button" title="Kill all processes and block new work">Emergency</button>
          <span class="spacer"></span>
          <button class="icon-btn" id="controlBtn" type="button" title="Open control panel" aria-label="Open control panel">${ICONS.external}</button>
          <button class="icon-btn" id="settingsBtn" type="button" title="Arbiter settings" aria-label="Open Arbiter settings">${ICONS.gear}</button>
        </footer>
      </section>

      <button class="pill" id="pill" type="button" hidden aria-label="Open Arbiter panel">
        <span class="mark" aria-hidden="true">&gt;_</span>
        <span class="dot" id="pillDot" data-conn="disconnected"></span>
        <span class="label">Arbiter</span>
        <span class="pill-mode" id="pillMode" data-mode="ask" hidden>ASK</span>
        <span class="badge-count" id="pillCount" hidden>0</span>
      </button>
      <div class="toasts" id="toasts" aria-live="polite" aria-atomic="false"></div>
    `;
    shadow.appendChild(root);

    const $ = (id) => root.querySelector("#" + id);
    const ui = {
      panel: root.querySelector(".panel"),
      drag: $("drag"),
      collapseBtn: $("collapseBtn"),
      clearFinishedBtn: $("clearFinishedBtn"),
      filterBar: $("filterBar"),
      filterInput: $("filterInput"),
      noMatch: $("noMatch"),
      body: $("body"),
      statusDot: $("statusDot"),
      statusText: $("statusText"),
      headerCount: $("headerCount"),
      emergencyBanner: $("emergencyBanner"),
      emergencyReason: $("emergencyReason"),
      emergencyReset: $("emergencyReset"),
      offlineBanner: $("offlineBanner"),
      offlineTitle: $("offlineTitle"),
      offlineText: $("offlineText"),
      retryBtn: $("retryBtn"),
      pairSettingsBtn: $("pairSettingsBtn"),
      agentRow: $("agentRow"),
      agentChip: $("agentChip"),
      agentHint: $("agentHint"),
      agentToggle: $("agentToggle"),
      accessRow: $("accessRow"),
      accessMode: $("accessMode"),
      accessHint: $("accessHint"),
      teachRow: $("teachRow"),
      teachBtn: $("teachBtn"),
      approvalsSection: $("approvalsSection"),
      approvalCount: $("approvalCount"),
      approvalStatus: $("approvalStatus"),
      approvalList: $("approvalList"),
      runsSection: $("runsSection"),
      runCount: $("runCount"),
      runList: $("runList"),
      sessionsSection: $("sessionsSection"),
      sessionCount: $("sessionCount"),
      sessionList: $("sessionList"),
      emptyState: $("emptyState"),
      emptyTitle: $("emptyTitle"),
      emptyText: $("emptyText"),
      stopAllBtn: $("stopAllBtn"),
      emergencyBtn: $("emergencyBtn"),
      controlBtn: $("controlBtn"),
      settingsBtn: $("settingsBtn"),
      pill: $("pill"),
      pillDot: $("pillDot"),
      pillMode: $("pillMode"),
      pillCount: $("pillCount"),
      toasts: $("toasts"),
    };

    const state = {
      connection: "disconnected",
      port: 17373,
      server: null,
      authError: null,
      lastError: null,
      emergency: { engaged: false },
      agentMode: false,
      teaching: false,
      approvals: new Map(),
      approvalEls: new Map(),
      announcedApprovals: -1,
      runs: new Map(),
      runEls: new Map(),
      sessions: new Map(),
      sessionEls: new Map(),
      collapsed: false,
      position: null,
      emergencyArmed: false,
      emergencyArmTimer: null,
      tickTimer: null,
      runTimer: null,
      filter: { text: "", status: "all" },
    };

    /* ---------------------------------------------------------------- */
    /* Toast + copy                                                     */
    /* ---------------------------------------------------------------- */

    function toast(message, kind) {
      const node = document.createElement("div");
      node.className = "toast" + (kind ? " " + kind : "");
      node.textContent = String(message);
      ui.toasts.appendChild(node);
      setTimeout(() => {
        node.style.opacity = "0";
        node.style.transition = "opacity 180ms ease";
        setTimeout(() => node.remove(), 220);
      }, 3600);
      while (ui.toasts.children.length > 3) ui.toasts.firstElementChild.remove();
    }

    function copy(value, label) {
      void copyText(String(value)).then((ok) => {
        toast(ok ? (label || "Copied to clipboard") : "Copy failed — select the text manually", ok ? "success" : "error");
      });
    }

    function addCopyButton(container, getValue) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "copy";
      button.title = "Copy command";
      button.setAttribute("aria-label", "Copy command");
      button.innerHTML = ICONS.copy;
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        copy(getValue(), "Command copied");
      });
      container.appendChild(button);
      return button;
    }

    /* ---------------------------------------------------------------- */
    /* Position, collapse, dragging                                     */
    /* ---------------------------------------------------------------- */

    function loadPrefs() {
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return;
        const saved = JSON.parse(raw);
        if (saved && typeof saved === "object") {
          if (Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
            state.position = { left: saved.left, top: saved.top };
          }
          state.collapsed = Boolean(saved.collapsed);
        }
      } catch {
        /* storage unavailable */
      }
    }

    function savePrefs() {
      try {
        localStorage.setItem(
          STORAGE_KEY,
          JSON.stringify({ ...(state.position || {}), collapsed: state.collapsed }),
        );
      } catch {
        /* storage unavailable */
      }
    }

    function applyPosition() {
      if (state.position) {
        host.style.left = Math.round(state.position.left) + "px";
        host.style.top = Math.round(state.position.top) + "px";
        host.style.right = "auto";
      }
      clampPosition();
    }

    function clampPosition() {
      if (!state.position) return;
      const rect = host.getBoundingClientRect();
      const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
      const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
      const left = Math.min(Math.max(8, state.position.left), maxLeft);
      const top = Math.min(Math.max(8, state.position.top), maxTop);
      state.position = { left, top };
      host.style.left = Math.round(left) + "px";
      host.style.top = Math.round(top) + "px";
      host.style.right = "auto";
    }

    function setCollapsed(collapsed, persist) {
      const wasCollapsed = state.collapsed;
      state.collapsed = Boolean(collapsed);
      ui.panel.hidden = state.collapsed;
      ui.pill.hidden = !state.collapsed;
      ui.collapseBtn.setAttribute("aria-expanded", state.collapsed ? "false" : "true");
      host.style.width = state.collapsed ? "auto" : "364px";
      if (!state.collapsed) clampPosition();
      if (persist !== false) savePrefs();
      if (state.collapsed) ui.pill.focus({ preventScroll: true });
      else if (wasCollapsed) ui.collapseBtn.focus({ preventScroll: true });
    }

    function beginDrag(event) {
      if (event.button != null && event.button !== 0) return;
      if (event.target.closest("button, input, label, a")) return;
      const rect = host.getBoundingClientRect();
      const startX = event.clientX;
      const startY = event.clientY;
      let left = rect.left;
      let top = rect.top;
      let moved = false;
      const pointerId = event.pointerId;

      function move(ev) {
        if (ev.pointerId !== pointerId) return;
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (Math.abs(dx) + Math.abs(dy) > 2) moved = true;
        const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
        const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
        state.position = {
          left: Math.min(Math.max(8, left + dx), maxLeft),
          top: Math.min(Math.max(8, top + dy), maxTop),
        };
        host.style.left = Math.round(state.position.left) + "px";
        host.style.top = Math.round(state.position.top) + "px";
        host.style.right = "auto";
      }

      function end(ev) {
        if (ev && ev.pointerId !== pointerId) return;
        window.removeEventListener("pointermove", move, true);
        window.removeEventListener("pointerup", end, true);
        window.removeEventListener("pointercancel", end, true);
        if (moved) savePrefs();
      }

      window.addEventListener("pointermove", move, true);
      window.addEventListener("pointerup", end, true);
      window.addEventListener("pointercancel", end, true);
      event.preventDefault();
    }

    /* ---------------------------------------------------------------- */
    /* Events                                                           */
    /* ---------------------------------------------------------------- */

    // Keep page-level keyboard shortcuts away from HUD typing.
    for (const type of ["keydown", "keyup", "keypress", "beforeinput", "input", "compositionstart", "compositionend"]) {
      host.addEventListener(type, (event) => {
        event.stopPropagation();
        if (type === "keydown" && event.key === "Escape" && !state.collapsed) {
          setCollapsed(true);
        }
      });
    }

    ui.drag.addEventListener("pointerdown", beginDrag);
    ui.collapseBtn.addEventListener("click", () => setCollapsed(true));
    ui.pill.addEventListener("click", () => setCollapsed(false));

    ui.agentToggle.addEventListener("change", () => {
      callbacks.onToggleAgent?.(ui.agentToggle.checked);
    });

    ui.accessMode.addEventListener("click", (event) => {
      const button = event.target.closest("[data-access]");
      if (!button) return;
      callbacks.onAccessMode?.(button.dataset.access);
    });

    ui.accessMode.addEventListener("keydown", (event) => {
      const keys = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"];
      if (!keys.includes(event.key)) return;
      const buttons = [...ui.accessMode.querySelectorAll("[data-access]")];
      const current = buttons.findIndex((button) => button.getAttribute("aria-checked") === "true");
      let next = current;
      if (event.key === "Home") next = 0;
      else if (event.key === "End") next = buttons.length - 1;
      else {
        const step = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1;
        next = (current + step + buttons.length) % buttons.length;
      }
      event.preventDefault();
      buttons[next].focus();
      callbacks.onAccessMode?.(buttons[next].dataset.access);
    });

    ui.teachBtn.addEventListener("click", () => callbacks.onTeach?.());
    ui.retryBtn.addEventListener("click", () => callbacks.onRetry?.());
    ui.pairSettingsBtn.addEventListener("click", () => callbacks.onOpenOptions?.());
    ui.controlBtn.addEventListener("click", () => callbacks.onOpenControl?.());
    ui.settingsBtn.addEventListener("click", () => callbacks.onOpenOptions?.());
    ui.stopAllBtn.addEventListener("click", () => callbacks.onStopAll?.());

    ui.emergencyReset.addEventListener("click", () => {
      callbacks.onEmergency?.(false);
    });

    ui.emergencyBtn.addEventListener("click", () => {
      if (state.emergency.engaged) {
        callbacks.onEmergency?.(false);
        return;
      }
      if (!state.emergencyArmed) {
        state.emergencyArmed = true;
        ui.emergencyBtn.classList.add("armed");
        ui.emergencyBtn.textContent = "Confirm?";
        clearTimeout(state.emergencyArmTimer);
        state.emergencyArmTimer = setTimeout(() => {
          state.emergencyArmed = false;
          ui.emergencyBtn.classList.remove("armed");
          ui.emergencyBtn.textContent = "Emergency";
        }, 3200);
        return;
      }
      clearTimeout(state.emergencyArmTimer);
      state.emergencyArmed = false;
      ui.emergencyBtn.classList.remove("armed");
      ui.emergencyBtn.textContent = "Emergency";
      callbacks.onEmergency?.(true);
    });

    ui.approvalList.addEventListener("click", (event) => {
      const button = event.target.closest("[data-act]");
      if (!button) return;
      const card = button.closest("[data-approval-id]");
      if (!card) return;
      const approvalId = card.getAttribute("data-approval-id");
      const act = button.getAttribute("data-act");
      const decision = act === "deny" ? "deny" : "approve";
      const scope = act === "approve-session" ? "session" : "once";
      for (const el of card.querySelectorAll("button")) el.disabled = true;
      card.classList.toggle("approved", decision === "approve");
      card.classList.toggle("denied", decision === "deny");
      const note = card.querySelector(".decision-note");
      if (note) {
        note.hidden = false;
        note.innerHTML = '<span class="spinner" aria-hidden="true"></span><span>Sent to service — waiting for result…</span>';
      }
      callbacks.onDecision?.(approvalId, decision, scope);
    });

    ui.runList.addEventListener("click", (event) => {
      const copyOut = event.target.closest("[data-copy-out]");
      if (copyOut) {
        const record = state.runs.get(copyOut.closest(".card.run")?.getAttribute("data-request-id"));
        if (record) copy([record.stdout, record.stderr].filter(Boolean).join("\n"), "Output copied");
        return;
      }
      const expandOut = event.target.closest("[data-expand-out]");
      if (expandOut) {
        const pressed = expandOut.getAttribute("aria-pressed") !== "true";
        expandOut.setAttribute("aria-pressed", String(pressed));
        expandOut.textContent = pressed ? "Shrink" : "Expand";
        expandOut.closest(".out-wrap")?.querySelectorAll("pre.out").forEach((el) => el.classList.toggle("is-tall", pressed));
        return;
      }
      const head = event.target.closest(".run-head");
      if (head && !event.target.closest("[data-stop-request]")) {
        const record = state.runs.get(head.closest(".card.run")?.getAttribute("data-request-id"));
        if (record) setRunCollapsed(record, !record.collapsed, true);
        return;
      }
      const stop = event.target.closest("[data-stop-request]");
      if (stop) {
        stop.disabled = true;
        stop.textContent = "Stopping…";
        callbacks.onCancel?.(stop.getAttribute("data-stop-request"));
        return;
      }
      const copyBtn = event.target.closest("[data-copy-run]");
      if (copyBtn) {
        const run = state.runs.get(copyBtn.getAttribute("data-copy-run"));
        if (run) copy(run.command || "", "Command copied");
      }
    });

    ui.sessionList.addEventListener("click", (event) => {
      const stop = event.target.closest("[data-stop-session]");
      if (stop) {
        stop.disabled = true;
        stop.textContent = "Stopping…";
        callbacks.onStopSession?.(stop.getAttribute("data-stop-session"));
        return;
      }
      const copyId = event.target.closest("[data-copy-session]");
      if (copyId) copy(copyId.getAttribute("data-copy-session"), "Terminal id copied");
    });

    ui.filterInput.addEventListener("input", () => {
      state.filter.text = ui.filterInput.value.trim();
      applyRunFilter();
    });
    ui.filterBar.addEventListener("click", (event) => {
      const chip = event.target.closest("[data-filter]");
      if (!chip) return;
      state.filter.status = chip.getAttribute("data-filter");
      ui.filterBar.querySelectorAll("[data-filter]").forEach((el) => {
        el.setAttribute("aria-pressed", String(el === chip));
      });
      applyRunFilter();
    });
    ui.clearFinishedBtn.addEventListener("click", () => {
      for (const record of [...state.runs.values()]) {
        if (!record.terminal) continue;
        record.card.remove();
        state.runs.delete(record.data.requestId);
        state.runEls.delete(record.data.requestId);
      }
      renderSections();
    });

    window.addEventListener("resize", () => clampPosition());

    loadPrefs();
    applyPosition();
    if (state.collapsed) {
      ui.panel.hidden = true;
      ui.pill.hidden = false;
      host.style.width = "auto";
    }

    state.runTimer = setInterval(() => {
      for (const record of state.runs.values()) {
        if (record.data.status === "running") refreshElapsed(record);
      }
    }, 1000);

    state.tickTimer = setInterval(() => {
      for (const [, card] of state.approvalEls) {
        const time = card.querySelector(".time");
        const approval = state.approvals.get(card.getAttribute("data-approval-id"));
        if (time && approval) time.textContent = fmtAgo(approval.createdAt);
      }
    }, 15000);

    host.__arbiterDestroy = () => {
      clearInterval(state.tickTimer);
      clearInterval(state.runTimer);
      clearTimeout(state.emergencyArmTimer);
      host.remove();
    };

    /* ---------------------------------------------------------------- */
    /* Rendering: approvals                                             */
    /* ---------------------------------------------------------------- */

    function approvalCard(approval) {
      const card = document.createElement("article");
      card.className = "card approval";
      card.setAttribute("data-approval-id", approval.approvalId);
      card.setAttribute("role", "group");
      card.setAttribute("aria-label", "Approval needed: " + (approval.title || "command"));
      const risk = approval.risk || { level: "medium", reasons: [] };
      const riskReasons = (risk.reasons || []).join(" · ");
      const isFile = approval.kind && approval.kind !== "exec" && approval.kind !== "session";
      const commandText = isFile
        ? [approval.path, approval.targetPath ? "-> " + approval.targetPath : ""].filter(Boolean).join("\n")
        : approval.command || "";
      const meta = [];
      if (approval.runtime) meta.push(`<span class="chip">${esc(approval.runtime)}</span>`);
      if (approval.cwd) meta.push(`<span class="chip path" title="${esc(approval.cwd)}">${esc(approval.cwd)}</span>`);
      if (isFile) meta.push('<span class="chip cyan">filesystem</span>');
      if (approval.bytes != null) meta.push(`<span class="chip">${esc(approval.bytes)} bytes</span>`);

      card.innerHTML = `
        <div class="card-top">
          <span class="risk" data-level="${esc(risk.level)}" title="${esc(riskReasons || "Risk assessed by the local service")}">${esc(risk.level)} risk</span>
          <span class="time">${esc(fmtAgo(approval.createdAt))}</span>
        </div>
        <div class="cmd-wrap">
          <pre class="cmd" tabindex="0" aria-label="Command awaiting approval">${esc(commandText || approval.title)}</pre>
        </div>
        <div class="meta">${meta.join("")}${risk.readOnly ? '<span class="chip lime">read-only</span>' : ""}</div>
        ${approval.reason ? `<p class="reason" title="${esc(approval.reason)}">${esc(approval.reason)}</p>` : ""}
        <div class="actions">
          <button class="btn primary grow" type="button" data-act="approve-once">Approve once</button>
          <button class="btn" type="button" data-act="approve-session" title="Approve this exact command for the rest of the service session">Session</button>
          <button class="btn deny" type="button" data-act="deny">Deny</button>
        </div>
        <div class="decision-note" hidden></div>
      `;
      addCopyButton(card.querySelector(".cmd-wrap"), () => commandText);
      return card;
    }

    function upsertApproval(approval) {
      if (!approval || !approval.approvalId) return;
      const existing = state.approvals.get(approval.approvalId);
      state.approvals.set(approval.approvalId, { ...existing, ...approval });
      let card = state.approvalEls.get(approval.approvalId);
      if (!card) {
        card = approvalCard(approval);
        state.approvalEls.set(approval.approvalId, card);
        ui.approvalList.appendChild(card);
      } else {
        const time = card.querySelector(".time");
        if (time) time.textContent = fmtAgo(approval.createdAt);
      }
      if (state.emergency.engaged) {
        for (const button of card.querySelectorAll('[data-act="approve-once"], [data-act="approve-session"]')) {
          button.disabled = true;
          button.title = "Reset the emergency stop first";
        }
      }
      renderSections();
    }

    function removeApprovalCard(approvalId, delay) {
      const card = state.approvalEls.get(approvalId);
      if (!card) return;
      state.approvalEls.delete(approvalId);
      state.approvals.delete(approvalId);
      if (delay) {
        setTimeout(() => {
          card.style.transition = "opacity 160ms ease, transform 160ms ease";
          card.style.opacity = "0";
          card.style.transform = "translateY(-3px)";
          setTimeout(() => {
            card.remove();
            renderSections();
          }, 180);
        }, delay);
      } else {
        card.remove();
        renderSections();
      }
    }

    function setApprovals(list) {
      const incoming = new Map();
      for (const approval of Array.isArray(list) ? list : []) {
        if (approval && approval.approvalId) incoming.set(approval.approvalId, approval);
      }
      for (const [id, card] of [...state.approvalEls]) {
        if (incoming.has(id)) continue;
        const resolved = card.classList.contains("approved") || card.classList.contains("denied");
        removeApprovalCard(id, resolved ? 1200 : 0);
      }
      for (const approval of incoming.values()) upsertApproval(approval);
      renderSections();
    }

    /* ---------------------------------------------------------------- */
    /* Rendering: runs                                                  */
    /* ---------------------------------------------------------------- */

    function runCard(run) {
      const card = document.createElement("article");
      card.className = "card run";
      card.setAttribute("data-request-id", run.requestId);
      card.innerHTML = `
        <div class="run-head">
          <button class="run-toggle" type="button" data-toggle-run aria-expanded="true" title="Collapse or expand" aria-label="Collapse or expand this command">${ICONS.chevron}</button>
          <span class="run-title">${esc(run.runtime || "command")}</span>
          <span class="status-chip" data-status="${esc(run.status || "queued")}">${esc(statusLabel(run.status))}</span>
          <span class="run-elapsed" data-elapsed hidden></span>
          <span class="grow"></span>
          <button class="stop-mini" type="button" data-stop-request="${esc(run.requestId)}" title="Cancel this command">Stop</button>
        </div>
        <div class="cmd-wrap"><pre class="cmd" tabindex="0">${esc(run.command || "")}</pre></div>
        <div class="run-summary" data-summary></div>
        <div class="meta"></div>
        <div class="out-wrap">
          <div class="skeleton"><span></span><span></span><span></span></div>
          <div class="out-label" data-label="stdout" hidden>stdout</div>
          <pre class="out stdout" tabindex="0" aria-label="Standard output" hidden></pre>
          <div class="out-label" data-label="stderr" hidden>stderr</div>
          <pre class="out stderr" tabindex="0" aria-label="Error output" hidden></pre>
          <div class="out-tools" data-out-tools hidden>
            <button class="btn small ghost" type="button" data-copy-out>${ICONS.copy} Copy output</button>
            <button class="btn small ghost" type="button" data-expand-out aria-pressed="false">Expand</button>
          </div>
        </div>
        <div class="run-foot"></div>
      `;
      const record = {
        data: run,
        card,
        stdout: "",
        stderr: "",
        pending: { stdout: "", stderr: "" },
        scheduled: false,
        terminal: false,
        local: true,
        collapsed: false,
        userToggled: false,
        firstSeen: Date.now(),
      };
      state.runs.set(run.requestId, record);
      state.runEls.set(run.requestId, card);
      addCopyButton(card.querySelector(".cmd-wrap"), () => record.data.command || "");
      ui.runList.appendChild(card);
      updateRunCard(record);
      renderSections();
      return record;
    }

    const ACTIVE_RUN_STATUSES = ["submitting", "queued", "awaiting_approval", "approved", "running"];

    function isActiveRun(record) {
      return ACTIVE_RUN_STATUSES.includes(record.data.status);
    }

    function isFailedRun(record) {
      const run = record.data;
      return ["error", "denied"].includes(run.status) || (run.code != null && run.code !== 0) || Boolean(run.timedOut);
    }

    function refreshElapsed(record) {
      const el = record.card.querySelector("[data-elapsed]");
      if (!el) return;
      if (record.data.status === "running") {
        const started = Number(record.data.startedAt) || record.firstSeen;
        el.hidden = false;
        const secs = Math.max(0, Math.floor((Date.now() - started) / 1000));
        el.textContent = secs < 60 ? secs + "s" : Math.floor(secs / 60) + "m " + String(secs % 60).padStart(2, "0") + "s";
      } else {
        el.hidden = true;
      }
    }

    function refreshSummary(record) {
      const el = record.card.querySelector("[data-summary]");
      if (!el) return;
      const run = record.data;
      const text = (record.stdout || "") + (record.stderr || "");
      const lines = text ? text.replace(/\n$/, "").split("\n").length : 0;
      const bits = [];
      if (run.code != null) bits.push("exit " + run.code);
      else if (isActiveRun(record)) bits.push(statusLabel(run.status).toLowerCase());
      if (run.durationMs != null) bits.push(fmtDuration(run.durationMs));
      bits.push(lines ? lines + (lines === 1 ? " line" : " lines") + " of output" : "no output");
      el.textContent = bits.join(" · ");
    }

    function setRunCollapsed(record, collapsed, byUser) {
      record.collapsed = Boolean(collapsed);
      if (byUser) record.userToggled = true;
      updateRunCard(record);
    }

    function runMatchesFilter(record) {
      const { text, status } = state.filter;
      if (status === "running" && !isActiveRun(record)) return false;
      if (status === "failed" && !isFailedRun(record)) return false;
      if (!text) return true;
      const needle = text.toLowerCase();
      return (
        String(record.data.command || "").toLowerCase().includes(needle) ||
        String(record.stdout || "").toLowerCase().includes(needle) ||
        String(record.stderr || "").toLowerCase().includes(needle)
      );
    }

    function applyRunFilter() {
      let shown = 0;
      for (const record of state.runs.values()) {
        const match = runMatchesFilter(record);
        record.card.hidden = !match;
        if (match) shown += 1;
      }
      ui.noMatch.hidden = shown > 0 || state.runs.size === 0;
    }

    function updateRunCard(record) {
      const run = record.data;
      const card = record.card;
      const statusChip = card.querySelector(".status-chip");
      if (statusChip) {
        statusChip.setAttribute("data-status", run.status || "queued");
        statusChip.textContent = statusLabel(run.status);
      }
      const title = card.querySelector(".run-title");
      if (title) title.textContent = run.runtime || "command";
      const command = card.querySelector("pre.cmd");
      if (command) command.textContent = run.command || "";
      const meta = card.querySelector(".meta");
      if (meta) {
        const bits = [];
        if (run.cwd) bits.push(`<span class="chip path" title="${esc(run.cwd)}">${esc(run.cwd)}</span>`);
        if (run.pid) bits.push(`<span class="chip">pid ${esc(run.pid)}</span>`);
        if (run.reason) bits.push(`<span class="chip" title="${esc(run.reason)}">${esc(run.reason)}</span>`);
        meta.innerHTML = bits.join("");
      }
      const stop = card.querySelector("[data-stop-request]");
      const active = ["submitting", "queued", "awaiting_approval", "approved", "running"].includes(run.status);
      if (stop) {
        stop.hidden = !active;
        stop.disabled = Boolean(run.cancelRequested);
        stop.textContent = run.cancelRequested ? "Stopping…" : "Stop";
      }
      card.setAttribute("data-active", active ? "true" : "false");
      card.setAttribute("data-collapsed", record.collapsed ? "true" : "false");
      const toggle = card.querySelector("[data-toggle-run]");
      if (toggle) toggle.setAttribute("aria-expanded", record.collapsed ? "false" : "true");
      refreshElapsed(record);
      refreshSummary(record);
      const skeleton = card.querySelector(".skeleton");
      const hasOutput = Boolean(record.stdout || record.stderr);
      if (skeleton) skeleton.hidden = hasOutput || record.terminal || !active;
      const foot = card.querySelector(".run-foot");
      if (foot) {
        const bits = [];
        if (run.status === "awaiting_approval") {
          bits.push('<span class="chip" style="color:#ffe3a3">waiting for your approval</span>');
        } else if (run.status === "submitting" || run.status === "queued" || run.status === "approved") {
          bits.push('<span class="chip">queued for execution</span>');
        }
        if (run.status === "running") bits.push('<span class="chip lime">live output</span>');
        if (run.code != null) {
          bits.push(`<span class="${run.code === 0 ? "ok" : "bad"}">exit ${esc(run.code)}</span>`);
        } else if (["error", "denied"].includes(run.status)) {
          bits.push(`<span class="bad">${esc(run.status === "denied" ? "not executed" : "failed")}</span>`);
        }
        if (run.durationMs != null) bits.push(`<span>${esc(fmtDuration(run.durationMs))}</span>`);
        if (run.timedOut) bits.push('<span class="bad">timed out</span>');
        if (run.cancelled) bits.push('<span>cancelled</span>');
        if (run.truncated) bits.push('<span title="Output was truncated">truncated</span>');
        if (run.cancelRequested && run.status === "running") bits.push('<span>stopping…</span>');
        if (run.error && !record.stderr) bits.push(`<span class="bad" title="${esc(run.error)}">${esc(run.error)}</span>`);
        foot.innerHTML = bits.join("");
      }
    }

    function upsertRun(run) {
      if (!run || !run.requestId) return;
      let record = state.runs.get(run.requestId);
      if (!record) {
        record = runCard(run);
        record.local = Boolean(run.__local);
      } else {
        record.data = { ...record.data, ...run };
        if (typeof run.stdout === "string" && run.stdout.length > record.stdout.length) record.stdout = run.stdout;
        if (typeof run.stderr === "string" && run.stderr.length > record.stderr.length) record.stderr = run.stderr;
        updateRunCard(record);
      }
      renderOutput(record);
      renderSections();
    }

    function renderOutput(record) {
      const stdoutEl = record.card.querySelector("pre.stdout");
      const stderrEl = record.card.querySelector("pre.stderr");
      const stdoutLabel = record.card.querySelector('[data-label="stdout"]');
      const stderrLabel = record.card.querySelector('[data-label="stderr"]');
      const skeleton = record.card.querySelector(".skeleton");
      if (stdoutEl) {
        const nearBottom = stdoutEl.scrollHeight - stdoutEl.scrollTop - stdoutEl.clientHeight < 36;
        stdoutEl.textContent = record.stdout;
        stdoutEl.hidden = !record.stdout;
        if (stdoutLabel) stdoutLabel.hidden = !record.stdout;
        if (nearBottom) stdoutEl.scrollTop = stdoutEl.scrollHeight;
      }
      if (stderrEl) {
        stderrEl.textContent = record.stderr;
        stderrEl.hidden = !record.stderr;
        if (stderrLabel) stderrLabel.hidden = !record.stderr;
      }
      if (skeleton) skeleton.hidden = Boolean(record.stdout || record.stderr) || record.terminal;
      const tools = record.card.querySelector("[data-out-tools]");
      if (tools) tools.hidden = !(record.stdout || record.stderr);
      refreshSummary(record);
      if (state.filter.text) applyRunFilter();
    }

    function appendOutput(requestId, stream, data) {
      let record = state.runs.get(requestId);
      if (!record) {
        record = runCard({ requestId, command: "", runtime: "", status: "running" });
      }
      const key = stream === "stderr" ? "stderr" : "stdout";
      record.pending[key] += typeof data === "string" ? data : "";
      if (!record.scheduled) {
        record.scheduled = true;
        requestAnimationFrame(() => {
          record.scheduled = false;
          record.stdout += record.pending.stdout;
          record.stderr += record.pending.stderr;
          record.pending.stdout = "";
          record.pending.stderr = "";
          renderOutput(record);
        });
      }
    }

    function finishRun(result) {
      if (!result || !result.requestId) return;
      let record = state.runs.get(result.requestId);
      if (!record) {
        upsertRun(result);
        record = state.runs.get(result.requestId);
      }
      if (!record) return;
      record.terminal = ["done", "error", "denied", "cancelled"].includes(result.status);
      record.data = { ...record.data, ...result };
      if (record.terminal && !record.userToggled && result.status === "done" && (result.code === 0 || result.code == null)) {
        record.collapsed = true;
      }
      if (typeof result.stdout === "string" && result.stdout.length > record.stdout.length) record.stdout = result.stdout;
      if (typeof result.stderr === "string" && result.stderr.length > record.stderr.length) record.stderr = result.stderr;
      // Flush any queued chunks before final render.
      record.stdout += record.pending.stdout;
      record.stderr += record.pending.stderr;
      record.pending.stdout = "";
      record.pending.stderr = "";
      updateRunCard(record);
      renderOutput(record);
      renderSections();
      pruneRuns();
    }

    function setRuns(list) {
      const incoming = Array.isArray(list) ? list : [];
      for (const run of incoming) {
        if (!run || !run.requestId) continue;
        const active = ["submitting", "queued", "awaiting_approval", "approved", "running"].includes(run.status);
        const known = state.runs.has(run.requestId);
        const recent = run.endedAt && Date.now() - run.endedAt < 60000;
        if (!active && !known && !recent) continue;
        upsertRun(run);
      }
      pruneRuns();
      renderSections();
    }

    function pruneRuns() {
      if (state.runEls.size <= 8) return;
      const removable = [...state.runs.values()]
        .filter((record) => record.terminal)
        .sort((a, b) => (a.data.endedAt || 0) - (b.data.endedAt || 0));
      for (const record of removable) {
        if (state.runEls.size <= 6) break;
        record.card.remove();
        state.runs.delete(record.data.requestId);
        state.runEls.delete(record.data.requestId);
      }
    }

    /* ---------------------------------------------------------------- */
    /* Rendering: terminals                                             */
    /* ---------------------------------------------------------------- */

    const ACTIVE_SESSION_STATUSES = ["starting", "queued", "awaiting_approval", "approved", "running", "stopping"];
    const MAX_SESSION_OUTPUT = 512 * 1024;

    function sessionCard(session) {
      const card = document.createElement("article");
      card.className = "card session";
      card.setAttribute("data-session-id", session.sessionId);
      card.innerHTML = `
        <div class="run-head">
          <span class="run-title"></span>
          <span class="status-chip" data-status="running"></span>
          <span class="grow"></span>
          <button class="stop-mini" type="button" title="Stop this terminal">Stop</button>
        </div>
        <div class="session-head">
          <span class="session-title"></span>
          <button class="session-id" type="button" title="Copy terminal id"></button>
        </div>
        <div class="cmd-wrap"><pre class="cmd" tabindex="0"></pre></div>
        <div class="meta"></div>
        <div class="out-wrap">
          <div class="skeleton"><span></span><span></span><span></span></div>
          <div class="out-label" data-label="stdout" hidden>live output</div>
          <pre class="out stdout" tabindex="0" aria-label="Terminal output" hidden></pre>
          <div class="out-label" data-label="stderr" hidden>stderr</div>
          <pre class="out stderr" tabindex="0" aria-label="Terminal error output" hidden></pre>
        </div>
        <div class="run-foot"></div>
      `;
      const record = {
        data: { ...session },
        card,
        stdout: "",
        stderr: "",
        pending: { stdout: "", stderr: "" },
        scheduled: false,
        terminal: false,
      };
      state.sessions.set(session.sessionId, record);
      state.sessionEls.set(session.sessionId, card);
      addCopyButton(card.querySelector(".cmd-wrap"), () => record.data.command || "");
      ui.sessionList.appendChild(card);
      updateSessionCard(record);
      renderSections();
      return record;
    }

    function appendSpan(parent, text, className, title) {
      const span = document.createElement("span");
      if (className) span.className = className;
      if (title) span.title = title;
      span.textContent = text;
      parent.appendChild(span);
      return span;
    }

    function updateSessionCard(record) {
      const session = record.data;
      const card = record.card;
      const statusChip = card.querySelector(".status-chip");
      if (statusChip) {
        statusChip.setAttribute("data-status", session.status || "running");
        statusChip.textContent = statusLabel(session.status);
      }
      const runtime = card.querySelector(".run-title");
      if (runtime) runtime.textContent = session.runtime || "terminal";
      const sessionTitle = card.querySelector(".session-title");
      if (sessionTitle) {
        sessionTitle.textContent = session.title || "Terminal";
        sessionTitle.title = session.title || "Terminal";
      }
      const sessionId = card.querySelector("[data-copy-session]");
      if (sessionId) {
        sessionId.textContent = session.sessionId || "";
        if (session.sessionId) sessionId.setAttribute("data-copy-session", session.sessionId);
      }
      const command = card.querySelector("pre.cmd");
      if (command) command.textContent = session.command || "";
      const meta = card.querySelector(".meta");
      if (meta) {
        meta.textContent = "";
        if (session.pid) appendSpan(meta, `pid ${session.pid}`, "chip");
        if (session.cwd) appendSpan(meta, session.cwd, "chip path", session.cwd);
        const risk = typeof session.risk === "string" ? session.risk : session.risk && session.risk.level;
        if (risk) {
          const tone = risk === "low" ? "chip lime" : risk === "critical" || risk === "high" ? "chip red" : "chip";
          appendSpan(meta, risk + " risk", tone);
        }
      }
      const stop = card.querySelector(".stop-mini");
      const active = ACTIVE_SESSION_STATUSES.includes(session.status);
      if (stop) {
        stop.hidden = !active || !session.sessionId;
        stop.disabled = session.status === "stopping";
        stop.textContent = session.status === "stopping" ? "Stopping…" : "Stop";
        if (session.sessionId) stop.setAttribute("data-stop-session", session.sessionId);
      }
      const skeleton = card.querySelector(".skeleton");
      const hasOutput = Boolean(record.stdout || record.stderr);
      if (skeleton) skeleton.hidden = hasOutput || record.terminal || !active;
      const foot = card.querySelector(".run-foot");
      if (foot) {
        foot.textContent = "";
        if (session.status === "awaiting_approval") appendSpan(foot, "waiting for your approval", "chip");
        if (session.status === "running") appendSpan(foot, "live output", "chip lime");
        if (session.code != null) appendSpan(foot, `exit ${session.code}`, session.code === 0 ? "ok" : "bad");
        if (session.durationMs != null) appendSpan(foot, fmtDuration(session.durationMs));
        if (session.cancelled) appendSpan(foot, "stopped");
        if (session.truncated) appendSpan(foot, "truncated", "", "Output was truncated");
        if (session.error) appendSpan(foot, session.error, "bad", session.error);
      }
    }

    function renderSessionOutput(record) {
      const stdoutEl = record.card.querySelector("pre.stdout");
      const stderrEl = record.card.querySelector("pre.stderr");
      const stdoutLabel = record.card.querySelector('[data-label="stdout"]');
      const stderrLabel = record.card.querySelector('[data-label="stderr"]');
      const skeleton = record.card.querySelector(".skeleton");
      if (stdoutEl) {
        const nearBottom = stdoutEl.scrollHeight - stdoutEl.scrollTop - stdoutEl.clientHeight < 36;
        stdoutEl.textContent = record.stdout;
        stdoutEl.hidden = !record.stdout;
        if (stdoutLabel) stdoutLabel.hidden = !record.stdout;
        if (nearBottom) stdoutEl.scrollTop = stdoutEl.scrollHeight;
      }
      if (stderrEl) {
        stderrEl.textContent = record.stderr;
        stderrEl.hidden = !record.stderr;
        if (stderrLabel) stderrLabel.hidden = !record.stderr;
      }
      if (skeleton) skeleton.hidden = Boolean(record.stdout || record.stderr) || record.terminal;
    }

    function upsertSession(session) {
      if (!session || !session.sessionId) return;
      let record = state.sessions.get(session.sessionId);
      if (!record) {
        record = sessionCard(session);
      } else {
        record.data = { ...record.data, ...session };
        updateSessionCard(record);
      }
      renderSessionOutput(record);
      renderSections();
    }

    function appendSessionOutput(sessionId, stream, data) {
      let record = state.sessions.get(sessionId);
      if (!record) {
        record = sessionCard({ sessionId, title: "Terminal", command: "", runtime: "", status: "running" });
      }
      const key = stream === "stderr" ? "stderr" : "stdout";
      record.pending[key] += typeof data === "string" ? data : "";
      if (!record.scheduled) {
        record.scheduled = true;
        requestAnimationFrame(() => {
          record.scheduled = false;
          record.stdout = (record.stdout + record.pending.stdout).slice(-MAX_SESSION_OUTPUT);
          record.stderr = (record.stderr + record.pending.stderr).slice(-MAX_SESSION_OUTPUT);
          record.pending.stdout = "";
          record.pending.stderr = "";
          renderSessionOutput(record);
        });
      }
    }

    function finishSession(result) {
      if (!result || !result.sessionId) return;
      let record = state.sessions.get(result.sessionId);
      if (!record) {
        record = sessionCard({
          sessionId: result.sessionId,
          title: result.title || "Terminal",
          command: result.command || "",
          runtime: result.runtime || "",
          status: result.status || "exited",
        });
      }
      record.terminal = ["done", "error", "denied", "cancelled"].includes(result.status);
      record.data = { ...record.data, ...result };
      record.stdout += record.pending.stdout;
      record.stderr += record.pending.stderr;
      record.pending.stdout = "";
      record.pending.stderr = "";
      updateSessionCard(record);
      renderSessionOutput(record);
      renderSections();
      pruneSessions();
    }

    function setSessions(list) {
      const incoming = Array.isArray(list) ? list : [];
      for (const session of incoming) {
        if (!session || !session.sessionId) continue;
        const active = ACTIVE_SESSION_STATUSES.includes(session.status);
        const known = state.sessions.has(session.sessionId);
        if (!active && !known) continue;
        upsertSession(session);
      }
      pruneSessions();
      renderSections();
    }

    function pruneSessions() {
      if (state.sessionEls.size <= 8) return;
      const removable = [...state.sessions.values()]
        .filter((record) => record.terminal)
        .sort((a, b) => (a.data.startedAt || 0) - (b.data.startedAt || 0));
      for (const record of removable) {
        if (state.sessionEls.size <= 6) break;
        record.card.remove();
        state.sessions.delete(record.data.sessionId);
        state.sessionEls.delete(record.data.sessionId);
      }
    }

    function renderSections() {
      const approvals = state.approvalEls.size;
      const runs = state.runEls.size;
      const sessions = state.sessionEls.size;
      ui.approvalsSection.hidden = approvals === 0;
      ui.runsSection.hidden = runs === 0;
      ui.sessionsSection.hidden = sessions === 0;
      ui.emptyState.hidden = approvals > 0 || runs > 0 || sessions > 0;
      ui.approvalCount.textContent = approvals ? String(approvals) : "";
      ui.runCount.textContent = runs ? String(runs) : "";
      ui.sessionCount.textContent = sessions ? String(sessions) : "";
      const activeRuns = [...state.runs.values()].filter((r) =>
        ["submitting", "queued", "awaiting_approval", "approved", "running"].includes(r.data.status),
      ).length;
      const activeSessions = [...state.sessions.values()].filter((r) =>
        ACTIVE_SESSION_STATUSES.includes(r.data.status),
      ).length;
      const finishedRuns = [...state.runs.values()].filter((r) => r.terminal).length;
      ui.filterBar.hidden = runs < 3;
      ui.clearFinishedBtn.hidden = finishedRuns === 0;
      if (runs < 3 && (state.filter.text || state.filter.status !== "all")) {
        state.filter = { text: "", status: "all" };
        ui.filterInput.value = "";
        ui.filterBar.querySelectorAll("[data-filter]").forEach((el) => el.setAttribute("aria-pressed", String(el.getAttribute("data-filter") === "all")));
      }
      applyRunFilter();
      ui.pill.setAttribute("data-busy", activeRuns + activeSessions > 0 ? "true" : "false");
      const pending = approvals + activeRuns + activeSessions;
      ui.headerCount.hidden = pending === 0;
      ui.pillCount.hidden = pending === 0;
      ui.headerCount.textContent = String(pending);
      ui.pillCount.textContent = String(pending);
      ui.headerCount.setAttribute("aria-label", pending ? `${pending} pending items` : "No pending items");
      ui.pill.setAttribute("aria-label", pending ? `Open Arbiter panel, ${pending} pending` : "Open Arbiter panel");
      if (approvals !== state.announcedApprovals) {
        state.announcedApprovals = approvals;
        ui.approvalStatus.textContent = approvals
          ? `${approvals} ${approvals === 1 ? "approval" : "approvals"} waiting.`
          : "No approvals waiting.";
      }
      if (ui.emptyState.hidden) return;
      if (state.agentMode) {
        ui.emptyTitle.textContent = "Listening for commands";
        ui.emptyText.innerHTML =
          "When the AI replies with an <code>arbiter</code> block, it appears here for your approval. Nothing runs on its own.";
      } else {
        ui.emptyTitle.textContent = "Agent mode is off";
        ui.emptyText.innerHTML =
          "Turn it on, then ask the AI to run a command. Arbiter only executes fences tagged <code>arbiter</code>.";
      }
    }

    /* ---------------------------------------------------------------- */
    /* Public API                                                       */
    /* ---------------------------------------------------------------- */

    function setStatusText(text, title) {
      if (ui.statusText.textContent !== text) ui.statusText.textContent = text;
      if (ui.statusText.title !== (title || "")) ui.statusText.title = title || "";
    }

    const api = {
      host,

      setConnection(info) {
        const next = info || {};
        state.connection = next.connection || "disconnected";
        state.port = Number(next.port) || state.port;
        state.server = next.server || null;
        state.authError = next.authError || null;
        state.lastError = next.lastError || null;

        let conn = state.connection;
        if (state.authError) conn = "error";
        else if (conn === "connected") conn = "connected";
        else if (conn === "connecting") conn = "connecting";
        else conn = "disconnected";

        ui.statusDot.setAttribute("data-conn", conn);
        ui.pillDot.setAttribute("data-conn", conn);
        if (state.authError) {
          setStatusText("Pairing needed", state.authError.message || "The service rejected this token");
        } else if (conn === "connected") {
          setStatusText(
            "Live · " + state.port,
            state.server
              ? `${state.server.hostname || "local"} · Arbiter ${state.server.version || ""}`.trim()
              : "Connected to the local Arbiter service",
          );
        } else if (conn === "connecting") {
          setStatusText("Connecting…", "Connecting to 127.0.0.1:" + state.port);
        } else {
          setStatusText("Offline", state.lastError || "Local service is not reachable");
        }

        if (state.authError) {
          ui.offlineBanner.hidden = false;
          ui.offlineTitle.textContent = "Pairing rejected";
          ui.offlineText.textContent =
            (state.authError.message || "The token was not accepted.") + " Update the token in Settings.";
          ui.retryBtn.textContent = "Retry";
        } else if (conn === "disconnected") {
          ui.offlineBanner.hidden = false;
          ui.offlineTitle.textContent = "Service offline";
          ui.offlineText.textContent = state.lastError
            ? state.lastError
            : `Nothing is listening on 127.0.0.1:${state.port}. Start Arbiter, then retry.`;
          ui.retryBtn.textContent = "Retry";
        } else {
          ui.offlineBanner.hidden = true;
        }
        renderSections();
      },

      setEmergency(emergency) {
        state.emergency = { engaged: false, ...(emergency || {}) };
        ui.emergencyBanner.hidden = !state.emergency.engaged;
        ui.emergencyReason.textContent = state.emergency.engaged
          ? state.emergency.reason || "All execution is blocked until you reset."
          : "All execution is blocked until you reset.";
        ui.emergencyBtn.textContent = state.emergency.engaged ? "Reset" : "Emergency";
        ui.emergencyBtn.classList.toggle("armed", false);
        state.emergencyArmed = false;
        for (const card of state.approvalEls.values()) {
          for (const button of card.querySelectorAll('[data-act="approve-once"], [data-act="approve-session"]')) {
            button.disabled = state.emergency.engaged || card.classList.contains("approved") || card.classList.contains("denied");
            button.title = state.emergency.engaged ? "Reset the emergency stop first" : "";
          }
        }
      },

      setAgentMode(enabled) {
        state.agentMode = Boolean(enabled);
        ui.agentToggle.checked = state.agentMode;
        ui.agentRow.classList.toggle("on", state.agentMode);
        ui.agentChip.hidden = !state.agentMode;
        ui.agentHint.textContent = state.agentMode
          ? "Commands from this conversation need your approval."
          : "Enable to let the AI request commands.";
        ui.teachRow.hidden = !state.agentMode;
        ui.accessRow.hidden = !state.agentMode;
        ui.pillMode.hidden = !state.agentMode;
        renderSections();
      },

      setAccessMode(mode) {
        const value = ["ask", "read", "full"].includes(mode) ? mode : "ask";
        state.accessMode = value;
        ui.accessRow.dataset.mode = value;
        ui.accessRow.classList.toggle("full", value === "full");
        if (ui.pillMode) {
          ui.pillMode.dataset.mode = value;
          ui.pillMode.textContent = value === "full" ? "FULL" : value === "read" ? "READ" : "ASK";
          ui.pillMode.hidden = !state.agentMode;
        }
        for (const button of ui.accessMode.querySelectorAll("[data-access]")) {
          const active = button.dataset.access === value;
          button.classList.toggle("is-active", active);
          button.setAttribute("aria-checked", active ? "true" : "false");
        }
        ui.accessHint.textContent =
          value === "full"
            ? "Runs commands without a card. Critical commands still stay blocked."
            : value === "read"
              ? "Only commands that cannot change your PC are allowed."
              : "Ask before every command.";
      },

      setTeaching(busy) {
        state.teaching = Boolean(busy);
        ui.teachBtn.disabled = state.teaching;
        ui.teachBtn.textContent = state.teaching ? "Sending…" : "Teach AI to use Arbiter";
      },

      setApprovals,

      upsertApproval,

      resolveApproval(approvalId, decision) {
        const card = state.approvalEls.get(approvalId);
        if (!card) return;
        for (const button of card.querySelectorAll("button")) button.disabled = true;
        card.classList.toggle("approved", decision !== "deny");
        card.classList.toggle("denied", decision === "deny");
        const note = card.querySelector(".decision-note");
        if (note) {
          note.hidden = false;
          note.innerHTML =
            decision === "deny"
              ? '<span>Denied. Nothing was executed.</span>'
              : '<span class="spinner" aria-hidden="true"></span><span>Approved — waiting for the service…</span>';
        }
        setTimeout(() => {
          if (state.approvalEls.get(approvalId) === card) removeApprovalCard(approvalId, 0);
        }, decision === "deny" ? 2200 : 3500);
      },

      setRuns,
      upsertRun,
      appendOutput,
      finishRun,

      setSessions,
      upsertSession,
      appendSessionOutput,
      finishSession,

      toast,

      destroy() {
        if (typeof host.__arbiterDestroy === "function") host.__arbiterDestroy();
        else host.remove();
      },
    };

    return api;
  }

  /* ------------------------------------------------------------------ */
  /* Result card                                                         */
  /* ------------------------------------------------------------------ */

  function createResultCard(result, handlers) {
    const opts = handlers || {};
    const host = document.createElement("div");
    host.setAttribute("data-arbiter-ui", "result");
    host.style.cssText = "display: block; margin: 14px 0;";
    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = RESULT_CSS;
    shadow.appendChild(style);

    const wrap = document.createElement("div");
    wrap.className = "wrap";
    wrap.setAttribute("role", "group");
    wrap.setAttribute("aria-label", "Arbiter command result");
    shadow.appendChild(wrap);

    let current = { ...(result || {}) };
    let sendState = "idle";
    let sendVisible = opts.showSend !== false;

    function render() {
      const tone = resultTone(current);
      const status = current.status || (current.cancelled ? "cancelled" : current.code === 0 ? "done" : "error");
      wrap.setAttribute("data-status", tone);
      const exitChip = status === "denied"
        ? '<span class="chip bad">denied</span>'
        : status === "cancelled"
          ? '<span class="chip warn">cancelled</span>'
          : current.code != null
            ? `<span class="chip ${current.code === 0 ? "ok" : "bad"}">exit ${esc(current.code)}</span>`
            : '<span class="chip warn">no exit</span>';
      const duration = current.durationMs != null ? `<span class="chip">${esc(fmtDuration(current.durationMs))}</span>` : "";
      const runtime = current.runtime ? `<span class="chip">${esc(current.runtime)}</span>` : "";
      const cwd = current.cwd ? `<span class="chip path" title="${esc(current.cwd)}">${esc(current.cwd)}</span>` : "";
      const out = current.stdout || "";
      const err = current.stderr || "";
      const truncated = current.truncated ? '<div class="note">Output was truncated by the service or the extension.</div>' : "";
      const error = current.error && !err ? `<div class="note">${esc(current.error)}</div>` : "";
      const sent = sendState === "sent"
        ? `<span class="sent">${ICONS.check} Sent to chat</span>`
        : "";

      wrap.innerHTML = `
        <div class="hdr">
          <span class="mark" aria-hidden="true">&gt;_</span>
          <span class="title">Arbiter result</span>
          <span class="spacer"></span>
          ${exitChip}
          ${duration}
        </div>
        <div class="body">
          <div class="cmd-row"><pre class="cmd" tabindex="0" aria-label="Command">${esc(current.command || "")}</pre></div>
          <div class="meta">${runtime}${cwd}</div>
          ${out ? `<div class="out-label">stdout</div><pre class="out stdout" tabindex="0" aria-label="Standard output">${esc(out)}</pre>` : ""}
          ${err ? `<div class="out-label">stderr</div><pre class="out stderr" tabindex="0" aria-label="Error output">${esc(err)}</pre>` : ""}
          ${error}
          ${truncated}
        </div>
        <div class="foot">
          <button class="btn" type="button" data-copy>${ICONS.copy} Copy</button>
          <button class="btn primary" type="button" data-send ${!sendVisible || sendState === "sent" ? "hidden" : ""}>Send result to chat</button>
          ${sent}
          <span class="spacer"></span>
          <span>${esc(statusLabel(status))}${current.endedAt ? " · " + esc(fmtAgo(current.endedAt)) : ""}</span>
        </div>
      `;

      const copyButton = wrap.querySelector("[data-copy]");
      copyButton.addEventListener("click", () => {
        void copyText(current.command || "").then((ok) => {
          copyButton.textContent = ok ? "Copied" : "Copy failed";
          setTimeout(() => {
            if (copyButton.isConnected) copyButton.innerHTML = ICONS.copy + " Copy";
          }, 1600);
        });
      });
      const send = wrap.querySelector("[data-send]");
      send.addEventListener("click", () => {
        if (sendState === "sending" || sendState === "sent") return;
        sendState = "sending";
        send.disabled = true;
        send.textContent = "Sending…";
        Promise.resolve(opts.onSend?.())
          .then((ok) => {
            sendState = ok === false ? "idle" : "sent";
            if (sendState === "sent") render();
            else {
              send.disabled = false;
              send.textContent = "Send result to chat";
            }
          })
          .catch(() => {
            sendState = "idle";
            if (send.isConnected) {
              send.disabled = false;
              send.textContent = "Send result to chat";
            }
          });
      });
    }

    render();

    return {
      host,
      update(next) {
        current = { ...current, ...(next || {}) };
        render();
        if (sendState === "sent") {
          const send = wrap.querySelector("[data-send]");
          if (send) send.hidden = true;
        }
      },
      setSendState(next) {
        sendState = next;
        render();
      },
      setSendVisible(visible) {
        sendVisible = Boolean(visible);
        const send = wrap.querySelector("[data-send]");
        if (send && sendState !== "sent") send.hidden = !sendVisible;
      },
      destroy() {
        host.remove();
      },
    };
  }

  globalThis.ArbiterHUD = { createHud, createResultCard, utils: { copyText, fmtDuration, fmtAgo, esc } };
})();
