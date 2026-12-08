# InstaDMSweep

A Tampermonkey userscript for analyzing and unsending your own messages in an
Instagram conversation using its internal GraphQL API. Adapted from
[unInsta](https://github.com/dustfeather/uninsta); see `THIRD_PARTY_NOTICES.md`.

## Installation and updates

- Install the Tampermonkey browser extension.
- Allow user scripts in your browser: open `chrome://extensions` in Chrome or
  `edge://extensions` in Edge, click **Details** for Tampermonkey, and turn on
  **Allow user scripts**. If that option is unavailable, enable **Developer mode**
  on the extensions page instead. Firefox does not require this Chromium-specific step.
- Open Tampermonkey and click **Create a new script**.
- Copy the code from [instadmsweep.user.js](instadmsweep.user.js).
- Replace all the default code in the editor with the copied code and save.
- Open Instagram in your browser and open a conversation. Reload the page if it is already open.
- Click the trash icon next to the conversation information button to open InstaDMSweep.

See [Tampermonkey's permission instructions](https://www.tampermonkey.net/faq.php?locale=en&q=Q209)
if your browser prevents scripts from running.

To update, open the existing script in Tampermonkey, replace its code with the
latest version, save, and reload Instagram.

When upgrading from Uninstagram, replace the contents of the existing Tampermonkey
entry or disable that entry before installing InstaDMSweep. Keep only one copy active.

The icon inherits the color and dimensions of Instagram's toolbar buttons.
Reload after every installation or update so request observation starts early.
The interface, comments, diagnostics and documentation are in English. Toolbar
insertion uses SVG geometry and header structure instead of localized labels.
HTML profile pictures are matched through profile URLs. No localized selector
fallbacks are used; unsupported structures are not matched by their visible text.

## Usage

1. Choose **Simulation** to preview the operation without unsending anything.
   Otherwise, clicking **Start** asks for confirmation before processing begins.
   Canceling that confirmation sends no analysis or unsend requests.
2. All your messages in the starting conversation are targeted by default, newest
   first. Use **Options > Limit the number of messages to unsend** to set a maximum.
3. **Start** first counts all accessible pages, then processes the cached pages
   with a page-based progress bar. No second download is needed for this phase.
   Analysis displays the count, not the message cards.
4. Each accepted unsend request adds a card to **Unsend activity**, with the author,
   profile picture, date and content. The latest activity appears at the top.
5. Processing ends immediately after the final unsend request is accepted.
   There is no final verification or additional conversation read. The summary
   reports accepted requests. Instagram may require a reload to update its view.

**Stop** cancels waits and browser requests. An already transmitted request may
have completed on Instagram's servers, so run another analysis to check the state.
Changing conversations inside Instagram does not stop an active operation: all
requests remain bound to the starting conversation. Changing accounts, reloading
or closing the tab interrupts the script.

## Conversation identity and activity

The panel shows the current recipient's profile picture and username. Starting
an operation locks that identity until completion, even if another conversation
is opened. Group conversations use their title and group picture when available.

Scrolling through activity preserves the reading position when new cards arrive.
Scroll to the very top to resume automatic following. The most recent 100 cards
are retained by default; this limit is adjustable in Options.

Profile pictures prefer matching images already loaded by Instagram, using
profile links. API pictures are fallback URLs
when the HTML image is unavailable or fails to load. An
initial replaces missing pictures. Message images are left-aligned; multiple
images use a two- or three-column mosaic. Click an image to enlarge it, then use
Escape or the close button to dismiss it. Reel previews open their corresponding
Instagram reel in a new tab when the API provides a recognized reel URL.

Voice messages include an audio player with metadata preloading so the duration
can appear without starting playback. Audio is searched in message content,
attachments and `voice_media`. Media URLs must be available and recognized;
expired or inaccessible media is shown as unavailable.

## Simulation and options

The **Simulation** checkbox sits to the right of the progress heading. Simulation reads
real conversation data and reproduces the cards, timing and progress, but sends
no unsend mutations. It is disabled by default and cannot change during a run.

**Options** contains:

- An optional maximum message count; otherwise all your messages are targeted.
- Delay between counting pages: 0.5 seconds by default.
- Delay between unsends: 1.5 seconds by default.
- API request timeout: 30 seconds by default.
- Maximum retained activity cards: 100 by default.
- **Diagnostics**, with a selectable technical report.

Settings apply to the next operation, remain locked during processing, and reset
when the page reloads. A failed unsend is retried up to five times in total for
the same message. The entire operation stops after the fifth failure. Retry waits
increase and respect `Retry-After` when provided. Retry details are recorded only
in Diagnostics. A stop request or account change is never retried.

Drag the panel header to move it. Its position survives closing and reopening the
panel. Double-click the header to reset it, or focus it and use the arrow keys.
The panel has a fixed height capped by the available viewport. New message cards
scroll inside the activity list rather than increasing the panel height.

## Implementation and limitations

- Reads use `IGDMessageListOffMsysQuery`; unsends use
  `IGDMessageUnsendDialogOffMsysMutation` with the existing Instagram session.
- Conversation identifiers must be paired in the same API object. Detection
  reads page scripts and observes GraphQL/direct_v2 responses. A read-only GET
  request is a fallback. Web keys `thread_key` and `id` can be aliases only when
  paired API identifiers exist in the same object.
- Successful native read requests provide per-conversation templates containing
  the document ID, identifier and Relay options. Pagination reuses these templates
  with updated cursors. Templates stay in memory and never enter diagnostics.
  Opaque Relay identifiers and nested response roots are supported. Forward
  pagination stops on `has_next_page: false`, even when previous pages exist.
  A validated empty result completes normally; a rejected GraphQL request never
  counts as evidence that the conversation is empty.
  Initial requests may omit the `after` cursor, use FormData, or supply their
  operation name through a header. A validated template can be reused for another
  conversation on the same account only when its identifier namespace is known.
  Rebinding replaces the target identifier and validates the returned conversation;
  opaque Relay IDs and unknown aliases are never guessed for a different thread.
  Read document IDs are never updated independently of their required variables.
  Before a run, pending native response observations get up to two seconds to
  complete. The selected document, variables and response path are then copied
  into that operation so later navigation cannot replace its read schema.
- Only messages with a verified sender identity matching the signed-in user are
  eligible. Unrecognized formats interrupt processing rather than appearing empty.
- No message content or session credentials are written to disk, browser storage
  or third-party services. All processing state stays in memory.
- Diagnostics contain HTTP codes, field names and types, counters and retry
  outcomes. They exclude message text, identifiers, media URLs and credentials.
  The run section also records simulation mode, processing stage, target and
  accepted counts, attempts and completion state. Unsend diagnostics include the
  actual `direct_unsend_message` boolean when supplied, rather than only its type.
  HTTP 200 or an arbitrary data object is not sufficient to count a success.
- Internal Instagram APIs can change. Encryption or unsupported formats can
  prevent analysis. A network failure can occur after an unsend has completed;
  the next attempt may therefore target an already removed message.
- Completion reports accepted unsend requests without independently checking
  message absence or erasure from Meta's internal systems.

Live Instagram compatibility still needs browser verification. Local automated
checks use simulated responses and do not connect to an account or remove messages.

## Development

Node.js 22+ and npm. No dependencies or build step are required:

```sh
npm run check
npm test
```

The local repository uses `main`. Further commits are made by the user.

## License

GPL-3.0-only. See `LICENSE` and `THIRD_PARTY_NOTICES.md`.
