/**
 * Acorn-based AST security validator for untrusted F13 animation snippets (`skills/svg-animator`).
 *
 * Security invariants enforced identically on server and client:
 * 1. Parses `"(function(){\n" + code + "\n})"` with Acorn and verifies the resulting AST is
 *    strictly a single `ExpressionStatement` -> `FunctionExpression` spanning `[1, wrapped.length - 1]`
 *    whose `BlockStatement` body spans `[11, wrapped.length - 1]`. Any wrapper-closing escape
 *    (such as `let q = {} / 1 })(); ... (function () {`) is structurally impossible.
 * 2. Also parses `"(function(){\"use strict\";\n" + code + "\n})"` so strict-mode syntax violations fail.
 * 3. Walks every ESTree node inside the function body and rejects:
 *    - Any `RegExp` literal (`Literal` with `.regex` or `RegExpLiteral`) and `RegExp` constructor.
 *    - `WithStatement` (`with`), `ImportExpression` (`import()`), module `import`/`export`, `MetaProperty`,
 *      `ThisExpression` (`this`), `Super`, `DebuggerStatement`, `TaggedTemplateExpression`, async/generator functions.
 *    - Computed `MemberExpression` or `Property` with any non-`Literal` key (`obj["a" + "b"]`, `obj[k]`, `obj[fn()]`).
 *    - Identifiers matching any computed `window` property (`Image`, `Audio`, `Option`, `getSelection`, etc.)
 *      or escaped identifier sequences (`\u0065val`).
 *    - Dangerous DOM/navigation/prototype member properties (`ownerDocument`, `defaultView`, `location`, `constructor`, etc.).
 *    - Forbidden string/URI literals and endless `while (true)` / `for (;;)` / `do { ... }` loops.
 */

export const MAX_CODE_CHARS = 12_000;

export const SAFE_INTRINSICS = new Set([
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
  "svg",
  "parts",
  "api",
]);

export const EXTRA_RUNTIME_IDENTIFIERS = [
  "import",
  "export",
  "require",
  "process",
  "Deno",
  "Bun",
  "eval",
  "Function",
  "AsyncFunction",
  "GeneratorFunction",
  "EvalError",
  "RegExp",
  "Proxy",
  "Reflect",
  "WebAssembly",
  "this",
  "arguments",
  "__h",
  "__wdTakeRun",
];

export const FORBIDDEN_MEMBER_SET = new Set([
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
  "prepareStackTrace",
  "captureStackTrace",
  "stackTraceLimit",
  "getThis",
  "getFunction",
  "process",
]);

export const FORBIDDEN_STRING_VALUES = new Set([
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
  "preparestacktrace",
  "capturestacktrace",
  "stacktracelimit",
  "getthis",
  "getfunction",
]);

export const JOINED_FORBIDDEN_SUBSTRINGS = [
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
  "preparestacktrace",
  "capturestacktrace",
  "stacktracelimit",
  "javascript:",
  "vbscript:",
  "data:text/",
];

const URI_SCHEME_RE = /^(https?:|wss?:|\/\/|javascript:|vbscript:|data:|blob:|file:|about:)/;

function isAlwaysTruthyNode(testNode) {
  if (!testNode || typeof testNode !== "object") return false;
  if (testNode.type === "Literal") {
    return Boolean(testNode.value);
  }
  if (
    testNode.type === "UnaryExpression" &&
    testNode.operator === "!" &&
    testNode.argument &&
    testNode.argument.type === "Literal"
  ) {
    return !testNode.argument.value;
  }
  return false;
}

function walkAst(node, parent, visit) {
  if (!node || typeof node !== "object") return null;
  if (typeof node.type === "string") {
    const err = visit(node, parent);
    if (err) return err;
  }
  for (const key of Object.keys(node)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc" || key === "range") {
      continue;
    }
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (item && typeof item === "object") {
          const err = walkAst(item, node, visit);
          if (err) return err;
        }
      }
    } else if (child && typeof child === "object" && typeof child.type === "string") {
      const err = walkAst(child, node, visit);
      if (err) return err;
    }
  }
  return null;
}

/**
 * Parse and validate `code` with Acorn (`acornParse`) against `forbiddenWindowProps`.
 * Returns `null` when safe, or a concise human-readable violation string when unsafe.
 */
export function validateAnimationAst(code, acornParse, forbiddenWindowProps) {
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

  let program;
  try {
    program = acornParse(wrapped, {
      ecmaVersion: "latest",
      sourceType: "script",
      allowReturnOutsideFunction: false,
      onComment(_isBlock, _text, start, end) {
        const raw = wrapped.slice(start, end);
        if (!raw.startsWith("//") && !raw.startsWith("/*")) {
          hasHtmlComment = true;
        }
      },
    });
  } catch (err) {
    const msg = err && err.message ? String(err.message) : "parse error";
    return `has invalid JavaScript syntax (${msg})`;
  }

  if (hasHtmlComment) {
    return "contains HTML comment tokens, which are not allowed in the sandbox";
  }

  if (
    !program ||
    program.type !== "Program" ||
    program.body.length !== 1 ||
    program.body[0].type !== "ExpressionStatement"
  ) {
    return "escapes the single-function animation wrapper, which is not allowed in the sandbox";
  }

  const fnExpr = program.body[0].expression;
  if (
    !fnExpr ||
    fnExpr.type !== "FunctionExpression" ||
    fnExpr.id !== null ||
    fnExpr.params.length !== 0 ||
    fnExpr.async !== false ||
    fnExpr.generator !== false ||
    fnExpr.start !== 1 ||
    fnExpr.end !== wrapped.length - 1 ||
    !fnExpr.body ||
    fnExpr.body.type !== "BlockStatement" ||
    fnExpr.body.start !== prefix.length - 2 ||
    fnExpr.body.end !== wrapped.length - 1
  ) {
    return "escapes the single-function animation wrapper, which is not allowed in the sandbox";
  }

  const literalChunks = [];

  function checkStringValue(strVal) {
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

  const astViolation = walkAst(fnExpr.body, fnExpr, (node, parent) => {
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
      return `uses "${t === "ThisExpression" ? "this" : t === "Super" ? "super" : "debugger"}", which is not allowed in the sandbox`;
    }
    if (t === "TaggedTemplateExpression") {
      return "uses tagged template literals, which are not allowed in the sandbox";
    }
    if (t === "RegExpLiteral" || (t === "Literal" && Boolean(node.regex))) {
      return "uses regular expression literals, which are not allowed in the sandbox";
    }
    if (
      (t === "FunctionDeclaration" || t === "FunctionExpression" || t === "ArrowFunctionExpression") &&
      (node.async || node.generator)
    ) {
      return "uses async or generator functions, which are not allowed in the sandbox";
    }

    if (t === "MemberExpression") {
      if (node.computed) {
        if (!node.property || node.property.type !== "Literal") {
          return "uses computed member access with a non-literal key, which is not allowed in the sandbox";
        }
        const val = node.property.value;
        if (typeof val === "string") {
          if (FORBIDDEN_MEMBER_SET.has(val) || forbiddenWindowProps.has(val)) {
            return `uses "${val}", which is not allowed in the sandbox`;
          }
          const sErr = checkStringValue(val);
          if (sErr) return sErr;
        } else if (typeof val !== "number") {
          return "uses computed member access with a non-numeric literal key, which is not allowed in the sandbox";
        }
      } else if (node.property) {
        if (node.property.type === "PrivateIdentifier") {
          return "uses private class fields, which are not allowed in the sandbox";
        }
        if (node.property.type === "Identifier" && FORBIDDEN_MEMBER_SET.has(node.property.name)) {
          return `uses "${node.property.name}", which is not allowed in the sandbox`;
        }
      }
      return null;
    }

    if (t === "Property" || t === "PropertyDefinition" || t === "MethodDefinition") {
      if (node.computed && (!node.key || node.key.type !== "Literal")) {
        return "uses a computed property with a non-literal key, which is not allowed in the sandbox";
      }
      const keyName =
        node.key && node.key.type === "Identifier"
          ? node.key.name
          : node.key && node.key.type === "Literal"
            ? String(node.key.value)
            : "";
      if (keyName && FORBIDDEN_MEMBER_SET.has(keyName)) {
        return `uses "${keyName}", which is not allowed in the sandbox`;
      }
      if (parent && parent.type === "ObjectPattern" && keyName && forbiddenWindowProps.has(keyName)) {
        return `uses "${keyName}", which is not allowed in the sandbox`;
      }
      return null;
    }

    if (t === "Identifier") {
      const rawIdent = wrapped.slice(node.start, node.end);
      if (rawIdent !== node.name) {
        return "contains escaped identifier sequences, which are not allowed in the sandbox";
      }
      const isDotMemberProp =
        parent &&
        parent.type === "MemberExpression" &&
        parent.property === node &&
        parent.computed === false;
      if (!isDotMemberProp) {
        if (FORBIDDEN_MEMBER_SET.has(node.name) || forbiddenWindowProps.has(node.name)) {
          return `uses "${node.name}", which is not allowed in the sandbox`;
        }
      }
      return null;
    }

    if (t === "Literal" && typeof node.value === "string") {
      return checkStringValue(node.value);
    }
    if (t === "TemplateElement") {
      const chunk = node.value && (node.value.cooked ?? node.value.raw ?? "");
      return checkStringValue(String(chunk));
    }

    if (t === "DoWhileStatement") {
      return "contains an endless loop";
    }
    if (t === "ForStatement" && !node.test) {
      return "contains an endless loop";
    }
    if (t === "WhileStatement" && isAlwaysTruthyNode(node.test)) {
      return "contains an endless loop";
    }

    return null;
  });

  if (astViolation) {
    return astViolation;
  }

  const joined = literalChunks.join("");
  for (const sub of JOINED_FORBIDDEN_SUBSTRINGS) {
    if (joined.includes(sub)) {
      return `references "${sub}", which is not allowed in the sandbox`;
    }
  }

  // Ensure code is also valid under strict mode (blocks octal escapes, assigning to `arguments`, etc.)
  try {
    acornParse('(function(){"use strict";\n' + code + "\n})", {
      ecmaVersion: "latest",
      sourceType: "script",
      allowReturnOutsideFunction: false,
    });
  } catch (err) {
    const msg = err && err.message ? String(err.message) : "strict mode error";
    return `has invalid strict-mode JavaScript syntax (${msg})`;
  }

  return null;
}
