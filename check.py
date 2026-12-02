#!/usr/bin/env python3
"""Check whether a cinematica.uz movie has bookable sessions; notify Telegram.

Env:
  MOVIE_ID            movie id (default 1057)
  TELEGRAM_BOT_TOKEN  bot token from @BotFather
  TELEGRAM_CHAT_IDS   comma-separated chat ids (your user id, the group id)
  DRY_RUN=1           print the message instead of sending
  STATUS=1            always send a status/intro message (manual workflow)
Exit codes: 0 = not available yet, 10 = available + notified, 1 = error.
"""
import html, json, os, sys, urllib.request, urllib.parse
from collections import defaultdict

BASE = "https://cinematica.uz"
UA = {"User-Agent": "Mozilla/5.0 (cinema-watch)"}


def get(path):
    req = urllib.request.Request(BASE + path, headers=UA)
    with urllib.request.urlopen(req, timeout=30) as r:
        data = json.load(r)
    if data.get("result") != 0:
        raise RuntimeError(f"API error on {path}: {data.get('message')}")
    return data


def build_message(movie_id, movie, sessions):
    by_cinema = defaultdict(lambda: defaultdict(list))
    for s in sessions:
        by_cinema[s["cinema"]][s["date"]].append(s)
    lines = [f"🎬 <b>{html.escape(movie['name'])}</b> is now available to book!", ""]
    for cinema, days in by_cinema.items():
        lines.append(f"📍 <b>{html.escape(cinema)}</b>")
        for date in sorted(days, key=lambda d: tuple(reversed(d.split(".")))):
            times = sorted(x["time"] for x in days[date])
            lines.append(f"  {date}: {', '.join(times[:8])}" + (" …" if len(times) > 8 else ""))
    prices = sorted({int(float(s["price"])) for s in sessions if s.get("price")})
    if prices:
        lines += ["", f"💰 from {prices[0]:,} UZS".replace(",", " ")]
    lines += ["", f"🔗 {BASE}/movies/{movie_id}"]
    return "\n".join(lines)


def build_status(movie_id, movie, sessions):
    from datetime import datetime, timezone, timedelta
    now = datetime.now(timezone(timedelta(hours=5))).strftime("%d.%m.%Y %H:%M")
    if sessions:
        state = "✅ <b>Available!</b> Tickets are on sale right now."
    else:
        state = "⏳ <b>Not available yet.</b> Tickets aren't on sale."
    start = (movie.get("date_start") or "")[:10]
    lines = [
        "👋 <b>Hi! I'm the Cinematica Watch bot.</b>",
        "",
        "I keep an eye on cinematica.uz and message this chat the moment "
        "tickets for a movie go on sale, so nobody has to keep refreshing the site.",
        "",
        f"🎬 <b>Watching:</b> {html.escape(movie['name'])}",
    ]
    if start:
        y, m, d = start.split("-")
        lines.append(f"📅 <b>Premiere date:</b> {d}.{m}.{y}")
    lines += [
        f"🎟 <b>Status:</b> {state}",
        "",
        "🔄 I check every ~10 minutes. You'll get one alert when sessions appear, "
        "and then I stop.",
        "",
        f"🕐 Checked at {now} (Tashkent)",
        f"🔗 {BASE}/movies/{movie_id}",
    ]
    return "\n".join(lines)


def send(token, chat_id, text):
    body = urllib.parse.urlencode({
        "chat_id": chat_id, "text": text, "parse_mode": "HTML",
        "disable_web_page_preview": "true"}).encode()
    with urllib.request.urlopen(
            urllib.request.Request(f"https://api.telegram.org/bot{token}/sendMessage", body),
            timeout=30) as r:
        return json.load(r).get("ok")


def main():
    movie_id = os.environ.get("MOVIE_ID", "1057")
    movie = get(f"/api/v1/movies/{movie_id}")
    sessions = [s for s in get(f"/api/v1/repertory/movie/{movie_id}/grouped")["list"]
                if not s.get("is_disabled") and not s.get("disable_sales")]
    print(f"{movie['name']} (id {movie_id}): {len(sessions)} bookable sessions")
    status = bool(os.environ.get("STATUS"))
    if not sessions and not status:
        return 0

    text = build_status(movie_id, movie, sessions) if status else build_message(movie_id, movie, sessions)
    if os.environ.get("DRY_RUN"):
        print(text)
        return 0 if status else 10
    token = os.environ["TELEGRAM_BOT_TOKEN"]
    failed = []
    for chat in filter(None, (c.strip() for c in os.environ["TELEGRAM_CHAT_IDS"].split(","))):
        try:
            send(token, chat, text)
            print(f"sent to {chat}")
        except Exception as e:  # keep going so one bad chat doesn't block the others
            print(f"FAILED for {chat}: {e}", file=sys.stderr)
            failed.append(chat)
    if failed:
        return 1
    return 0 if status else 10


if __name__ == "__main__":
    sys.exit(main())
