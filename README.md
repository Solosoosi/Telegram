# Telegram Channel Scraper → Excel

Collects messages (text and links) from Telegram channels you choose, filters them by keyword,
and saves them to an Excel report. It can collect **past messages (chat history)** and
**new incoming messages (live)** in the same run. The web app can also **compress many posts
into one AI summary** and send you a **report** in Telegram, when you ask or at set times.

There are two versions with the same features and the same Excel layout:

| | **Web app** (`web/`) | **Python script** (repository root) |
|---|---|---|
| How you use it | Open a website. Nothing to install | Run on your computer |
| Interface | Graphical, **Hebrew first** (English available) | Command line + `config.yaml` (English) |
| AI summary & reports in Telegram | Yes | No |
| Hosting | On your own computer (private), or GitHub Pages for testing | Your own machine |
| Good for | Everyday use, any device | Long unattended runs, automation |

---

# Web app

Two ways to open it:

- **On your computer (private, recommended):** double-click `start-web.bat` (Windows) or run
  `./start-web.sh` (macOS/Linux). See [Running it privately](#running-it-privately-on-your-computer).
- **Online for testing:** https://solosoosi.github.io/Telegram/ (once GitHub Pages is enabled,
  see below).

Add `#demo` to the address to try it with sample data, no login needed.

**Language:** the app opens in **Hebrew** (right-to-left). The **English** button in the top bar
switches language, and the choice is remembered. Excel files are written in the same language, and
Hebrew workbooks open right-to-left.

## How it works

The site is static: just HTML, CSS and JavaScript. When you log in, **your browser connects
directly to Telegram's servers** over an encrypted WebSocket using [GramJS](https://gram.js.org)
(the JavaScript version of Telethon). No server of ours ever sees your keys, your login or
your messages. The Excel file is created in your browser too.

## Using it

The app is built around one thing: **a report on your channels, whenever you want it.**

1. **Log in.** Enter your api_id and api_hash from <https://my.telegram.org> (*API development
   tools*) and your phone number, or click **Load credentials file** to use a `credentials.ini`
   file. The same file works with the Python version, and **Save as file** creates one.
   Then enter the code Telegram sends you, plus your 2-step-verification password if you have one.
2. **Channels** (side panel). Type `@username`, a `t.me` link or a channel ID, or click
   **Browse my channels** to pick from the channels and groups you've joined, including private ones.
3. **Keywords** (optional). With no keywords, the report covers every message. Add as many as you
   like, choose **Any** or **All**, and switch on case-sensitive, whole-words or
   search-inside-links matching if you need them. Hebrew keywords also match text with niqqud,
   any style of gershayim/geresh (`צה"ל` = `צה״ל` = `צה''ל`), and, with *whole words*, the prefixes
   ו ה ב כ ל מ ש (`ביטקוין` finds `והביטקוין` but not `ביטקוינים`).
   - **Leave out messages with:** words that drop a message even when it matches a keyword
     (handy against ads and promos).
   - **Skip forwarded messages:** keep only what the channels wrote themselves.
4. **The Report card** (the main screen; on a phone it comes first):
   - **Period:** *Since last report* (the default; the first report covers the last 24 hours),
     *24 hours*, *3 days*, *Week*, or *Other* to choose the dates.
   - **Style** (by topic, headlines only, timeline), **length** and **language**.
   - **Send to Telegram:** to your Saved Messages (the default) or a channel or group you can post
     in (type `@name`, a `t.me` link or an ID, or click **Choose**).
   - **More options:** a focus for the summary ("only the north"), AI on/off, and also downloading
     an Excel file.
   - Click **Make report**. The card shows each step (collecting, summarizing, sending) with a timer,
     and **Cancel** stops it. The finished report appears in the card, with **Copy**,
     **Export Excel** (all messages plus the summary) and **Send** again.
5. **The collected messages are folded away.** Click *Show the collected messages* under the report
   to see them. There you can search, filter by channel or time, sort, **Hide repeats** (the same
   post published again is shown once, marked *Also in: …*), select messages and **Summarize**
   just those, and **Export Excel** with **All**, the **Shown** or the **Selected** messages.

**Collect by hand (advanced)**, at the bottom of the side panel, is for browsing messages without
a report: choose *From* and *To*, then *History + Live*, *History* or *Live only*. With a *To* date
in the future the app keeps listening for new messages until then, and can show a **browser
notification** for new ones while the tab is in the background. Messages collected this way open
the messages panel.

Your channels, keywords and report options are remembered in your browser.

## AI summary

Turns many posts into one short digest. Duplicate reports of the same story from different
channels are merged, and each item links to its source messages.

1. Click the ✨ button in the top bar (**AI settings**) and choose which AI writes the summaries:
   - **Gemini (Google) · free.** Get a free key at <https://aistudio.google.com/apikey>
     (sign in with a Google account → **Create API key**; no credit card). Paste it, click
     **Check key**, then **Save**. The app picks the newest suitable Gemini model automatically,
     or you can choose one. The free tier has daily limits that are plenty for a few summaries a day.
   - **Claude (Anthropic) · paid.** Create a key in the Claude Console at
     <https://platform.claude.com/settings/keys>. API usage is billed by Anthropic, separately
     from a Claude.ai subscription. A typical summary costs a few cents; the app shows the actual cost
     after each one.
2. With a key, **Make report** writes an AI summary (without one, you get a basic digest: the
   latest messages per channel). Language Hebrew by default, English, or the language of the
   messages. The whole report is written in that one language, names included (in Hebrew:
   טסלה, not Tesla), so it reads cleanly right to left (or left to right). Every line is also sent
   with an invisible direction mark, so Telegram never flips a line that starts with a foreign name. To summarize only some messages, open the collected messages, tick them, and click
   **Summarize N selected**.
3. If the AI fails, the report still comes out as a basic digest that says why.
4. **Copy** it, **Send** it in Telegram, or click **Export Excel**: the summary is added as an
   *AI Summary* sheet.
5. **History** (in the Report card) keeps the last 20 reports and summaries on this device, so you can open them again. They are deleted when you log out,
   or with **Delete history**.

**While you wait** the card shows what is happening (sending, reading and thinking, writing) and
a timer. If the AI service is busy or its per-minute limit is reached, the app waits and **tries
again by itself** (up to 3 attempts) and shows the countdown. After 45 seconds without an answer it
says so and suggests how to make it faster; if nothing at all arrives for **3 minutes** it stops
and says so. **Cancel** stops at any time. If an error happens halfway, the part that arrived is
kept on screen.

**Speed** (in AI settings): *Fast* answers within seconds and suits most summaries; *Balanced*
(the default) and *Thorough* let the model think longer, for big or complicated batches.

Details: with Claude, summaries use Claude Opus 5.5 (`claude-opus-5-5`) with automatic
server-side fallback, so if the model declines a batch, a fallback model answers in the same request
(the app shows it when that happens). Very large selections are trimmed to the newest posts that
fit, and the app tells you how many were left out.

**Privacy:** when you summarize, the text of the chosen messages (with channel names, times and
links) is sent from your browser to the AI service you chose (`generativelanguage.googleapis.com`
for Gemini, `api.anthropic.com` for Claude). Nothing else is sent. **On Gemini's free tier Google
may use what you send to improve its products, and people may read it.** That is fine for public
news channels; for private groups prefer Claude or a paid Google account. Keys are stored like your
Telegram login: for this tab only, or encrypted on the device with "Remember me".

## Automatic report

In the side panel, under **Automatic report**, switch on *Make reports automatically* and choose:

- **Times:** up to 4 times a day (*+ Add a time*).
- **Days:** any days of the week (*Every day* / *Not on Saturday* are one click).
- A **browser notification** when the report is ready.

At each time the app makes a report with the settings of the Report card (style, length, language,
where to send it, AI, Excel), covering everything posted since the previous report. If sending
fails, the report is kept and shown in the app so you can send it by hand. The side panel shows
when the next report is due and opens the last one.

The report runs inside the open app, so keep the page open (a pinned tab works). If the computer
was off or the page was closed at report time, the report is made as soon as you open the app
again. It covers up to the last 3 days.

## Login security

- **Default:** your login lasts only for the current browser tab and is gone when you close it.
- **"Remember me on this device":** the login is saved on this device only, **encrypted with
  AES-256** using a passphrase you choose (PBKDF2 with 310,000 iterations). Next time you
  just enter the passphrase.
- **Log out** ends the Telegram session and deletes anything saved on the device (including
  the summary history and the last daily report). You can also end it from Telegram under
  *Settings → Devices*.
- The site uses a strict Content-Security-Policy. It can only run its own code and can only
  connect to Telegram's servers and, for AI summaries, to the AI service you chose
  (`generativelanguage.googleapis.com` or `api.anthropic.com`).
- Keep the page open while collecting: browsers pause background tabs, so live listening needs
  the tab to stay open. For collections that run for days, use the Python version.

## Running it privately on your computer

1. Install **Node.js** once from <https://nodejs.org> (choose the LTS version).
2. Double-click **`start-web.bat`** (Windows) or run **`./start-web.sh`** (macOS/Linux).
   The first start takes a minute to install. After that it opens your browser at
   **http://127.0.0.1:8765**.
3. Keep the window open while you use the app. Close it, or press Ctrl+C, to stop.

The app is served **only to this computer**. Other devices on your network can't open it, and
it doesn't depend on GitHub. It still connects to Telegram, because that's where the messages
come from. Always use the same address (`127.0.0.1:8765`): the browser keeps a remembered login
and your settings separately for each address, so the GitHub Pages site and the local app don't
share them.

## Turning off the public test site

When testing is done: GitHub → repository → **Settings → Pages** → **Unpublish site**
(or set Source to *None*), and disable the workflow under **Actions → "Web app - test &
deploy to GitHub Pages" → ⋯ → Disable workflow**. You can then also make the repository
private (**Settings → General → Danger Zone → Change visibility**). The local app keeps
working either way.

## Deploying to GitHub Pages for testing (one time)

1. On GitHub, open the repository → **Settings → Pages**.
2. Under **Build and deployment → Source**, choose **GitHub Actions**.
3. Run the workflow: **Actions → "Web app - test & deploy to GitHub Pages" → Run workflow**.
   Later pushes that change `web/` on the default branch redeploy automatically.

The workflow (`.github/workflows/pages.yml`) runs the tests, builds the site and publishes it.

## Developing the web app

```
cd web
npm install
npm start        # build + run privately at http://127.0.0.1:8765 (what start-web does)
npm run dev      # dev server with live reload
npm test         # unit tests
npm run build    # production build in web/dist
```

---

# Python script

## 1. One-time setup

**Requirements:** Python 3.9 or newer.

1. **Get your Telegram API keys.** Log in at <https://my.telegram.org> → *API development tools* →
   create an app (any name). Note the **api_id** and **api_hash**.
2. **Install and run:**
   - **Windows:** double-click `run.bat`
   - **macOS / Linux:** `./run.sh`

   On first launch these create a private Python environment and install the dependencies.
   (Manual alternative: `pip install -r requirements.txt` then `python scraper.py`.)
3. **Log in.** On the first run, a short wizard asks for your api_id, api_hash (hidden while you
   type) and phone number, and saves them to `credentials.ini`. Telegram then sends you a login
   code (and asks for your 2-step-verification password if you have one).
   **After that, the scraper logs in automatically. You never need to open the Python code.**

To change the saved account details later, run `python scraper.py --setup` (or `run.bat --setup`).

## 2. Choose channels and keywords: `config.yaml`

Open `config.yaml` in any text editor:

```yaml
channels:
  - "@somechannel"               # public username
  - "https://t.me/otherchannel"  # public link
  - "-1001234567890"             # private channel ID

keywords:          # leave empty ( keywords: [] ) to collect everything
  - bitcoin
  - ביטקוין

keyword_options:
  match: any             # any | all
  case_sensitive: false
  whole_word: false
  search_in_links: true

timezone: local          # or e.g. Asia/Jerusalem, UTC
output_folder: output
```

**Private channels:** you must already be a member. Run `python scraper.py --list-channels` to
see the channels and groups you've joined, with their IDs, and copy the ID into `config.yaml`.

## 3. Run it (choose the dates each time)

Run without dates and the scraper asks for them:

```
python scraper.py
  Start date: 2026-11-01
  End date   [Enter = today]: 2026-11-30
```

Or pass them on the command line:

| What you want | Command |
|---|---|
| History + live, Nov 1–30 | `python scraper.py --start 2026-11-01 --end 2026-11-30` |
| Only the last 7 days of history | `python scraper.py --start 7d --end now --mode history` |
| Only new messages from now until 18:00 | `python scraper.py --start now --end "2026-11-24 18:00" --mode live` |
| One-off different keywords/channels | `python scraper.py --start 3d --end now --keywords war ceasefire --channels @chan1 @chan2` |

**Date formats:** `YYYY-MM-DD`, `"YYYY-MM-DD HH:MM"`, `today`, `yesterday`, `now`, or how far
back: `30m`, `12h`, `7d`, `4w`. A date with no time covers the whole day (the start date
begins at 00:00 and the end date runs to 23:59:59). Times use the `timezone` set in `config.yaml`.

**Collection modes (`--mode`):**
- `both` (default): collects history from the start date, then keeps listening for new messages
  until the end date. If the end date has already passed, only history is collected.
- `history`: past messages only.
- `live`: new incoming messages only. Needs an end date in the future.

While listening live, the Excel file is updated every 30 seconds (configurable). Press **Ctrl+C**
at any time to stop; everything collected so far is saved.

Telegram delivers new messages instantly only for channels your account has **joined**. Other
channels are checked every 30 seconds (`live.poll_every_seconds` in `config.yaml`), so nothing
is missed either way.

## 4. The Excel report

Files are saved to `output/telegram_<start>_to_<end>_<run time>.xlsx` and contain:

| Sheet | Contents |
|---|---|
| **Summary** | Run settings (period, channels, keywords, method), channels not found, message count per channel |
| **All Messages** | Every collected message from all channels, sorted by time |
| **One sheet per channel** | The same rows, grouped by the channel they came from |

Columns: **Channel**, Channel Username, **Posted At** (in your time zone), Sender,
Forwarded From (original source of forwarded posts), **Text**, **Links** (inline links, hidden
links, link previews and URL buttons), **Matched Keywords**, **Message Link** (clickable direct link
to the message), **Source** (channel link), Message ID, Collected Via (History or Live).

Messages that contain only media and no text or caption are skipped, because the report
covers text and links only.

## Security

- Your credentials live only in `credentials.ini`, never in the source code. The file is created
  readable by your user account only, and it is listed in `.gitignore` so it can't be committed
  by accident.
- You can keep the file somewhere else: `python scraper.py --credentials D:\secure\tg.ini`
- Or skip the file entirely and use environment variables: `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`,
  `TELEGRAM_PHONE`. These take priority over the file.
- After the first login, Telegram's session is stored in `sessions/telegram_scraper.session`.
  **Treat this file like a password:** anyone who has it can use your account. It is also
  git-ignored. To revoke it, run `python scraper.py --logout`, or end the session in Telegram
  under *Settings → Devices*.
- Never share your api_hash or login code with anyone.

## Notes

- Telegram limits request rates. Waits of up to 5 minutes are handled automatically. A very
  long history in a busy channel can take a while; progress is printed every 500 messages.
- Use the tool in line with Telegram's Terms of Service and applicable privacy laws.

## Tests

```
pip install pytest
python -m pytest tests          # Python version
cd web && npm install && npm test   # web app
```
The tests use a simulated Telegram client, so they don't need an account or network access.
