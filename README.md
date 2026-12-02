# Tehnovi Secret Santa

Tiny self-hosted Secret Santa. One Node container, SQLite file, no npm dependencies.

- Everyone gets a private link (`/g/<token>`), no accounts.
- Each person sees only who they buy for, plus that person's wishlist.
- Each person edits their own wishlist, which only their gifter can read.
- Admin (`/admin`, password protected) adds names, sets budget/date, runs the draw.
  The admin API never returns pairings.

## Deploy on Coolify

1. Push this folder to a Git repo (GitHub/GitLab, private is fine).
2. Coolify: **New Resource → Application → your repo**, build pack **Dockerfile**, port **3000**.
3. **Environment variables**
   - `ADMIN_PASSWORD` = a long password (required, 8+ chars)
   - optional: `BUDGET` (default `30 EUR`), `EXCHANGE_DATE` (default `25 December`), `EVENT_TITLE`
4. **Persistent Storage**: add a volume mounted at `/data` (this holds the database).
5. Set your domain (HTTPS is on by default in Coolify) and Deploy.
6. Open `https://your-domain/admin`, log in, paste names, copy each person's link and send it to them privately.
7. When the list is final, press **Run the draw**.

## Notes

- Use **one** instance (SQLite). Back up the `/data` volume if you care about it.
- The admin sees links, so avoid opening other people's links. The "Seen match" column shows who revealed theirs, so peeking is detectable.
- Draw is a random single ring (A→B→C→…→A): nobody gets themselves, and everyone gives and receives exactly once. Minimum 3 people.
- Local test: `ADMIN_PASSWORD=changeme123 node server.js`, then open http://localhost:3000/admin
