# Calendar call reminders (Telegram / WhatsApp)

Reads a Google Calendar through its private iCal link and sends:
- a morning overview of tomorrow's calls (default 9:00 AM in your timezone);
- a reminder 1 day and 1 hour before every timed event.

It runs from cron every 5 minutes (it was hosted on Namecheap shared hosting).

## Setup
1. `npm install`
2. Copy `config.example.json` to `config.json` and fill in your iCal link, timezone, Telegram bot token and chat ID
   (and/or the WhatsApp CallMeBot key).
3. `node src/calendar-bot.mjs --test` sends one test message; `--dry-run` prints without sending; `--upcoming` lists
   the calls it can see.
4. `npm run build` bundles it into one file (`dist/calendar-bot.mjs`) for hosting; `npm test` runs the tests.

---
MIT licence (see `LICENSE`); bundled third-party libraries keep their own licences.
