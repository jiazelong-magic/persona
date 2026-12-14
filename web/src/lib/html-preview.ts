// An HTML file previewed in the file viewer (docs/web/web.md "HTML preview", #1413; iOS / Mac: #1297): the page goes into a
// opaque-origin srcdoc frame with scripts and the network off until the user turns them on for this file.
// Pure; html-preview.test.ts.

import { decodeURIComponentSafe } from "./uri";

export interface PreviewPolicy {
  scripts: boolean;
  network: boolean;
}

/** The frame's sandbox: popups for links always (they open a new tab, outside the sandbox), scripts only when asked. */
export function sandboxFor(p: PreviewPolicy): string {
  const flags = ["allow-popups", "allow-popups-to-escape-sandbox"];
  if (p.scripts) flags.push("allow-scripts", "allow-forms", "allow-modals");
  return flags.join(" ");
}

/** The Content-Security-Policy put in front of the page: without the network only what the file itself holds loads. */
export function cspFor(p: PreviewPolicy): string {
  if (p.network) return "";
  const script = p.scripts ? "'unsafe-inline' 'unsafe-eval'" : "'none'";
  return `default-src 'none'; img-src data: blob:; media-src data: blob:; font-src data:; style-src 'unsafe-inline' data:; script-src ${script}; form-action 'none'`;
}

const XLINK_NS = "http://www.w3.org/1999/xlink";

function isSameDocumentHash(raw: string): boolean {
  const clean = raw.replace(/[\t\n\r]/g, "").trim();
  return clean.startsWith("#") || /^about:srcdoc#/i.test(clean);
}

/** Keeps static same-document `#` links inside the srcdoc frame when `<base target="_blank">` is injected. */
function rewriteStaticHashLinks(html: string): string {
  if (typeof DOMParser === "undefined" || !html.includes("#") || !/href\s*=/i.test(html)) return html;
  const doc = new DOMParser().parseFromString(html, "text/html");
  let changed = false;
  for (const link of doc.querySelectorAll("a, area")) {
    if ((link.getAttribute("target") ?? "").trim()) continue;
    const rawHref =
      link.getAttribute("href") ??
      link.getAttributeNS(XLINK_NS, "href") ??
      link.getAttribute("xlink:href");
    if (!rawHref || !isSameDocumentHash(rawHref)) continue;
    link.setAttribute("target", "_self");
    changed = true;
  }
  if (!changed) return html;
  const doctype = /^\s*(?:<\?xml[^>]*>\s*)?(<!doctype[^>]*>)?/i.exec(html)?.[0] ?? "";
  return doctype + doc.documentElement.outerHTML;
}

/**
 * Capture-phase click shim injected ahead of page `<head>` only when scripts are enabled: keeps dynamically inserted
 * same-document `#` / `about:srcdoc#` links navigating inside the `srcdoc` frame instead of inheriting
 * `<base target="_blank">` and opening a blank `about:srcdoc#...` tab, while leaving external links on `_blank`.
 */
const HASH_LINK_SCRIPT =
  `<script>(function(){` +
  `var s=new WeakSet(),X="${XLINK_NS}";` +
  `function h(a){return(a.getAttribute("href")||a.getAttributeNS(X,"href")||a.getAttribute("xlink:href")||"").replace(/[\\t\\n\\r]/g,"").trim()}` +
  `function isHash(u){return u.charAt(0)==="#"||/^about:srcdoc#/i.test(u)}` +
  `document.addEventListener("click",function(e){` +
  `if(e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;` +
  `var n=(e.composedPath&&e.composedPath()[0])||e.target;` +
  `if(n&&n.nodeType===3)n=n.parentElement;` +
  `var a=n&&n.closest?n.closest("a,area"):null;` +
  `if(!a)return;` +
  `var u=h(a);` +
  `if(isHash(u)){if(!(a.getAttribute("target")||"").trim()){s.add(a);a.setAttribute("target","_self")}}` +
  `else if(s.has(a)){s.delete(a);if(a.getAttribute("target")==="_self")a.removeAttribute("target")}` +
  `},true);` +
  `if(document.currentScript)document.currentScript.remove();` +
  `})()</script>`;

/**
 * The page with the policy and `<base target="_blank">` put first, after the doctype (before it would put the page in
 * quirks mode; the parser moves a leading <meta> into <head> anyway, ahead of anything the page loads).
 */
export function previewDocument(html: string, p: PreviewPolicy): string {
  const prepared = rewriteStaticHashLinks(html);
  const csp = cspFor(p);
  const inject = `${csp ? `<meta http-equiv="Content-Security-Policy" content="${csp}">` : ""}<base target="_blank">${p.scripts ? HASH_LINK_SCRIPT : ""}`;
  const m = /^\s*(?:<\?xml[^>]*>\s*)?(<!doctype[^>]*>)?/i.exec(prepared)!;
  return prepared.slice(0, m[0].length) + inject + prepared.slice(m[0].length);
}

const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^'")\s]+))\s*\)/gi;

function relativeCssUrls(css: string): number {
  let n = 0;
  for (const m of css.matchAll(CSS_URL)) {
    if (isRelativeRef(m[1] ?? m[2] ?? m[3] ?? "")) n++;
  }
  return n;
}

/** How many references the page makes to files beside it (they cannot load in the frame, which has no address). */
export function relativeRefs(html: string): number {
  let n = 0;
  for (const m of html.matchAll(/\s(?:src|href|poster)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^"'\s>]+))/gi)) {
    if (isRelativeRef(m[1] ?? m[2] ?? m[3] ?? "")) n++;
  }
  for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    const css = m[1];
    n += cssImports(css).filter(isRelativeRef).length;
    n += relativeCssUrls(css.replace(/@import\b[^;]*;?/gi, ""));
  }
  for (const m of html.matchAll(/\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    n += relativeCssUrls(m[1] ?? m[2] ?? "");
  }
  return n;
}

/** A reference to a file beside the page (not a URL, an anchor or a protocol-relative address). */
export function isRelativeRef(url: string): boolean {
  const u = url.trim();
  return u !== "" && !/^(?:[a-z][a-z0-9+.-]*:|#|\/)/i.test(u);
}

/** Where a relative reference points, from the folder of the file that makes it ("a/b/../c.png?v=1" → "dir/a/c.png"). */
export function resolveRelative(dir: string, ref: string): string {
  const clean = decodeURIComponentSafe(ref.trim().replace(/[?#].*$/, ""));
  const parts = dir.replace(/\/+$/, "").split("/");
  for (const seg of clean.split("/")) {
    if (seg === "..") {
      if (parts.length > 1) parts.pop();
    } else if (seg !== "." && seg !== "") parts.push(seg);
  }
  return parts.join("/") || "/";
}

/** Every url(...) in a style sheet, rewritten by `to` (which returns the replacement, or null to leave it). */
export async function rewriteCssUrls(css: string, to: (url: string) => Promise<string | null> | string | null): Promise<string> {
  let result = "";
  let cursor = 0;
  for (const match of css.matchAll(CSS_URL)) {
    const url = await to(match[1] ?? match[2] ?? match[3]);
    result += css.slice(cursor, match.index) + (url === null ? match[0] : `url("${url}")`);
    cursor = match.index + match[0].length;
  }
  return result + css.slice(cursor);
}

/** `@import "x.css"` / `@import url(x.css)` targets in a style sheet. */
export function cssImports(css: string): string[] {
  return [...css.matchAll(/@import\s+(?:url\(\s*)?['"]?([^'")\s;]+)/gi)].map((m) => m[1]);
}

const SCRIPT_TAG_RE = /<script\b/i;
const DATA_ONLY_SCRIPT_TYPES = new Set(["application/json", "application/ld+json", "importmap"]);

/** Reports whether the HTML document contains executable script tags (ignoring JSON/importmap data blocks). */
export function hasScripts(html: string): boolean {
  if (!SCRIPT_TAG_RE.test(html)) return false;
  if (typeof DOMParser === "undefined") return true;
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const script of doc.querySelectorAll("script")) {
    const type = script.getAttribute("type")?.trim().toLowerCase() ?? "";
    if (type && DATA_ONLY_SCRIPT_TYPES.has(type)) continue;
    return true;
  }
  return false;
}
