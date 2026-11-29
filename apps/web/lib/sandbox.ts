/**
 * Host bridge (`runAnimation(svg, code)`) for the sandboxed F13 animation iframe (`/sandbox.html`).
 *
 * Security model (`docs/architecture.md` §5, `docs/flags.md` §3):
 * - Code is screened client-side for forbidden APIs, concatenated property strings, protocol-relative
 *   URIs, & endless loops before any message is sent.
 * - Mounts `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" src="/sandbox.html">` without
 *   `allow-same-origin` (enforced by HTTP `Content-Security-Policy: sandbox allow-scripts; frame-ancestors 'self'`
 *   as well), giving the iframe an opaque `"null"` origin.
 * - Transfers a dedicated `MessageChannel` port on the initial `"run"` handshake so all subsequent
 *   commands (`play`, `pause`, `seek`, `stop`) and replies flow over an unspoofable point-to-point port
 *   instead of wildcard `postMessage` broadcasts.
 * - Destroys and detaches the iframe immediately on any second `load` event (blocking navigation escapes).
 */

import { parse as acornParse } from "acorn";
import type { AnimPart, ViewBox } from "./types";

const MAX_CODE_CHARS = 12_000;
const DEFAULT_VERIFY_MS = 300;
const DEFAULT_TIMEOUT_MS = 8_000;

const SAFE_INTRINSICS = new Set([
  "Object",
  "Array",
  "Number",
  "String",
  "Boolean",
  "Symbol",
  "BigInt",
  "Math",
  "Date",
  "JSON",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "ArrayBuffer",
  "DataView",
  "Int8Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float32Array",
  "Float64Array",
  "Error",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
  "NaN",
  "Infinity",
  "undefined",
  "isFinite",
  "isNaN",
  "parseFloat",
  "parseInt",
  "decodeURI",
  "decodeURIComponent",
  "encodeURI",
  "encodeURIComponent",
]);

/**
 * Baseline WebIDL `Window` / runtime globals merged when `screenAnimationCode` is called in SSR/Node
 * before a browser `window` exists; in the browser, `getComputedWindowProperties()` walks `window`
 * and its full prototype chain (`Window`, `WindowProperties`, `EventTarget`) live on every call.
 */
const BASELINE_WINDOW_AND_RUNTIME_PROPS = [
  "window", "self", "globalThis", "document", "parent", "top", "frames", "opener",
  "location", "navigation", "navigate", "navigator", "history", "origin", "name", "length", "status",
  "event", "open", "close", "stop", "print", "alert", "confirm", "prompt", "focus", "blur",
  "scroll", "scrollTo", "scrollBy", "scrollX", "scrollY", "screen", "screenX", "screenY", "screenLeft", "screenTop",
  "innerWidth", "innerHeight", "outerWidth", "outerHeight", "pageXOffset", "pageYOffset", "devicePixelRatio",
  "frameElement", "external", "clientInformation", "visualViewport", "customElements", "trustedTypes", "scheduler",
  "Image", "Audio", "Option", "getSelection", "getComputedStyle", "matchMedia", "DOMParser", "XMLSerializer",
  "Element", "HTMLElement", "SVGElement", "SVGGraphicsElement", "Node", "NodeList", "NodeFilter", "Document", "Window",
  "Event", "CustomEvent", "MessageEvent", "ErrorEvent", "EventTarget", "AbortController", "AbortSignal",
  "MutationObserver", "ResizeObserver", "IntersectionObserver", "PerformanceObserver",
  "Blob", "File", "FileReader", "URL", "URLSearchParams", "FormData", "Headers", "Request", "Response",
  "fetch", "XMLHttpRequest", "WebSocket", "EventSource", "sendBeacon", "RTCPeerConnection", "WebTransport",
  "Worker", "SharedWorker", "ServiceWorker", "BroadcastChannel", "MessageChannel", "MessagePort", "importScripts",
  "localStorage", "sessionStorage", "indexedDB", "caches", "cookieStore", "Storage",
  "postMessage", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate",
  "requestAnimationFrame", "cancelAnimationFrame", "requestIdleCallback", "cancelIdleCallback",
  "queueMicrotask", "structuredClone", "reportError", "createImageBitmap", "atob", "btoa", "escape", "unescape",
  "addEventListener", "removeEventListener", "dispatchEvent", "crypto", "Crypto", "SubtleCrypto", "performance", "console", "CSS", "Intl",
  "eval", "Function", "AsyncFunction", "GeneratorFunction", "EvalError", "RegExp", "Proxy", "Reflect", "WebAssembly",
  "import", "export", "require", "process", "Deno", "Bun", "this", "arguments", "__h", "__wdTakeRun",
];

const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const URI_SCHEME_RE = /^(https?:|wss?:|\/\/|javascript:|vbscript:|data:|blob:|file:|about:)/;

const FORBIDDEN_MEMBER_SET = new Set([
  "ownerDocument",
  "defaultView",
  "location",
  "navigation",
  "navigate",
  "document",
  "window",
  "globalThis",
  "self",
  "parent",
  "top",
  "frames",
  "opener",
  "frameElement",
  "contentWindow",
  "parentNode",
  "parentElement",
  "createElement",
  "createElementNS",
  "innerHTML",
  "outerHTML",
  "insertAdjacentHTML",
  "srcdoc",
  "__proto__",
  "constructor",
  "prototype",
  "getPrototypeOf",
  "setPrototypeOf",
  "defineProperty",
  "defineProperties",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
  "cookie",
  "cookieStore",
  "localStorage",
  "sessionStorage",
  "indexedDB",
  "caches",
  "postMessage",
  "addEventListener",
  "removeEventListener",
  "dispatchEvent",
]);

function getComputedWindowProperties(): Set<string> {
  const props = new Set<string>(BASELINE_WINDOW_AND_RUNTIME_PROPS);
  const roots: object[] = [];
  if (typeof window !== "undefined" && window !== null) {
    roots.push(window as unknown as object);
  }
  if (typeof globalThis !== "undefined" && globalThis !== null) {
    const gt = globalThis as unknown as object;
    if (!roots.includes(gt)) roots.push(gt);
  }
  for (const root of roots) {
    let cur: object | null = root;
    while (cur && cur !== Object.prototype && Object.getPrototypeOf(cur) !== null) {
      for (const key of Object.getOwnPropertyNames(cur)) {
        if (
          IDENT_RE.test(key) &&
          !SAFE_INTRINSICS.has(key) &&
          key !== "svg" &&
          key !== "parts" &&
          key !== "api"
        ) {
          props.add(key);
        }
      }
      cur = Object.getPrototypeOf(cur);
    }
  }
  return props;
}

const JOINED_FORBIDDEN_SUBSTRINGS = [
  "ownerdocument",
  "defaultview",
  "createelement",
  "insertadjacenthtml",
  "innerhtml",
  "outerhtml",
  "localstorage",
  "sessionstorage",
  "indexeddb",
  "cookiestore",
  "xmlhttprequest",
  "websocket",
  "eventsource",
  "sendbeacon",
  "broadcastchannel",
  "sharedworker",
  "serviceworker",
  "importscripts",
  "queuemicrotask",
  "settimeout",
  "setinterval",
  "setimmediate",
  "postmessage",
  "contentwindow",
  "frameelement",
  "parentelement",
  "parentnode",
  "__proto__",
  "constructor",
  "getprototypeof",
  "setprototypeof",
  "defineproperty",
  "javascript:",
  "vbscript:",
  "data:text/",
];

const FORBIDDEN_STRING_VALUES = new Set([
  "fetch",
  "xmlhttprequest",
  "websocket",
  "eventsource",
  "sendbeacon",
  "worker",
  "sharedworker",
  "serviceworker",
  "importscripts",
  "require",
  "process",
  "eval",
  "function",
  "settimeout",
  "setinterval",
  "setimmediate",
  "queuemicrotask",
  "document",
  "window",
  "globalthis",
  "parent",
  "opener",
  "location",
  "navigation",
  "navigate",
  "navigator",
  "history",
  "origin",
  "event",
  "frameelement",
  "localstorage",
  "sessionstorage",
  "indexeddb",
  "caches",
  "cookie",
  "cookiestore",
  "postmessage",
  "innerhtml",
  "outerhtml",
  "insertadjacenthtml",
  "createelement",
  "createelementns",
  "ownerdocument",
  "defaultview",
  "parentnode",
  "parentelement",
  "contentwindow",
  "srcdoc",
  "__proto__",
  "constructor",
  "prototype",
  "getprototypeof",
  "setprototypeof",
  "defineproperty",
]);

export type SandboxState =
  | "loading"
  | "playing"
  | "paused"
  | "stopped"
  | "error"
  | "destroyed";

export class SandboxAnimationError extends Error {
  readonly code: "unsafe_code" | "invalid_svg" | "runtime_error" | "timeout";

  constructor(
    code: "unsafe_code" | "invalid_svg" | "runtime_error" | "timeout",
    message: string
  ) {
    super(message);
    this.name = "SandboxAnimationError";
    this.code = code;
  }
}

export interface SandboxRunOptions {
  /** Optional host container where the sandboxed `<iframe>` is mounted. */
  container?: HTMLElement | null;
  /** Same-origin URL of the sandbox runtime page (defaults to `"/sandbox.html"`). */
  sandboxUrl?: string;
  /** Start playing immediately after frame 0 renders (default `true`). */
  autoplay?: boolean;
  /** Initial playhead time in seconds (default `0`). */
  initialTime?: number;
  /** Milliseconds of clean playback before `verified` resolves (default `300`). */
  verifyMs?: number;
  /** Timeout in milliseconds waiting for sandbox load/verification (default `8000`). */
  timeoutMs?: number;
  /** Optional CSS `aspect-ratio` applied to the iframe (e.g. `"1000 / 680"`). */
  aspectRatio?: string;
  /** Optional CSS class name for the iframe element. */
  className?: string;
  /** Callback invoked if screening, navigation guard, or runtime execution fails. */
  onError?: (error: SandboxAnimationError) => void;
  /** Callback invoked when playback state or seek time updates. */
  onStateChange?: (state: SandboxState, timeSeconds: number) => void;
}

export interface AnimationController {
  /** Underlying `<iframe sandbox="allow-scripts">` element. */
  readonly iframe: HTMLIFrameElement;
  /** Resolves when SVG + animation code load and render frame 0 cleanly. */
  readonly ready: Promise<void>;
  /** Resolves when the animation runs cleanly through `verifyMs` without error. */
  readonly verified: Promise<void>;
  /** Resume animation playback from the current playhead. */
  play(): void;
  /** Pause animation playback at the current playhead. */
  pause(): void;
  /** Seek deterministically to `timeSeconds` (`>= 0`) and re-render immediately. */
  seek(timeSeconds: number): void;
  /** Stop playback and reset part transforms to resting positions. */
  stop(): void;
  /** Remove message listeners and detach the sandbox iframe from the DOM. */
  destroy(): void;
  /** Current lifecycle state of the sandboxed animation. */
  getState(): SandboxState;
  /** Latest reported playhead position in seconds. */
  getCurrentTime(): number;
  /** Error message if `getState() === "error"`, otherwise `null`. */
  getError(): string | null;
}

interface SandboxInboundMessage {
  src?: unknown;
  channelId?: unknown;
  type?: unknown;
  state?: unknown;
  time?: unknown;
  message?: unknown;
}

interface EstreeNode {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

function isAlwaysTruthyNode(testNode: EstreeNode | null | undefined): boolean {
  if (!testNode || typeof testNode !== "object") return false;
  if (testNode.type === "Literal") {
    return Boolean(testNode.value);
  }
  const arg = testNode.argument as EstreeNode | undefined;
  if (
    testNode.type === "UnaryExpression" &&
    testNode.operator === "!" &&
    arg &&
    arg.type === "Literal"
  ) {
    return !arg.value;
  }
  return false;
}

function walkEstree(
  node: EstreeNode | null | undefined,
  parent: EstreeNode | null,
  visit: (n: EstreeNode, p: EstreeNode | null) => string | null
): string | null {
  if (!node || typeof node !== "object") return null;
  if (typeof node.type === "string") {
    const err = visit(node, parent);
    if (err) return err;
  }
  for (const key of Object.keys(node)) {
    if (
      key === "type" ||
      key === "start" ||
      key === "end" ||
      key === "loc" ||
      key === "range"
    ) {
      continue;
    }
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (item && typeof item === "object") {
          const err = walkEstree(item as EstreeNode, node, visit);
          if (err) return err;
        }
      }
    } else if (
      child &&
      typeof child === "object" &&
      typeof (child as EstreeNode).type === "string"
    ) {
      const err = walkEstree(child as EstreeNode, node, visit);
      if (err) return err;
    }
  }
  return null;
}

/**
 * Screen untrusted animation JS code with Acorn AST validation before sending it to the sandboxed iframe.
 * Returns a human-readable violation string if blocked, or `null` if safe.
 */
export function screenAnimationCode(code: string): string | null {
  if (typeof code !== "string" || !code.trim()) {
    return "is empty";
  }
  if (code.length > MAX_CODE_CHARS) {
    return "is too long";
  }
  if (code.includes("\u2028") || code.includes("\u2029")) {
    return "contains line or paragraph separator characters, which are not allowed in the sandbox";
  }
  if (/<\s*\/\s*script/i.test(code)) {
    return "contains a closing script tag sequence, which is not allowed in the sandbox";
  }

  const prefix = "(function(){\n";
  const suffix = "\n})";
  const wrapped = prefix + code + suffix;
  let hasHtmlComment = false;

  let program: EstreeNode;
  try {
    program = acornParse(wrapped, {
      ecmaVersion: "latest",
      sourceType: "script",
      allowReturnOutsideFunction: false,
      onComment(_isBlock: boolean, _text: string, start: number, end: number) {
        const raw = wrapped.slice(start, end);
        if (!raw.startsWith("//") && !raw.startsWith("/*")) {
          hasHtmlComment = true;
        }
      },
    }) as unknown as EstreeNode;
  } catch (err) {
    const msg = err instanceof Error ? err.message : "parse error";
    return `has invalid JavaScript syntax (${msg})`;
  }

  if (hasHtmlComment) {
    return "contains HTML comment tokens, which are not allowed in the sandbox";
  }

  const bodyStmts = program.body as EstreeNode[] | undefined;
  if (
    program.type !== "Program" ||
    !Array.isArray(bodyStmts) ||
    bodyStmts.length !== 1 ||
    bodyStmts[0].type !== "ExpressionStatement"
  ) {
    return "escapes the single-function animation wrapper, which is not allowed in the sandbox";
  }

  const fnExpr = bodyStmts[0].expression as EstreeNode | undefined;
  const fnBody = fnExpr?.body as EstreeNode | undefined;
  const fnParams = fnExpr?.params as EstreeNode[] | undefined;
  if (
    !fnExpr ||
    fnExpr.type !== "FunctionExpression" ||
    fnExpr.id !== null ||
    !Array.isArray(fnParams) ||
    fnParams.length !== 0 ||
    fnExpr.async !== false ||
    fnExpr.generator !== false ||
    fnExpr.start !== 1 ||
    fnExpr.end !== wrapped.length - 1 ||
    !fnBody ||
    fnBody.type !== "BlockStatement" ||
    fnBody.start !== prefix.length - 2 ||
    fnBody.end !== wrapped.length - 1
  ) {
    return "escapes the single-function animation wrapper, which is not allowed in the sandbox";
  }

  const forbiddenWindowProps = getComputedWindowProperties();
  const literalChunks: string[] = [];

  function checkStringValue(strVal: string): string | null {
    literalChunks.push(strVal.toLowerCase());
    const dec = strVal.trim().toLowerCase();
    if (!dec) return null;
    if (FORBIDDEN_STRING_VALUES.has(dec)) {
      return `references "${dec}", which is not allowed in the sandbox`;
    }
    if (URI_SCHEME_RE.test(dec)) {
      return "contains a network or script URI, which is not allowed in the sandbox";
    }
    return null;
  }

  const astViolation = walkEstree(fnBody, fnExpr, (node, parent) => {
    const t = node.type;

    if (t === "WithStatement") {
      return 'uses "with", which is not allowed in the sandbox';
    }
    if (
      t === "ImportExpression" ||
      t === "ImportDeclaration" ||
      t === "ExportNamedDeclaration" ||
      t === "ExportDefaultDeclaration" ||
      t === "ExportAllDeclaration"
    ) {
      return 'uses "import" or "export", which is not allowed in the sandbox';
    }
    if (t === "MetaProperty") {
      return "uses meta-properties, which are not allowed in the sandbox";
    }
    if (t === "ThisExpression" || t === "Super" || t === "DebuggerStatement") {
      const label =
        t === "ThisExpression" ? "this" : t === "Super" ? "super" : "debugger";
      return `uses "${label}", which is not allowed in the sandbox`;
    }
    if (t === "TaggedTemplateExpression") {
      return "uses tagged template literals, which are not allowed in the sandbox";
    }
    if (t === "RegExpLiteral" || (t === "Literal" && node.regex)) {
      return "uses regular expression literals, which are not allowed in the sandbox";
    }
    if (
      (t === "FunctionDeclaration" ||
        t === "FunctionExpression" ||
        t === "ArrowFunctionExpression") &&
      (node.async || node.generator)
    ) {
      return "uses async or generator functions, which are not allowed in the sandbox";
    }

    if (t === "MemberExpression") {
      const prop = node.property as EstreeNode | undefined;
      if (node.computed) {
        if (!prop || prop.type !== "Literal") {
          return "uses computed member access with a non-literal key, which is not allowed in the sandbox";
        }
        const val = prop.value;
        if (typeof val === "string") {
          if (FORBIDDEN_MEMBER_SET.has(val) || forbiddenWindowProps.has(val)) {
            return `uses "${val}", which is not allowed in the sandbox`;
          }
          const sErr = checkStringValue(val);
          if (sErr) return sErr;
        } else if (typeof val !== "number") {
          return "uses computed member access with a non-numeric literal key, which is not allowed in the sandbox";
        }
      } else if (prop) {
        if (prop.type === "PrivateIdentifier") {
          return "uses private class fields, which are not allowed in the sandbox";
        }
        const propName = String(prop.name ?? "");
        if (prop.type === "Identifier" && FORBIDDEN_MEMBER_SET.has(propName)) {
          return `uses "${propName}", which is not allowed in the sandbox`;
        }
      }
      return null;
    }

    if (t === "Property" || t === "PropertyDefinition" || t === "MethodDefinition") {
      const keyNode = node.key as EstreeNode | undefined;
      if (node.computed && (!keyNode || keyNode.type !== "Literal")) {
        return "uses a computed property with a non-literal key, which is not allowed in the sandbox";
      }
      const keyName =
        keyNode?.type === "Identifier"
          ? String(keyNode.name ?? "")
          : keyNode?.type === "Literal"
            ? String(keyNode.value ?? "")
            : "";
      if (keyName && FORBIDDEN_MEMBER_SET.has(keyName)) {
        return `uses "${keyName}", which is not allowed in the sandbox`;
      }
      if (
        parent?.type === "ObjectPattern" &&
        keyName &&
        forbiddenWindowProps.has(keyName)
      ) {
        return `uses "${keyName}", which is not allowed in the sandbox`;
      }
      return null;
    }

    if (t === "Identifier") {
      const identName = String(node.name ?? "");
      const rawIdent = wrapped.slice(node.start, node.end);
      if (rawIdent !== identName) {
        return "contains escaped identifier sequences, which are not allowed in the sandbox";
      }
      const isDotMemberProp =
        parent !== null &&
        parent.type === "MemberExpression" &&
        parent.property === node &&
        parent.computed === false;
      if (!isDotMemberProp) {
        if (
          FORBIDDEN_MEMBER_SET.has(identName) ||
          forbiddenWindowProps.has(identName)
        ) {
          return `uses "${identName}", which is not allowed in the sandbox`;
        }
      }
      return null;
    }

    if (t === "Literal" && typeof node.value === "string") {
      return checkStringValue(node.value);
    }
    if (t === "TemplateElement") {
      const valObj = node.value as { cooked?: string | null; raw?: string } | undefined;
      const chunk = valObj?.cooked ?? valObj?.raw ?? "";
      return checkStringValue(String(chunk));
    }

    if (t === "DoWhileStatement") {
      return "contains an endless loop";
    }
    if (t === "ForStatement" && !node.test) {
      return "contains an endless loop";
    }
    if (t === "WhileStatement" && isAlwaysTruthyNode(node.test as EstreeNode | undefined)) {
      return "contains an endless loop";
    }

    return null;
  });

  if (astViolation !== null) {
    return astViolation;
  }

  const joined = literalChunks.join("");
  for (const sub of JOINED_FORBIDDEN_SUBSTRINGS) {
    if (joined.includes(sub)) {
      return `references "${sub}", which is not allowed in the sandbox`;
    }
  }

  try {
    acornParse('(function(){"use strict";\n' + code + "\n})", {
      ecmaVersion: "latest",
      sourceType: "script",
      allowReturnOutsideFunction: false,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "strict mode error";
    return `has invalid strict-mode JavaScript syntax (${msg})`;
  }

  return null;
}

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

function readComponentName(group: Element): string {
  const dataName = group.getAttribute("data-part") || group.getAttribute("data-label");
  if (dataName && dataName.trim()) return dataName.trim().slice(0, 60);
  if (typeof document !== "undefined") {
    const walker = document.createTreeWalker(group, NodeFilter.SHOW_COMMENT);
    const comment = walker.nextNode();
    if (comment?.nodeValue?.trim()) {
      return comment.nodeValue.trim().slice(0, 60);
    }
  }
  return "";
}

/**
 * Measure named `<g id="component-N">` parts and `viewBox` from a mounted F13 SVG element
 * for `POST /v1/animate` (`labs/f13-playground/index.html:setupAnimate`).
 */
export function extractSvgParts(svg: SVGSVGElement): {
  viewBox: ViewBox;
  parts: AnimPart[];
} {
  const rawVb = svg.viewBox?.baseVal;
  const viewBox: ViewBox = {
    x: roundTenth(rawVb?.x ?? 0),
    y: roundTenth(rawVb?.y ?? 0),
    width: roundTenth(rawVb && rawVb.width > 0 ? rawVb.width : 1024),
    height: roundTenth(rawVb && rawVb.height > 0 ? rawVb.height : 1024),
  };

  const groups = Array.from(svg.querySelectorAll('g[id^="component-"]')).slice(0, 400);
  const parts: AnimPart[] = groups.map((node, index) => {
    const idNum = Number(node.id.replace("component-", ""));
    const id = Number.isInteger(idNum) && idNum >= 0 ? idNum : index + 1;
    const rawName = readComponentName(node) || `part-${id}`;
    let box: ViewBox = {
      x: roundTenth(viewBox.x + viewBox.width * 0.25),
      y: roundTenth(viewBox.y + viewBox.height * 0.25),
      width: roundTenth(Math.max(1, viewBox.width * 0.5)),
      height: roundTenth(Math.max(1, viewBox.height * 0.5)),
    };
    try {
      const b = (node as SVGGraphicsElement).getBBox();
      if (b && Number.isFinite(b.width) && Number.isFinite(b.height) && (b.width > 0 || b.height > 0)) {
        box = {
          x: roundTenth(b.x),
          y: roundTenth(b.y),
          width: roundTenth(Math.max(1, b.width)),
          height: roundTenth(Math.max(1, b.height)),
        };
      }
    } catch {
      // Fallback box retained in non-layout test environments
    }
    const slug =
      rawName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 120) || `part-${id}`;

    return {
      id,
      name: rawName,
      part_key: slug,
      box,
      cx: roundTenth(box.x + box.width / 2),
      cy: roundTenth(box.y + box.height / 2),
    };
  });

  return { viewBox, parts };
}

function makeChannelId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `wd-sbx-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Mount a sandboxed iframe (`/sandbox.html` with `sandbox="allow-scripts"`), execute `code`
 * against `svg`, and return an `AnimationController` with `play()`, `pause()`, and `seek()`.
 */
export function runAnimation(
  svg: string,
  code: string,
  options: SandboxRunOptions = {}
): AnimationController {
  if (typeof document === "undefined" || typeof window === "undefined") {
    throw new Error("runAnimation() can only run in a browser environment.");
  }

  const channelId = makeChannelId();
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-scripts");
  iframe.setAttribute("referrerpolicy", "no-referrer");
  iframe.title = "Wonderdive animation sandbox";
  if (options.className) {
    iframe.className = options.className;
  }
  Object.assign(iframe.style, {
    display: "block",
    width: "100%",
    height: "100%",
    border: "0",
    background: "transparent",
  });
  if (options.aspectRatio) {
    iframe.style.aspectRatio = options.aspectRatio;
  }

  let state: SandboxState = "loading";
  let currentTime =
    typeof options.initialTime === "number" &&
    Number.isFinite(options.initialTime) &&
    options.initialTime >= 0
      ? options.initialTime
      : 0;
  let errorMessage: string | null = null;
  let runDispatched = false;
  let loadedResolved = false;
  let verifiedResolved = false;
  let loadCount = 0;
  let observedIframeOrigin: string | null = null;
  let controlPort: MessagePort | null = null;
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

  const queuedCommands: Array<Record<string, unknown>> = [];

  let resolveReady!: () => void;
  let rejectReady!: (err: SandboxAnimationError) => void;
  const ready = new Promise<void>((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });
  ready.catch(() => {});

  let resolveVerified!: () => void;
  let rejectVerified!: (err: SandboxAnimationError) => void;
  const verified = new Promise<void>((res, rej) => {
    resolveVerified = res;
    rejectVerified = rej;
  });
  verified.catch(() => {});

  function clearWatchdog() {
    if (timeoutHandle !== null) {
      clearTimeout(timeoutHandle);
      timeoutHandle = null;
    }
  }

  function closeChannelResources() {
    window.removeEventListener("message", onWindowMessage);
    if (controlPort) {
      try {
        controlPort.onmessage = null;
        controlPort.close();
      } catch {
        // Ignore close errors
      }
      controlPort = null;
    }
  }

  function teardownIframeDom() {
    closeChannelResources();
    iframe.remove();
  }

  function transitionState(next: SandboxState, timeSec = currentTime) {
    state = next;
    currentTime = timeSec;
    options.onStateChange?.(state, currentTime);
  }

  function failWith(err: SandboxAnimationError, destroyFrame = false) {
    if (state === "error" || state === "destroyed") return;
    clearWatchdog();
    errorMessage = err.message;
    transitionState("error", currentTime);
    if (destroyFrame) {
      teardownIframeDom();
    }
    if (!loadedResolved) {
      loadedResolved = true;
      rejectReady(err);
    }
    if (!verifiedResolved) {
      verifiedResolved = true;
      rejectVerified(err);
    }
    options.onError?.(err);
  }

  // Enforce same-origin sandbox URL only.
  let resolvedSandboxUrl: URL | null = null;
  try {
    resolvedSandboxUrl = new URL(
      options.sandboxUrl ?? "/sandbox.html",
      window.location.origin
    );
    if (resolvedSandboxUrl.origin !== window.location.origin) {
      failWith(
        new SandboxAnimationError(
          "unsafe_code",
          "sandboxUrl must belong to the same application origin."
        ),
        true
      );
    }
  } catch {
    failWith(
      new SandboxAnimationError("unsafe_code", "Invalid sandboxUrl."),
      true
    );
  }

  // Validate SVG & screen untrusted code BEFORE mounting or messaging the iframe.
  if (errorMessage === null) {
    if (typeof svg !== "string" || !/<svg[\s>]/i.test(svg)) {
      failWith(
        new SandboxAnimationError("invalid_svg", "Input is not a valid <svg> string."),
        true
      );
    } else {
      const violation = screenAnimationCode(code);
      if (violation !== null) {
        failWith(
          new SandboxAnimationError("unsafe_code", `Animation code ${violation}.`),
          true
        );
      }
    }
  }

  function resolveTargetOrigin(): string {
    if (observedIframeOrigin && observedIframeOrigin !== "null") {
      return observedIframeOrigin;
    }
    // W3C HTML spec requires "*" to reach an opaque ("null") sandboxed iframe on initial bootstrap;
    // once transferred, all subsequent messages use the dedicated `MessagePort` (`controlPort`).
    return "*";
  }

  function sendViaChannel(payload: Record<string, unknown>) {
    const message = { ...payload, channelId };
    if (controlPort) {
      controlPort.postMessage(message);
      return;
    }
    iframe.contentWindow?.postMessage(message, resolveTargetOrigin());
  }

  function postCommand(payload: Record<string, unknown>) {
    if (state === "error" || state === "destroyed") return;
    if (!loadedResolved) {
      queuedCommands.push(payload);
      return;
    }
    sendViaChannel(payload);
  }

  function flushQueuedCommands() {
    while (queuedCommands.length > 0 && state !== "error" && state !== "destroyed") {
      const next = queuedCommands.shift()!;
      sendViaChannel(next);
    }
  }

  function handleInboundPayload(data: SandboxInboundMessage) {
    if (state === "destroyed" || state === "error") return;
    if (data.src !== "f13-sandbox" || data.channelId !== channelId) return;

    if (data.type === "loaded") {
      if (typeof data.time === "number" && Number.isFinite(data.time)) {
        currentTime = data.time;
      }
      if (!loadedResolved) {
        loadedResolved = true;
        resolveReady();
      }
      flushQueuedCommands();
      return;
    }

    if (data.type === "running") {
      clearWatchdog();
      if (typeof data.time === "number" && Number.isFinite(data.time)) {
        currentTime = data.time;
      }
      if (!loadedResolved) {
        loadedResolved = true;
        resolveReady();
      }
      if (!verifiedResolved) {
        verifiedResolved = true;
        resolveVerified();
      }
      return;
    }

    if (data.type === "state") {
      const nextTime =
        typeof data.time === "number" && Number.isFinite(data.time)
          ? data.time
          : currentTime;
      if (
        data.state === "playing" ||
        data.state === "paused" ||
        data.state === "stopped"
      ) {
        transitionState(data.state, nextTime);
      }
      return;
    }

    if (data.type === "error") {
      const msg =
        typeof data.message === "string" && data.message.trim()
          ? data.message.trim()
          : "Sandbox animation failed.";
      failWith(new SandboxAnimationError("runtime_error", msg));
    }
  }

  function sendRunMessage() {
    if (runDispatched || state === "error" || state === "destroyed") return;
    if (!iframe.contentWindow) return;
    runDispatched = true;

    const runPayload = {
      type: "run",
      channelId,
      svg,
      code,
      autoplay: options.autoplay !== false,
      initialTime: currentTime,
      verifyMs: options.verifyMs ?? DEFAULT_VERIFY_MS,
    };

    const targetOrigin = resolveTargetOrigin();
    if (typeof MessageChannel !== "undefined") {
      try {
        const channel = new MessageChannel();
        controlPort = channel.port1;
        controlPort.onmessage = (pe: MessageEvent) => {
          const pdata = pe.data as SandboxInboundMessage | null;
          if (pdata && typeof pdata === "object") {
            handleInboundPayload(pdata);
          }
        };
        if (typeof controlPort.start === "function") {
          controlPort.start();
        }
        iframe.contentWindow.postMessage(runPayload, targetOrigin, [channel.port2]);
        return;
      } catch {
        controlPort = null;
      }
    }

    iframe.contentWindow.postMessage(runPayload, targetOrigin);
  }

  function onWindowMessage(event: MessageEvent) {
    if (state === "destroyed" || state === "error") return;
    if (event.source !== iframe.contentWindow) return;
    // An opaque-origin sandboxed iframe always reports `event.origin === "null"` (or same-origin in test shims).
    if (
      event.origin !== "null" &&
      event.origin !== "" &&
      event.origin !== window.location.origin
    ) {
      return;
    }

    const data = event.data as SandboxInboundMessage | null;
    if (!data || typeof data !== "object" || data.src !== "f13-sandbox") return;

    if (event.origin) {
      observedIframeOrigin = event.origin;
    }

    if (data.type === "ready") {
      sendRunMessage();
      return;
    }

    handleInboundPayload(data);
  }

  if (errorMessage === null && resolvedSandboxUrl !== null) {
    window.addEventListener("message", onWindowMessage);
    // Destroy the iframe immediately on ANY second `load` event (blocks in-frame navigation escapes).
    iframe.addEventListener("load", () => {
      loadCount += 1;
      if (loadCount > 1) {
        failWith(
          new SandboxAnimationError(
            "runtime_error",
            "Sandbox iframe navigated unexpectedly and was destroyed."
          ),
          true
        );
        return;
      }
      sendRunMessage();
    });
    iframe.src = resolvedSandboxUrl.pathname + resolvedSandboxUrl.search;

    if (options.container) {
      options.container.replaceChildren(iframe);
    } else {
      Object.assign(iframe.style, {
        position: "fixed",
        width: "1px",
        height: "1px",
        opacity: "0",
        pointerEvents: "none",
        left: "-9999px",
        top: "-9999px",
      });
      document.body.appendChild(iframe);
    }

    const timeoutMs = Math.max(250, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    timeoutHandle = setTimeout(() => {
      if (!verifiedResolved && state !== "destroyed" && state !== "error") {
        failWith(
          new SandboxAnimationError(
            "timeout",
            `The animation did not verify within ${timeoutMs} ms.`
          ),
          true
        );
      }
    }, timeoutMs);
  }

  return {
    iframe,
    ready,
    verified,
    play() {
      if (state === "error" || state === "destroyed") return;
      if (loadedResolved) {
        transitionState("playing", currentTime);
      }
      postCommand({ type: "play" });
    },
    pause() {
      if (state === "error" || state === "destroyed") return;
      if (loadedResolved) {
        transitionState("paused", currentTime);
      }
      postCommand({ type: "pause" });
    },
    seek(timeSeconds: number) {
      if (state === "error" || state === "destroyed") return;
      if (!Number.isFinite(timeSeconds) || timeSeconds < 0) {
        failWith(
          new SandboxAnimationError(
            "runtime_error",
            "Seek time must be a finite non-negative number."
          )
        );
        return;
      }
      currentTime = timeSeconds;
      if (loadedResolved) {
        options.onStateChange?.(state, currentTime);
      }
      postCommand({ type: "seek", time: timeSeconds });
    },
    stop() {
      if (state === "error" || state === "destroyed") return;
      currentTime = 0;
      if (loadedResolved) {
        transitionState("stopped", 0);
      }
      postCommand({ type: "stop" });
    },
    destroy() {
      if (state === "destroyed") return;
      clearWatchdog();
      teardownIframeDom();
      state = "destroyed";
      if (!loadedResolved) {
        loadedResolved = true;
        rejectReady(new SandboxAnimationError("runtime_error", "Animation controller destroyed."));
      }
      if (!verifiedResolved) {
        verifiedResolved = true;
        rejectVerified(new SandboxAnimationError("runtime_error", "Animation controller destroyed."));
      }
    },
    getState() {
      return state;
    },
    getCurrentTime() {
      return currentTime;
    },
    getError() {
      return errorMessage;
    },
  };
}
