// Cloudflare Worker: watches a cinematica.uz movie and notifies Telegram.
//   cron (every 10 min):
//     1. EDIT the status message in every chat (sent once, then edited in place)
//     2. if an edit fails -> send a NEW status message to ADMIN_CHAT_ID only
//     3. when sessions appear -> send ONE new "available" alert to every chat
// Secrets: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_IDS (comma-separated), ADMIN_CHAT_ID

const BASE = "https://cinematica.uz";
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function api(path) {
  const r = await fetch(BASE + path, { headers: { "User-Agent": "Mozilla/5.0 (cinema-watch)" } });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  const d = await r.json();
  if (d.result !== 0) throw new Error(`${path}: ${d.message}`);
  return d;
}

async function load(env) {
  const id = env.MOVIE_ID;
  const movie = await api(`/api/v1/movies/${id}`);
  const list = (await api(`/api/v1/repertory/movie/${id}/grouped`)).list;
  const sessions = list.filter((s) => !s.is_disabled && !s.disable_sales);
  return { id, movie, sessions };
}

const dkey = (d) => d.split(".").reverse().join("");

function availableMessage({ id, movie, sessions }) {
  const byCinema = {};
  for (const s of sessions) ((byCinema[s.cinema] ??= {})[s.date] ??= []).push(s.time);
  const lines = [`🎬 <b>${esc(movie.name)}</b> is now available to book!`, ""];
  for (const [cinema, days] of Object.entries(byCinema)) {
    lines.push(`📍 <b>${esc(cinema)}</b>`);
    for (const date of Object.keys(days).sort((a, b) => dkey(a).localeCompare(dkey(b)))) {
      const t = days[date].sort();
      lines.push(`  ${date}: ${t.slice(0, 8).join(", ")}${t.length > 8 ? " …" : ""}`);
    }
  }
  const prices = sessions.map((s) => Math.round(parseFloat(s.price))).filter(Boolean);
  if (prices.length) lines.push("", `💰 from ${Math.min(...prices).toLocaleString("en-US").replace(/,/g, " ")} UZS`);
  lines.push("", `🔗 ${BASE}/movies/${id}`);
  return lines.join("\n");
}

function statusMessage({ id, movie, sessions }) {
  const now = new Date().toLocaleString("en-GB", { timeZone: "Asia/Tashkent", dateStyle: "short", timeStyle: "short" });
  const state = sessions.length
    ? "✅ <b>Available!</b> Tickets are on sale right now."
    : "⏳ <b>Not available yet.</b> Tickets aren't on sale.";
  const start = (movie.date_start || "").slice(0, 10);
  const lines = [
    "👋 <b>Hi! I'm the Cinematica Watch bot.</b>",
    "",
    "I keep an eye on cinematica.uz and message this chat the moment tickets for a movie go on sale, so nobody has to keep refreshing the site.",
    "",
    `🎬 <b>Watching:</b> ${esc(movie.name)}`,
  ];
  if (start) lines.push(`📅 <b>Premiere date:</b> ${start.split("-").reverse().join(".")}`);
  lines.push(
    `🎟 <b>Status:</b> ${state}`,
    "",
    "🔄 I check every 10 minutes and update this message. When tickets go on sale, you’ll get a separate alert.",
    "",
    `🕐 Checked at ${now} (Tashkent)`,
    `🔗 ${BASE}/movies/${id}`,
  );
  return lines.join("\n");
}

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ parse_mode: "HTML", disable_web_page_preview: true, ...body }),
  });
  const d = await r.json().catch(() => ({}));
  if (!d.ok) console.error(`Telegram ${method} failed for ${body.chat_id}: ${d.description || r.status}`);
  return d;
}

const chatIds = (env) => env.TELEGRAM_CHAT_IDS.split(",").map((c) => c.trim()).filter(Boolean);

async function sendNew(env, chat_id, text) {
  const d = await tg(env, "sendMessage", { chat_id, text });
  return d.ok ? d.result.message_id : null;
}

// Keep one status message per chat, edited in place.
async function updateStatus(env, text) {
  for (const chat of chatIds(env)) {
    const idKey = `status:${chat}`;
    const failKey = `editfail:${chat}`;
    const msgId = await env.STATE.get(idKey);

    if (!msgId) { // first run for this chat: post the status message once
      const id = await sendNew(env, chat, text);
      if (id) await env.STATE.put(idKey, String(id));
      continue;
    }

    const d = await tg(env, "editMessageText", { chat_id: chat, message_id: Number(msgId), text });
    if (d.ok || /message is not modified/i.test(d.description || "")) {
      await env.STATE.delete(failKey);
      continue;
    }

    // Edit blocked: fresh message to the admin only, once per failure streak.
    if (chat === env.ADMIN_CHAT_ID) {
      const id = await sendNew(env, chat, text); // admin's own status: replace it
      if (id) await env.STATE.put(idKey, String(id));
    } else if (!(await env.STATE.get(failKey))) {
      await sendNew(env, env.ADMIN_CHAT_ID, `⚠️ Couldn't edit the status message in chat ${chat} (${esc(d.description || "unknown error")}).\n\n${text}`);
      await env.STATE.put(failKey, new Date().toISOString());
    }
  }
}

async function run(env) {
  const data = await load(env);
  console.log(`${data.movie.name}: ${data.sessions.length} bookable sessions`);
  await updateStatus(env, statusMessage(data));

  if (data.sessions.length && !(await env.STATE.get("notified"))) {
    const text = availableMessage(data);
    const results = await Promise.all(chatIds(env).map((c) => sendNew(env, c, text)));
    if (results.every(Boolean)) await env.STATE.put("notified", new Date().toISOString());
    else throw new Error("some alert sends failed; will retry next run");
    console.log("alert sent");
  }
}

export default {
  async scheduled(_event, env) {
    await run(env);
  },
};
