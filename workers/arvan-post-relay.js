/**
 * Iran Post - Arvan Edge Relay
 *
 * Environment:
 *   EDGE_SHARED_SECRET
 *
 * Routes:
 *   GET  /
 *   GET  /test
 *   POST /post/session
 *   POST /post/captcha
 *   POST /post/submit
 */

const SITE = "https://tracking.post.ir";
const SEARCH = `${SITE}/search.aspx`;

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";


/* -------------------- Response helpers -------------------- */

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });
}

function errorMessage(error) {
  return String(error?.message || error || "Unknown error").slice(0, 500);
}


/* -------------------- Environment -------------------- */

function getRuntimeEnv(event) {
  const candidates = [];

  // Arvan Edge runtime global environment
  try {
    if (typeof env !== "undefined") {
      candidates.push(env);
    }
  } catch (_) {}

  // Alternative runtime bindings
  try {
    candidates.push(globalThis.env);
  } catch (_) {}

  try {
    candidates.push(event?.env);
    candidates.push(event?.context?.env);
    candidates.push(event?.request?.env);
  } catch (_) {}

  return candidates.find(
    value => value && typeof value === "object"
  ) || {};
}

function getSecret(runtimeEnv) {
  let value = runtimeEnv?.EDGE_SHARED_SECRET;

  if (typeof value === "string") {
    value = value.trim();

    try {
      const parsed = JSON.parse(value);

      if (typeof parsed === "string") {
        value = parsed;
      } else if (parsed && typeof parsed === "object") {
        value =
          parsed.EDGE_SHARED_SECRET ??
          parsed.secret ??
          parsed.value ??
          "";
      }
    } catch (_) {}
  }

  if (value && typeof value === "object") {
    value =
      value.EDGE_SHARED_SECRET ??
      value.secret ??
      value.value ??
      "";
  }

  return typeof value === "string" ? value.trim() : "";
}

function authOk(request, secret) {
  if (!secret) return false;

  const authorization =
    request.headers.get("authorization") || "";

  return authorization === `Bearer ${secret}`;
}


/* -------------------- Cookie helpers -------------------- */

function extractCookies(response) {
  if (typeof response.headers.getSetCookie === "function") {
    return response.headers
      .getSetCookie()
      .map(cookie => cookie.split(";")[0].trim())
      .filter(Boolean)
      .join("; ");
  }

  const cookie = response.headers.get("set-cookie");

  if (!cookie) return "";

  return cookie
    .split(/,(?=\s*[^;,]+=)/)
    .map(part => part.split(";")[0].trim())
    .filter(part => part.includes("="))
    .join("; ");
}

function mergeCookies(oldCookie, response) {
  const cookies = {};

  for (const part of (oldCookie || "").split(";")) {
    const item = part.trim();

    if (!item.includes("=")) continue;

    const index = item.indexOf("=");

    cookies[item.slice(0, index)] =
      item.slice(index + 1);
  }

  for (const part of extractCookies(response).split(";")) {
    const item = part.trim();

    if (!item.includes("=")) continue;

    const index = item.indexOf("=");

    cookies[item.slice(0, index)] =
      item.slice(index + 1);
  }

  return Object.entries(cookies)
    .map(([key, value]) => `${key}=${value}`)
    .join("; ");
}


/* -------------------- HTML helpers -------------------- */

function extractFields(html) {
  const fields = {};

  for (const name of [
    "__VIEWSTATE",
    "__VIEWSTATEGENERATOR",
    "__EVENTVALIDATION"
  ]) {
    let match = html.match(
      new RegExp(
        `id=["']${name}["'][^>]*value=["']([^"']*)["']`,
        "i"
      )
    );

    if (!match) {
      match = html.match(
        new RegExp(
          `name=["']${name}["'][^>]*value=["']([^"']*)["']`,
          "i"
        )
      );
    }

    fields[name] = match ? match[1] : "";
  }

  return fields;
}


/* -------------------- Session -------------------- */

async function postSession(request, secret) {
  if (!authOk(request, secret)) {
    return json({ ok: false, error: "Unauthorized" }, 401);
  }

  let input;

  try {
    input = await request.json();
  } catch (_) {
    return json({ ok: false, error: "Invalid JSON" }, 400);
  }

  const code = String(input?.tracking_code || "").trim();

  if (!/^\d{10,30}$/.test(code)) {
    return json({
      ok: false,
      error: "Invalid tracking code"
    }, 400);
  }

  try {
    const url = `${SEARCH}?id=${encodeURIComponent(code)}`;

    const response = await fetch(url, {
      method: "GET",
      redirect: "follow",
      headers: {
        "user-agent": UA,
        "accept": "text/html,application/xhtml+xml",
        "referer": SITE + "/"
      }
    });

    const html = await response.text();

    return json({
      ok: response.ok,
      http_status: response.status,
      cookie: extractCookies(response),
      fields: extractFields(html),
      page_size: html.length,
      has_captcha: /txtcaptcha|captcha/i.test(html)
    });

  } catch (error) {
    return json({
      ok: false,
      error: errorMessage(error)
    }, 502);
  }
}


/* -------------------- Captcha -------------------- */

async function postCaptcha(request, secret) {
  if (!authOk(request, secret)) {
    return json({ ok: false, error: "Unauthorized" }, 401);
  }

  let input;

  try {
    input = await request.json();
  } catch (_) {
    return json({ ok: false, error: "Invalid JSON" }, 400);
  }

  const code = String(input?.tracking_code || "").trim();
  let cookie = String(input?.cookie || "");

  if (!/^\d{10,30}$/.test(code)) {
    return json({
      ok: false,
      error: "Invalid tracking code"
    }, 400);
  }

  try {
    const response = await fetch(
      `${SEARCH}?captcha=1&t=${Date.now()}`,
      {
        method: "GET",
        redirect: "follow",
        headers: {
          "user-agent": UA,
          "accept": "image/*,*/*",
          "referer": `${SEARCH}?id=${encodeURIComponent(code)}`,
          ...(cookie ? { cookie } : {})
        }
      }
    );

    cookie = mergeCookies(cookie, response);

    const bytes = new Uint8Array(
      await response.arrayBuffer()
    );

    let binary = "";

    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }

    return json({
      ok: response.ok && bytes.length > 200,
      http_status: response.status,
      cookie,
      image_base64: btoa(binary),
      image_size: bytes.length
    });

  } catch (error) {
    return json({
      ok: false,
      error: errorMessage(error)
    }, 502);
  }
}


/* -------------------- Submit -------------------- */

async function postSubmit(request, secret) {
  if (!authOk(request, secret)) {
    return json({ ok: false, error: "Unauthorized" }, 401);
  }

  let input;

  try {
    input = await request.json();
  } catch (_) {
    return json({ ok: false, error: "Invalid JSON" }, 400);
  }

  const code = String(input?.tracking_code || "").trim();
  const captcha = String(input?.captcha || "").trim();

  let cookie = String(input?.cookie || "");

  const fields = input?.fields || {};

  if (!/^\d{10,30}$/.test(code)) {
    return json({
      ok: false,
      error: "Invalid tracking code"
    }, 400);
  }

  if (!/^\d{4}$/.test(captcha)) {
    return json({
      ok: false,
      error: "Invalid captcha"
    }, 400);
  }

  try {
    const body = new URLSearchParams();

    body.set("__EVENTTARGET", "btnSearch");
    body.set("__EVENTARGUMENT", "");
    body.set("__LASTFOCUS", "");

    body.set("txtbSearch", code);
    body.set("txtCaptcha", captcha);

    body.set("CustomerMob", "");
    body.set("txtVoteReason", "");
    body.set("txtVoteTel", "");

    body.set("__VIEWSTATE", fields.__VIEWSTATE || "");
    body.set(
      "__VIEWSTATEGENERATOR",
      fields.__VIEWSTATEGENERATOR || ""
    );

    body.set("__VIEWSTATEENCRYPTED", "");
    body.set(
      "__EVENTVALIDATION",
      fields.__EVENTVALIDATION || ""
    );

    const url = `${SEARCH}?id=${encodeURIComponent(code)}`;

    const response = await fetch(url, {
      method: "POST",
      redirect: "follow",
      headers: {
        "user-agent": UA,
        "content-type": "application/x-www-form-urlencoded",
        "accept": "text/html,application/xhtml+xml",
        "referer": url,
        ...(cookie ? { cookie } : {})
      },
      body: body.toString()
    });

    cookie = mergeCookies(cookie, response);

    const html = await response.text();

    return json({
      ok: response.ok,
      http_status: response.status,
      cookie,
      html,
      html_size: html.length
    });

  } catch (error) {
    return json({
      ok: false,
      error: errorMessage(error)
    }, 502);
  }
}


/* -------------------- Main handler -------------------- */

async function handleRequest(request, runtimeEnv) {
  const url = new URL(request.url);
  const path = url.pathname;

  const secret = getSecret(runtimeEnv);

  // Root
  if (request.method === "GET" && path === "/") {
    return new Response("Arvan post.ir relay", {
      headers: {
        "content-type": "text/plain; charset=utf-8"
      }
    });
  }

  // Health check
  if (request.method === "GET" && path === "/test") {
    const started = Date.now();

    try {
      const response = await fetch(SITE + "/", {
        headers: {
          "user-agent": UA,
          "accept": "text/html"
        }
      });

      const html = await response.text();

      return json({
        ok: response.ok,
        http_status: response.status,
        response_size: html.length,
        response_time_ms: Date.now() - started,
        auth_configured: Boolean(secret)
      });

    } catch (error) {
      return json({
        ok: false,
        error: errorMessage(error),
        auth_configured: Boolean(secret)
      }, 502);
    }
  }

  // Tracking routes
  if (request.method === "POST") {
    if (path === "/post/session") {
      return postSession(request, secret);
    }

    if (path === "/post/captcha") {
      return postCaptcha(request, secret);
    }

    if (path === "/post/submit") {
      return postSubmit(request, secret);
    }
  }

  return json({
    ok: false,
    error: "Not Found"
  }, 404);
}


/* -------------------- Arvan Edge entry point -------------------- */

// Event-based entry point instead of:
// export default { async fetch(request, env) { ... } }

addEventListener("fetch", event => {
  const runtimeEnv = getRuntimeEnv(event);

  event.respondWith(
    handleRequest(event.request, runtimeEnv).catch(error => {
      return json({
        ok: false,
        error: errorMessage(error)
      }, 500);
    })
  );
});
