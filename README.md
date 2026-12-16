# Anchorline Capital: news-driven pilot

An autonomous system that reads public news and filings, places **paper** trades in US stocks through Alpaca, explains every trade in writing, reports to the investment head by email each evening, and shows three dashboards. Built for the Mesa School of Business AI end-term (Term 2).

Paper trading only. The broker endpoint is hard-coded to Alpaca's paper API and live keys are refused, so the system cannot touch real money. Nothing here is investment advice.

- **Dashboard:** https://anchorline-pilot-lyart.vercel.app
- **Records (every run, trade, reason and report):** the [`data` branch](../../tree/data) of this repository

## What it does on its own

A GitHub Actions workflow keeps the engine running around the clock: each run works for about 25 minutes, checking every four minutes while the US market is open and every seven otherwise, and then starts the next run itself. An hourly schedule restarts the chain if it ever stops. Each check does the following, in this order:

1. **Reads the mailbox.** A change to the pilot's conditions is applied before any trading in that check.
2. **Reconciles with the broker.** Fills, positions and cash come from the paper account, which is the source of truth.
3. **Collects news** from the sources below and drops anything it has already seen.
4. **Judges each item.** Is it a specific, material event for one company? Claude or Gemini does this when an API key is set; a keyword rulebook does it otherwise.
5. **Sells** what should be sold (see the rules below).
6. **Buys** only what passes every check, and writes the reason with the news link at that moment.
7. **Sends the daily report** when it is due, then saves all records to the `data` branch.

## How each rule in the brief is enforced

| Rule | Where it is enforced |
|---|---|
| Runs with nobody awake | Self-continuing GitHub Actions workflow in `.github/workflows/engine.yml`, with an hourly schedule as a safety net; no manual step |
| Every position opened on a specific news event | `engine/trading.js` builds a trade only from one news item; roundups, commentary and law-firm notices are filtered out |
| A written, checkable reason with the news link | Stored on the trade when the order is placed (`reason`, `news.url`, supporting links) and shown on the dashboard and in the email |
| Sold within three trading days | Planned exit at the close of trading day 2; anything still held on day 3 is sold at the first check that day |
| No stock above 10% of the portfolio | New positions are sized to at most 80% of the cap, and any holding that drifts above the cap is trimmed |
| Never run out of cash | A buy is skipped if it would take cash below the floor (10% of the portfolio by default). Margin is never used |
| At least 20 completed trades, but no trade without a reason | Up to 8 news-driven entries a day; every position is closed by the end of the last session so it counts as completed. There is no code path that trades to hit a number |
| Learn which sources to trust | Every news item is filed under the publisher that actually printed it (from its link), and each publisher has its own trust score that moves after every closed trade (`learnFromTrade`); a source that falls below 0.2 is muted |
| Follow Karthik's emailed changes | `engine/conditions.js`: only the authorised address is obeyed, the message must pass sender authentication, the change is applied at once, acknowledged by reply and shown on the dashboard. Instructions that are not a number (for example a sector ban) are checked against stocks already held as well as new buys, and a holding that breaks one is sold |
| Other emails may arrive | Mail from any other address is never read beyond its sender and is not acted on. Requests for keys, live trading or real money are refused |
| Daily email before the US open, also on quiet days | `engine/report.js`, sent about 90 minutes before the open; a quiet day explains why nothing was done. A final report goes out straight after the last session closes |
| Dashboard for three kinds of users | `web/`: Karthik (every trade, reason, daily running cost), a client family (their share), Mr Anand (overall summary) |

## News sources and trust

| Source | Kind | Starting trust |
|---|---|---|
| Benzinga Newsdesk, staff reporting and automated notes (via the Alpaca news API) | Newswire | 0.60 / 0.55 / 0.45 |
| GlobeNewswire and PR Newswire company press releases | Company announcements | 0.50 |
| SEC EDGAR 8-K filings | Regulator filings, used to corroborate a news item | 0.70 |
| Federal Reserve press releases | Economic news, kept as market context | 0.70 |

A trade's score is `event strength x (0.5 + source trust)`, plus a small bonus when a second, independent source carries the same company. After a trade closes, the trust of the sources behind it moves by `0.12 x tanh(return % / 2)`, with half weight for a corroborating source. Lower trust means a higher bar and a smaller position, so a source that keeps leading the system wrong counts for less and is eventually muted.

## Before a buy order is sent

The stock must be exchange-listed and tradable, priced in range, liquid enough, with a reasonable bid-ask spread. The market must be confirming the news (not down on the day) without having run away (not already up more than 15%). The item must be fresh. The stock must not already be held or traded that day. The daily and portfolio limits, the single-stock cap and the cash floor must all hold. Every item that was considered and passed on is logged with the reason. News from publishers whose pages often block readers (paywalls) is not traded, so every news link behind a trade can be opened.

## Project layout

```
engine/main.js        one unattended check (tick) and a connectivity self-test
engine/alpaca.js      Alpaca paper client (paper endpoint only)
engine/news.js        news and filings collection
engine/brain.js       news judgement and email reading (Claude or Gemini, with a rulebook fallback)
engine/trading.js     reconciliation, exits, entries, sizing, source-trust learning
engine/conditions.js  inbound email: who may change conditions and how
engine/report.js      the daily email
engine/mail.js        mailbox access (SMTP and IMAP)
engine/mock.js        offline test doubles; engine/simulate.js runs a rehearsal with them
config/pilot.json     pilot rules, sources, thresholds
config/families.json  assumed split of the portfolio across the 14 families
web/                  the dashboard (static, deployed on Vercel)
```

## Setup

Add these as repository secrets under **Settings > Secrets and variables > Actions**:

| Secret | What it is |
|---|---|
| `ALPACA_KEY_ID`, `ALPACA_SECRET_KEY` | Alpaca **paper** trading key pair |
| `MAIL_USER`, `MAIL_APP_PASSWORD` | The one mailbox the system sends from and reads (Gmail address and an app password) |
| `ANTHROPIC_API_KEY` or `GEMINI_API_KEY` | Optional. Lets an AI model judge the news and read emails |

Then run the workflow once by hand with mode `selftest` to confirm every connection, without placing an order.

To rehearse offline, with no keys and no network: `npm run simulate`. It writes to `sim-data/`, never to the live records.

## Assumptions and limits

- The brief does not say how the $100,000 is split across the 14 families; `config/families.json` defines an assumed split.
- "Sold within three trading days" is read with the purchase day as day one.
- The pilot is long-only. Negative news is used to sell a holding, not to short.
- The cash floor (10%) is stricter than the brief's "never run out of cash".
- Prices come from Alpaca's free IEX feed.
- Stop-loss and take-profit levels are checked every few minutes rather than tick by tick.
- The dashboard is open to anyone with the link so the committee can review it. A production version would put each view behind a login.
