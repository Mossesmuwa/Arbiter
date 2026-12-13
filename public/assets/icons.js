/* Inline SVG icon set (no external assets). All icons are stroke-based. */

const NS = "http://www.w3.org/2000/svg";

const ICONS = {
  overview: [
    ["rect", { x: 3, y: 3, width: 7, height: 7, rx: 1.5 }],
    ["rect", { x: 14, y: 3, width: 7, height: 7, rx: 1.5 }],
    ["rect", { x: 3, y: 14, width: 7, height: 7, rx: 1.5 }],
    ["rect", { x: 14, y: 14, width: 7, height: 7, rx: 1.5 }],
  ],
  shield: [
    ["path", { d: "M12 3 20 7v5c0 5-3.4 8.2-8 9-4.6-.8-8-4-8-9V7l8-4Z" }],
    ["path", { d: "m9 12 2 2 4-4" }],
  ],
  terminal: [
    ["rect", { x: 3, y: 4, width: 18, height: 16, rx: 2 }],
    ["path", { d: "m7 9 3 3-3 3" }],
    ["path", { d: "M13 15h4" }],
  ],
  folder: [
    ["path", { d: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" }],
  ],
  folderOpen: [
    ["path", { d: "M3 8V7a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v1" }],
    ["path", { d: "M3.6 20h14.8a2 2 0 0 0 1.9-1.4l1.6-5.2a1 1 0 0 0-1-1.4H6.2a2 2 0 0 0-1.9 1.4l-1.6 5.2a1 1 0 0 0 1 1.4Z" }],
  ],
  history: [
    ["path", { d: "M3.5 12a8.5 8.5 0 1 0 2.5-6" }],
    ["path", { d: "M3 4v5h5" }],
    ["path", { d: "M12 7v5l3 2" }],
  ],
  settings: [
    ["path", { d: "M4 7h10" }],
    ["path", { d: "M18 7h2" }],
    ["path", { d: "M4 17h4" }],
    ["path", { d: "M12 17h8" }],
    ["circle", { cx: 16, cy: 7, r: 2 }],
    ["circle", { cx: 10, cy: 17, r: 2 }],
  ],
  stop: [
    ["path", { d: "M8 3h8l5 5v8l-5 5H8l-5-5V8l5-5Z" }],
    ["rect", { x: 9, y: 9, width: 6, height: 6, rx: 1, fill: "currentColor", stroke: "none" }],
  ],
  reset: [
    ["path", { d: "M3 4v5h5" }],
    ["path", { d: "M3.5 13a8.5 8.5 0 1 0 2-8.5" }],
  ],
  copy: [
    ["rect", { x: 8, y: 8, width: 12, height: 12, rx: 2 }],
    ["path", { d: "M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" }],
  ],
  check: [["path", { d: "m5 12 4 4L19 6" }]],
  checkCircle: [
    ["circle", { cx: 12, cy: 12, r: 9 }],
    ["path", { d: "m8 12 2.5 2.5L16 9" }],
  ],
  x: [["path", { d: "M6 6l12 12M18 6 6 18" }]],
  plus: [["path", { d: "M12 5v14M5 12h14" }]],
  minus: [["path", { d: "M5 12h14" }]],
  search: [
    ["circle", { cx: 11, cy: 11, r: 7 }],
    ["path", { d: "m20 20-4-4" }],
  ],
  refresh: [
    ["path", { d: "M20 7v5h-5" }],
    ["path", { d: "M20.5 11a8.5 8.5 0 1 0-2 8.5" }],
  ],
  chevronRight: [["path", { d: "m9 5 7 7-7 7" }]],
  chevronLeft: [["path", { d: "m15 5-7 7 7 7" }]],
  chevronDown: [["path", { d: "m5 9 7 7 7-7" }]],
  external: [
    ["path", { d: "M14 4h6v6" }],
    ["path", { d: "m20 4-9 9" }],
    ["path", { d: "M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5" }],
  ],
  play: [["path", { d: "m8 5 11 7-11 7V5Z" }]],
  trash: [
    ["path", { d: "M4 7h16" }],
    ["path", { d: "M9 7V4h6v3" }],
    ["path", { d: "M6 7l1 13h10l1-13" }],
    ["path", { d: "M10 11v5M14 11v5" }],
  ],
  eye: [
    ["path", { d: "M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z" }],
    ["circle", { cx: 12, cy: 12, r: 2.5 }],
  ],
  download: [
    ["path", { d: "M12 4v11" }],
    ["path", { d: "m7 10 5 5 5-5" }],
    ["path", { d: "M4 20h16" }],
  ],
  warning: [
    ["path", { d: "M12 3 2.5 20h19L12 3Z" }],
    ["path", { d: "M12 9v5" }],
    ["path", { d: "M12 17.5h.01" }],
  ],
  alert: [
    ["circle", { cx: 12, cy: 12, r: 9 }],
    ["path", { d: "M12 7.5v5" }],
    ["path", { d: "M12 16.5h.01" }],
  ],
  clock: [
    ["circle", { cx: 12, cy: 12, r: 9 }],
    ["path", { d: "M12 7v5l3 2" }],
  ],
  link: [
    ["path", { d: "M10 13a5 5 0 0 0 7.5.5l2-2a5 5 0 0 0-7-7l-1.2 1.2" }],
    ["path", { d: "M14 11a5 5 0 0 0-7.5-.5l-2 2a5 5 0 0 0 7 7l1.2-1.2" }],
  ],
  bell: [
    ["path", { d: "M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" }],
    ["path", { d: "M10 21h4" }],
  ],
  power: [
    ["path", { d: "M12 3v9" }],
    ["path", { d: "M6.5 6.5a8 8 0 1 0 11 0" }],
  ],
  lock: [
    ["rect", { x: 5, y: 10, width: 14, height: 10, rx: 2 }],
    ["path", { d: "M8 10V7a4 4 0 0 1 8 0v3" }],
  ],
  keyboard: [
    ["rect", { x: 2.5, y: 6, width: 19, height: 12, rx: 2 }],
    ["path", { d: "M6 10h.01M9.5 10h.01M13 10h.01M16.5 10h.01M8 14h8" }],
  ],
  filter: [["path", { d: "M3 5h18l-7 8v6l-4 2v-8L3 5Z" }]],
  activity: [["path", { d: "M2 12h4l2.5-7 4 14 2.5-7H22" }]],
  server: [
    ["rect", { x: 3, y: 4, width: 18, height: 6, rx: 1.5 }],
    ["rect", { x: 3, y: 14, width: 18, height: 6, rx: 1.5 }],
    ["path", { d: "M7 7h.01M7 17h.01" }],
  ],
  hardDrive: [
    ["path", { d: "M4 6h16v12H4z" }],
    ["path", { d: "M4 13h16" }],
    ["path", { d: "M8 16h.01M12 16h.01" }],
  ],
  info: [
    ["circle", { cx: 12, cy: 12, r: 9 }],
    ["path", { d: "M12 11v5" }],
    ["path", { d: "M12 8h.01" }],
  ],
  file: [
    ["path", { d: "M6 3h8l4 4v14H6V3Z" }],
    ["path", { d: "M14 3v5h4" }],
  ],
  fileText: [
    ["path", { d: "M6 3h8l4 4v14H6V3Z" }],
    ["path", { d: "M14 3v5h4" }],
    ["path", { d: "M9 12h6M9 16h6" }],
  ],
  arrowRight: [["path", { d: "M4 12h16M14 6l6 6-6 6" }]],
  arrowUpRight: [
    ["path", { d: "M7 17 17 7" }],
    ["path", { d: "M8 7h9v9" }],
  ],
  zap: [["path", { d: "M13 2 4 14h6l-1 8 9-12h-6l1-8Z" }]],
  wifi: [
    ["path", { d: "M2.5 8.5a15 15 0 0 1 19 0" }],
    ["path", { d: "M5.5 12a10.5 10.5 0 0 1 13 0" }],
    ["path", { d: "M8.5 15.5a6 6 0 0 1 7 0" }],
    ["path", { d: "M12 19h.01" }],
  ],
  wifiOff: [
    ["path", { d: "M2 2l20 20" }],
    ["path", { d: "M8.5 15.5a6 6 0 0 1 7 0" }],
    ["path", { d: "M5.5 12a10.5 10.5 0 0 1 3.5-1.5" }],
    ["path", { d: "M2.5 8.5A15 15 0 0 1 8 5.8" }],
    ["path", { d: "M12 19h.01" }],
  ],
  spark: [
    ["path", { d: "M12 3v5M12 16v5M3 12h5M16 12h5" }],
    ["path", { d: "m6.3 6.3 3 3M14.7 14.7l3 3M17.7 6.3l-3 3M9.3 14.7l-3 3" }],
  ],
  list: [
    ["path", { d: "M8 6h13M8 12h13M8 18h13" }],
    ["path", { d: "M3 6h.01M3 12h.01M3 18h.01" }],
  ],
  send: [
    ["path", { d: "m22 2-7 20-4-9-9-4 20-7Z" }],
    ["path", { d: "M22 2 11 13" }],
  ],
};

export function icon(name, { size = 18, className = "", strokeWidth = 1.8 } = {}) {
  const defs = ICONS[name] || ICONS.info;
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", String(strokeWidth));
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  if (className) svg.setAttribute("class", className);

  for (const [tag, attrs] of defs) {
    const node = document.createElementNS(NS, tag);
    for (const [key, value] of Object.entries(attrs)) {
      node.setAttribute(key, String(value));
    }
    svg.appendChild(node);
  }
  return svg;
}

export { ICONS };
