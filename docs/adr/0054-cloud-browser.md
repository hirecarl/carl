# 0054: A cloud browser that members can watch and take over

- Status: Proposed
- Date: 2026-12-29
- Deciders: Maintainers
- Builds on: [0012](0012-approvals-and-security.md), [0018](0018-paid-before-use.md), [0031](0031-analysis-sandbox.md), [0038](0038-task-receipts.md), [0049](0049-closer-approvals.md)

## Context

Some requests need a website that has no connection and that a plain fetch can't use: it needs a click, a form or a sign-in. A browser reads untrusted pages, can act with a member's sign-in, and costs money while it is open.

## Decision

Carl uses **[Cloudflare Browser Run](https://developers.cloudflare.com/browser-run/)** through an optional `BROWSER` binding, and speaks the Chrome DevTools Protocol to it directly.

| | Browser Run | Chromium in Carl's sandbox |
|---|---|---|
| Price | [$0.09 an hour](https://developers.cloudflare.com/browser-run/pricing/) after 10 free hours a month. Above 10 browsers open at once, $2 for each extra one a month | About $0.074 an hour for `standard-1` |
| Watch and take over | [Live View](https://developers.cloudflare.com/browser-run/features/live-view/) is built in | Carl would build it, and members' keystrokes would pass through Carl |
| Image | Nothing to ship | Hundreds of MB more |
| Network | Outside Carl's containers | The sandbox, offline today, would need internet access |
| Plans | Workers Free (10 minutes a day) and Paid | Workers Paid |

The managed service fits. Its [limits](https://developers.cloudflare.com/browser-run/limits/) are far above what Carl allows. There is no Puppeteer dependency, because Carl needs about 25 protocol commands and must see each paused request.

### What Carl does alone and what a member decides

Code decides this, not the prompt.

- **Alone:** open an address if the task has read no outside content yet, or if the member's message holds that address or names that site's front page. Follow a link on the page with a plain `GET`, without running the link's scripts. Open menus and folded sections, while every request that isn't `GET`, `HEAD` or `OPTIONS` fails. Read, go back, take a screenshot.
- **After approval:** every other click, all typing, and any address or name that sounds like it changes something, such as "delete" or "log out". An unclear control counts as one that acts.
- **Never:** type into password, code or card fields or read their values, type a card number anywhere, upload, download, or solve a CAPTCHA.

The card shows the site and page, what Carl types, the button, where the form goes, the form's other fields, how many hidden fields it has, and the text around the button. Only the member who asked can decide, because the browser may hold their sign-in. Requests expire after 10 minutes, and "Always allow" is never offered.

The plan stays inside the page, in a script world that the site can't reach. On approval, one uninterrupted step compares the address, controls and form with the plan, types, compares again and clicks. If something differs, Carl does nothing, or leaves the fields filled and presses nothing, and says so. A restart loses the page, so an old approval can't act on a new one.

Page text is marked as untrusted, like other outside content, so later connected-tool calls follow the stricter rules of ADR 0012.

### Take-over

Carl posts a request with **Open the browser**, **Hand back to Carl** and **Close the browser**. The member can also press **Take control** in the private message that says a browser is open. Carl then hands over at its next step.

- Before the request is posted, the driver refuses to read, act or take screenshots. It also stops pausing the page's requests, except those to addresses that are private by their spelling, so passwords never reach Carl.
- A click makes a new Live View link for the member who asked, and Slack shows it in a modal only they see. New connections with it stop working after 60 seconds, the shortest time Cloudflare allows. Carl doesn't store or log the link, and the model never gets it. Watching is read-only, and control works only during a take-over.
- On hand-back, Carl opens the same address in a new tab and closes the member's tab. This ends the live view and drops anything typed but not submitted. From then on Carl hides the query part of addresses, which can hold sign-in tokens.
- After 10 minutes without a hand-back, Carl closes the browser and says so.

Cloudflare also has a [hand-off command](https://developers.cloudflare.com/browser-run/features/human-in-the-loop/). A Slack button is tied to a Slack member and uses the approval path that already survives restarts.

### Network

Only `https` on the usual port to public addresses. Carl pauses every request of the page, its frames and its workers, and each redirect, and checks it. Whole pages and frames must also resolve to public addresses only, through DNS over HTTPS, or Carl refuses them. Channels that can't be paused (WebSocket, WebTransport, WebRTC, shared and service workers) are removed from pages, and pop-ups are closed.

**What this can't block:**

- A name that resolves to a public address for Carl and a private one for the browser a moment later.
- Images, scripts and in-page requests to a name that resolves to a private address. Only pages and frames are resolved.
- During a take-over, anything not private by its spelling. The member's own requests then go out unchecked.
- A site that changes data on a plain `GET` with a harmless name.

The browser runs in Cloudflare's network, not in Carl's or the operator's, so a private address there isn't the operator's network. Cloudflare doesn't document which private addresses its browsers can reach.

### Limits and payment

One browser per task: 20 minutes, waits included, 40 steps, 25 pages and 3 screenshots. Two browsers at once per workspace. A task that opens a browser gets 5 more minutes and 40 more model steps.

Carl reserves 21 minutes ($0.0315) as server time before it asks for a browser, so the existing spend limits apply, and settles the seconds used before the receipt is made. The free hours aren't passed on. On a hosted workspace with its own model key, server time is included and a browser counts toward its daily number of server jobs.

The browser closes when the task ends, fails, is stopped or times out, and when a wait expires. A timer checks it every 20 seconds. After a restart the timer closes and settles what was left, and Cloudflare closes a browser that gets no command for 60 seconds. If Carl stops in the moment between Cloudflare starting a browser and Carl saving its ID, up to 60 seconds ($0.0015) are not charged to the workspace.

### Not offered

Runs from schedules, webhooks and other outside events never get the browser: no member is there to approve or take over. Each browser starts empty and its cookies end with it. There are no stored profiles and no recordings.

### Turning it on

No committed config has the binding, because a deploy could fail on an account without Browser Run. Without it, Carl says the browser is off and everything else works. The [self-host guide](../../apps/agent/README.md#let-carl-use-websites) and `.hosted.example.json` say how to add it.

## Consequences

- Sites that block bots, need pop-up windows or WebSockets, or ignore scripted clicks may not work. Browser Run always [identifies itself as a bot](https://developers.cloudflare.com/browser-run/faq/).
- Carl can't read frames from other sites, such as embedded payment forms. The member can use them during a take-over.
- Anyone who gets the live link in its 60 seconds can use it. Cloudflare has no way to revoke one, but closing the tab ends it.
- No database schema changes. Each thread stores one short record while a browser is open, and the workspace a list of open ones. If Carl is rolled back while a browser request waits, the older version can't read that request, and the member must ask again.
- Driver, page script and request checks were tested with real Chrome in local development. Live View, its read-only mode and billing on a Cloudflare account were not, because local development has no Live View.
