/**
 * Iran Post Telegram bot — Cloudflare Worker
 *
 * This Worker:
 *   - receives Telegram messages through a webhook
 *   - stores each user's tracking codes and settings in KV
 *   - dispatches status checks to GitHub Actions (manual and hourly)
 *   - runs the hourly check from a Cloudflare Cron Trigger
 *   - gives GitHub Actions the list of users who have hourly checks enabled
 *
 * KV namespace bound as SUBS
 *   key:    user:{chatId}
 *   value:  { codes: string[], hourly: boolean, pending: string | null }
 *
 * Secrets
 *   BOT_TOKEN, WEBHOOK_SECRET, SETUP_SECRET, INTERNAL_API_SECRET,
 *   GITHUB_TOKEN, GITHUB_OWNER, GITHUB_REPO
 *
 * Variables (optional)
 *   GITHUB_WORKFLOW (default: hourly.yml), GITHUB_REF (default: main)
 *
 * Routes
 *   GET  /                    health check
 *   GET  /setup?key=...       register the webhook and bot commands (run once)
 *   POST /telegram            Telegram webhook
 *   GET  /run-hourly?key=...  start the hourly run now (for testing)
 *   GET  /api/subscriptions   (Bearer INTERNAL_API_SECRET) used by GitHub Actions
 *   scheduled()               Cron Trigger, runs every hour
 */

const TG_API = "https://api.telegram.org";
const MAX_CODES = 5;
const CODE_PATTERN = /^\d{10,30}$/;

// Text of the persistent keyboard buttons. If you change one, change it here too.
const BTN = {
  CHECK: "🔎 بررسی الان",
  ADD: "➕ افزودن کد",
  LIST: "📦 کدهای من",
  DELETE: "🗑 حذف کد",
  HELP: "❓ راهنما",
};
const HOURLY_PREFIX = "⏰ بررسی ساعتی:";
const MENU_TEXTS = new Set([BTN.CHECK, BTN.ADD, BTN.LIST, BTN.DELETE, BTN.HELP]);

const FA_DIGITS = "۰۱۲۳۴۵۶۷۸۹";
const AR_DIGITS = "٠١٢٣٤٥٦٧٨٩";

/* -------------------- General helpers -------------------- */

function config(env) {
  return {
    BOT_TOKEN: env.BOT_TOKEN || "",
    GITHUB_TOKEN: env.GITHUB_TOKEN || "",
    WEBHOOK_SECRET: env.WEBHOOK_SECRET || "",
    SETUP_SECRET: env.SETUP_SECRET || "",
    INTERNAL_API_SECRET: env.INTERNAL_API_SECRET || "",
    GITHUB_OWNER: env.GITHUB_OWNER || "",
    GITHUB_REPO: env.GITHUB_REPO || "",
    GITHUB_WORKFLOW: env.GITHUB_WORKFLOW || "hourly.yml",
    GITHUB_REF: env.GITHUB_REF || "main",
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function errMsg(e) {
  return String(e?.message || e || "unknown error").slice(0, 300);
}

/** Convert Persian/Arabic-Indic digits to Latin digits. */
function toLatinDigits(s) {
  return s.replace(/[۰-۹٠-٩]/g, (d) => {
    const fa = FA_DIGITS.indexOf(d);
    return fa >= 0 ? String(fa) : String(AR_DIGITS.indexOf(d));
  });
}

/** Convert Latin digits to Persian digits for display. */
function toFaDigits(s) {
  return String(s).replace(/[0-9]/g, (d) => FA_DIGITS[Number(d)]);
}

async function tg(env, method, payload) {
  const c = config(env);
  if (!c.BOT_TOKEN) throw new Error("BOT_TOKEN is not set");
  const res = await fetch(`${TG_API}/bot${c.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok !== true) {
    throw new Error(data.description || `Telegram HTTP ${res.status}`);
  }
  return data.result;
}

/* -------------------- Persistent keyboard -------------------- */

function hourlyLabel(user) {
  return `${HOURLY_PREFIX} ${user.hourly ? "روشن" : "خاموش"}`;
}

/**
 * Persistent reply keyboard: it stays under the input box,
 * so no buttons are attached to the messages themselves.
 */
function mainKeyboard(user) {
  return {
    keyboard: [
      [{ text: BTN.CHECK }, { text: BTN.ADD }],
      [{ text: BTN.LIST }, { text: BTN.DELETE }],
      [{ text: hourlyLabel(user) }, { text: BTN.HELP }],
    ],
    resize_keyboard: true,
    is_persistent: true,
  };
}

async function reply(env, chatId, user, text) {
  return tg(env, "sendMessage", {
    chat_id: chatId,
    text,
    link_preview_options: { is_disabled: true },
    reply_markup: mainKeyboard(user),
  });
}

/* -------------------- User storage (KV) -------------------- */

async function getUser(env, chatId) {
  const raw = await env.SUBS.get(`user:${chatId}`);
  const empty = { codes: [], hourly: true, pending: null };
  if (!raw) return empty;
  try {
    const u = JSON.parse(raw);
    return {
      codes: Array.isArray(u.codes) ? u.codes : [],
      hourly: u.hourly !== false,
      pending: u.pending || null,
    };
  } catch {
    return empty;
  }
}

async function saveUser(env, chatId, user) {
  await env.SUBS.put(
    `user:${chatId}`,
    JSON.stringify({
      codes: user.codes,
      hourly: user.hourly !== false,
      pending: user.pending || null,
      updated_at: new Date().toISOString(),
    })
  );
}

async function listAllHourly(env) {
  const out = [];
  let cursor;
  do {
    const page = await env.SUBS.list({ prefix: "user:", cursor });
    for (const key of page.keys) {
      const chatId = key.name.replace(/^user:/, "");
      const user = await getUser(env, chatId);
      if (user.hourly && user.codes.length) {
        out.push({ chat_id: chatId, codes: user.codes });
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

/* -------------------- GitHub Actions -------------------- */

async function dispatchGithub(env, inputs) {
  const c = config(env);
  for (const k of ["GITHUB_TOKEN", "GITHUB_OWNER", "GITHUB_REPO"]) {
    if (!c[k]) throw new Error(`${k} is not set`);
  }
  const url =
    `https://api.github.com/repos/${encodeURIComponent(c.GITHUB_OWNER)}` +
    `/${encodeURIComponent(c.GITHUB_REPO)}` +
    `/actions/workflows/${encodeURIComponent(c.GITHUB_WORKFLOW)}/dispatches`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${c.GITHUB_TOKEN}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": "iranpost-cf-telegram",
      "content-type": "application/json",
    },
    body: JSON.stringify({ ref: c.GITHUB_REF, inputs }),
  });
  if (res.status !== 204) {
    const detail = (await res.text()).slice(0, 200);
    throw new Error(`GitHub HTTP ${res.status}: ${detail}`);
  }
}

/* -------------------- Message texts (shown to the user) -------------------- */

function welcomeText() {
  return (
    "سلام 👋\n\n" +
    "با این ربات می‌توانی وضعیت مرسوله‌های پست ایران را پیگیری کنی.\n\n" +
    "برای شروع، کد رهگیری‌ات را با «➕ افزودن کد» ذخیره کن.\n" +
    "وضعیت را از سامانه رسمی tracking.post.ir می‌گیرم."
  );
}

function helpText() {
  return (
    "📖 راهنما\n\n" +
    `• ${BTN.ADD}: کد رهگیری را ذخیره کن (۱۰ تا ۳۰ رقم). کد را مستقیم هم می‌توانی بفرستی.\n` +
    `• ${BTN.CHECK}: وضعیت همه کدهای ذخیره‌شده را همین الان می‌گیرم.\n` +
    `• ${BTN.LIST}: کدهای ذخیره‌شده را نشان می‌دهم.\n` +
    `• ${BTN.DELETE}: کدی را که دیگر لازم نداری حذف کن.\n` +
    `• ${HOURLY_PREFIX} …: اگر روشن باشد، هر ساعت وضعیت مرسوله‌هایت را برایت می‌فرستم.\n\n` +
    `حداکثر ${toFaDigits(MAX_CODES)} کد می‌توانی ذخیره کنی.`
  );
}

function listText(user) {
  if (!user.codes.length) {
    return "هنوز کدی ثبت نکرده‌ای.\nبا «➕ افزودن کد» شروع کن.";
  }
  const lines = user.codes.map((c, i) => `${toFaDigits(i + 1)}. ${toFaDigits(c)}`);
  return (
    `📦 کدهای ذخیره‌شده (${toFaDigits(user.codes.length)} از ${toFaDigits(MAX_CODES)}):\n\n` +
    lines.join("\n") +
    `\n\nبررسی ساعتی: ${user.hourly ? "روشن ✅" : "خاموش ⏸"}`
  );
}

/* -------------------- Actions -------------------- */

async function checkNow(env, chatId, user) {
  if (!user.codes.length) {
    return reply(env, chatId, user, "هنوز کدی ثبت نکرده‌ای.\nبا «➕ افزودن کد» شروع کن.");
  }

  // One GitHub dispatch per code. Each run sends its own message.
  const errors = [];
  for (const code of user.codes) {
    try {
      await dispatchGithub(env, { chat_id: String(chatId), tracking_code: code });
    } catch (e) {
      errors.push(errMsg(e));
    }
  }

  const started = user.codes.length - errors.length;
  let text = "";
  if (started > 0) {
    text += `بررسی ${toFaDigits(started)} کد شروع شد. چند دقیقه دیگر نتیجه را برایت می‌فرستم.`;
  }
  if (errors.length) {
    text += `${text ? "\n\n" : ""}شروع ${toFaDigits(errors.length)} بررسی انجام نشد:\n${errors[0]}`;
  }
  return reply(env, chatId, user, text);
}

async function addCode(env, chatId, user, code) {
  if (!CODE_PATTERN.test(code)) {
    // Keep the pending state so the user can try again
    return reply(env, chatId, user, "کد نامعتبر است. فقط ۱۰ تا ۳۰ رقم بفرست.");
  }

  user.pending = null;

  if (user.codes.includes(code)) {
    await saveUser(env, chatId, user);
    return reply(env, chatId, user, "این کد قبلاً ثبت شده است.");
  }
  if (user.codes.length >= MAX_CODES) {
    await saveUser(env, chatId, user);
    return reply(
      env,
      chatId,
      user,
      `حداکثر ${toFaDigits(MAX_CODES)} کد می‌توانی ذخیره کنی. اول یکی را حذف کن.`
    );
  }

  user.codes.push(code);
  await saveUser(env, chatId, user);
  return reply(
    env,
    chatId,
    user,
    `✅ کد ذخیره شد:\n${toFaDigits(code)}\n\nبرای دیدن وضعیت، «${BTN.CHECK}» را بزن.`
  );
}

async function deleteByNumber(env, chatId, user, text) {
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1 || n > user.codes.length) {
    return reply(
      env,
      chatId,
      user,
      `شماره نامعتبر است. یک عدد بین ${toFaDigits(1)} و ${toFaDigits(user.codes.length)} بفرست.`
    );
  }
  const [removed] = user.codes.splice(n - 1, 1);
  user.pending = null;
  await saveUser(env, chatId, user);
  return reply(env, chatId, user, `✅ کد ${toFaDigits(removed)} حذف شد.\n\n${listText(user)}`);
}

/* -------------------- Hourly run (Cloudflare Cron Trigger) -------------------- */

/**
 * Starts one GitHub Actions run that checks every hourly subscriber.
 * The workflow loads the subscriber list itself through /api/subscriptions,
 * so a single dispatch without inputs is enough.
 */
async function runHourlyChecks(env) {
  const users = await listAllHourly(env);
  if (!users.length) {
    console.log("hourly: no subscribers, skipping");
    return { started: false, subscribers: 0 };
  }
  await dispatchGithub(env); // no inputs: scheduled mode
  console.log(`hourly: dispatched for ${users.length} subscriber(s)`);
  return { started: true, subscribers: users.length };
}

/* -------------------- Incoming messages -------------------- */

async function handleMessage(env, message) {
  const chatId = message.chat?.id;
  if (!chatId) return;

  const text = toLatinDigits(String(message.text || "").trim());
  const command = text.split(/\s+/)[0].split("@")[0].toLowerCase();
  const isAction =
    command.startsWith("/") || MENU_TEXTS.has(text) || text.startsWith(HOURLY_PREFIX);

  const user = await getUser(env, chatId);

  // If the user was in the middle of something and taps a button or command,
  // cancel that pending step.
  if (isAction && user.pending) {
    user.pending = null;
    await saveUser(env, chatId, user);
  }

  if (command === "/start") {
    return reply(env, chatId, user, welcomeText());
  }
  if (command === "/help" || text === BTN.HELP) {
    return reply(env, chatId, user, helpText());
  }
  if (command === "/list" || text === BTN.LIST) {
    return reply(env, chatId, user, listText(user));
  }
  if (command === "/check" || command === "/status" || text === BTN.CHECK) {
    return checkNow(env, chatId, user);
  }
  if (text === BTN.ADD) {
    user.pending = "await_code";
    await saveUser(env, chatId, user);
    return reply(env, chatId, user, "کد رهگیری پست را بفرست (۱۰ تا ۳۰ رقم).");
  }
  if (text === BTN.DELETE) {
    if (!user.codes.length) {
      return reply(env, chatId, user, "کدی برای حذف وجود ندارد.");
    }
    user.pending = "await_delete";
    await saveUser(env, chatId, user);
    return reply(
      env,
      chatId,
      user,
      `${listText(user)}\n\nشماره کدی که می‌خواهی حذف شود را بفرست.`
    );
  }
  if (text.startsWith(HOURLY_PREFIX)) {
    user.hourly = !user.hourly;
    await saveUser(env, chatId, user);
    return reply(
      env,
      chatId,
      user,
      `بررسی ساعتی ${user.hourly ? "روشن شد ✅" : "خاموش شد ⏸"}.`
    );
  }

  if (user.pending === "await_delete") {
    return deleteByNumber(env, chatId, user, text);
  }

  // A tracking code, either after tapping "add" or sent directly
  const code = text.replace(/\s+/g, "");
  if (user.pending === "await_code" || CODE_PATTERN.test(code)) {
    return addCode(env, chatId, user, code);
  }

  return reply(env, chatId, user, "متوجه نشدم. از دکمه‌های پایین استفاده کن یا /help را بفرست.");
}

/* -------------------- HTTP entry point -------------------- */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const c = config(env);

    if (request.method === "GET" && path === "/") {
      return new Response("Iran Post Telegram Worker OK", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    // GitHub Actions fetches the subscriber list from here
    if (request.method === "GET" && path === "/api/subscriptions") {
      const auth = request.headers.get("authorization") || "";
      if (!c.INTERNAL_API_SECRET || auth !== `Bearer ${c.INTERNAL_API_SECRET}`) {
        return json({ ok: false, error: "Unauthorized" }, 401);
      }
      if (!env.SUBS) return json({ ok: false, error: "KV SUBS not bound" }, 503);
      return json({ ok: true, users: await listAllHourly(env) });
    }

    // Registers the webhook and bot commands. Run once after deploying.
    if (request.method === "GET" && path === "/setup") {
      const key = url.searchParams.get("key");
      if (!c.SETUP_SECRET || key !== c.SETUP_SECRET) {
        return new Response("Forbidden", { status: 403 });
      }
      const webhookUrl = `${url.origin}/telegram`;
      try {
        await tg(env, "setMyCommands", {
          commands: [
            { command: "start", description: "شروع و معرفی ربات" },
            { command: "check", description: "بررسی فوری مرسوله‌ها" },
            { command: "list", description: "کدهای ذخیره‌شده" },
            { command: "help", description: "راهنما" },
          ],
        });
        await tg(env, "setWebhook", {
          url: webhookUrl,
          secret_token: c.WEBHOOK_SECRET,
          allowed_updates: ["message"],
          drop_pending_updates: true,
        });
        return json({ ok: true, webhook: webhookUrl });
      } catch (e) {
        return json({ ok: false, error: errMsg(e) }, 502);
      }
    }

    // Manual trigger for the hourly run (for testing). Protected by SETUP_SECRET.
    if (request.method === "GET" && path === "/run-hourly") {
      const key = url.searchParams.get("key");
      if (!c.SETUP_SECRET || key !== c.SETUP_SECRET) {
        return new Response("Forbidden", { status: 403 });
      }
      try {
        return json({ ok: true, ...(await runHourlyChecks(env)) });
      } catch (e) {
        return json({ ok: false, error: errMsg(e) }, 502);
      }
    }

    if (request.method === "POST" && path === "/telegram") {
      const secret = request.headers.get("x-telegram-bot-api-secret-token");
      if (!c.WEBHOOK_SECRET || secret !== c.WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (!env.SUBS) {
        console.error("KV binding SUBS is missing");
        return new Response("Server misconfigured", { status: 503 });
      }

      let update;
      try {
        update = await request.json();
      } catch {
        return new Response("Bad Request", { status: 400 });
      }

      // Always reply 200 so Telegram does not resend the same update
      try {
        if (update.message) await handleMessage(env, update.message);
      } catch (e) {
        console.error("update error", errMsg(e));
      }
      return new Response("OK");
    }

    return new Response("Not Found", { status: 404 });
  },

  // Cloudflare Cron Trigger entry point (configured in the Worker settings)
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(
      runHourlyChecks(env).catch((e) => console.error("hourly error", errMsg(e)))
    );
  },
};
