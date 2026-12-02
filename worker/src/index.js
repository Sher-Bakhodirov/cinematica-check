// Cloudflare Worker: watches a cinematica.uz movie and notifies Telegram.
//   cron (every 10 min) -> alert once when sessions appear
//   GET /status?key=STATUS_KEY -> send the "what I do + current status" message
//   GET /reset?key=STATUS_KEY  -> forget the sent alert (re-arm)
// Secrets: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_IDS (comma-separated), STATUS_KEY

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
    "🔄 I check every 10 minutes. You'll get one alert when sessions appear, and then I stop.",
    "",
    `🕐 Checked at ${now} (Tashkent)`,
    `🔗 ${BASE}/movies/${id}`,
  );
  return lines.join("\n");
}

async function broadcast(env, text) {
  const chats = env.TELEGRAM_CHAT_IDS.split(",").map((c) => c.trim()).filter(Boolean);
  const results = await Promise.all(chats.map(async (chat_id) => {
    const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id, text, parse_mode: "HTML", disable_web_page_preview: true }),
    });
    if (!r.ok) console.error(`Telegram failed for ${chat_id}: ${r.status} ${await r.text()}`);
    return r.ok;
  }));
  return results.filter(Boolean).length === chats.length;
}

async function check(env) {
  if (await env.STATE.get("notified")) return "already notified";
  const data = await load(env);
  console.log(`${data.movie.name}: ${data.sessions.length} bookable sessions`);
  if (!data.sessions.length) return "not available";
  if (await broadcast(env, availableMessage(data))) {
    await env.STATE.put("notified", new Date().toISOString());
    return "notified";
  }
  throw new Error("some Telegram sends failed; will retry next run");
}

export default {
  async scheduled(_event, env) {
    console.log(await check(env));
  },
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!env.STATUS_KEY || url.searchParams.get("key") !== env.STATUS_KEY) return new Response("Not found", { status: 404 });
    if (url.pathname === "/status") {
      const ok = await broadcast(env, statusMessage(await load(env)));
      return new Response(ok ? "status sent" : "some sends failed", { status: ok ? 200 : 502 });
    }
    if (url.pathname === "/reset") {
      await env.STATE.delete("notified");
      return new Response("re-armed");
    }
    return new Response("Not found", { status: 404 });
  },
};
