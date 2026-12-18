# Mobile Prototype Agent Guide

## Prototype Instructions

In ChatGPT Work Mode, run `sites-preview start "$PWD"`, open `http://terminal.local:4173/` in the cloud browser, and verify the rendered app and its primary interactions. Keep that preview open and tell the user to inspect it in the cloud browser; do not present the local URL as a user-facing chat link. In Codex Desktop, run the local server yourself, open the preview in the in-app browser, and provide the clickable local URL. Do not deploy to Sites unless the user explicitly asks to share, publish, or deploy. Do not give the user server-start instructions when you can run it.

### Product-specific direction

- Backpack-sheet batches must stay below Resend's 10 requests/second burst limit. `sendResendEmailWithRetry` spaces scheduled sends by at least 125ms and retries HTTP 429 responses (honoring `Retry-After`) with the same idempotency key; do not replace this with an unpaced recipient loop.
- Prioritize operational clarity over visual novelty.
- Use the selected "Next Action First" mobile concept as the visual target.
- A driver confirmation request must dominate the home screen until explicitly resolved.
- Offered, tentative, confirmed, and uncovered states must never be visually interchangeable.
- Build the Saturday household check-in, Sunday driver confirmation, weekly roster, and coordinator coverage recovery as the core interactive prototype flows.
- Chat (5th tab) is parent-to-parent messaging: 1:1 DMs, custom group threads, and one all-parents "Everyone" thread per group. `src/ChatScreens.tsx` + `src/chat.css` own the chat UI (the sanctioned exception to "all app UI in Prototype.tsx" — recorded here per the plan decision). The thread screen renders as a `chat-thread-layer` sibling above the tab MobileScroll (header + composer overlay `mobile-page`, which is absolutely positioned `inset:0` by the runtime); the inbox is normal tab content. Composer must use `KeyboardTextarea` + `useKeyboardInsets().bottomInset`; back navigation calls `keyboard.hide()` before popping. Composer keyboard behavior is a product decision: **Enter sends, Shift+Enter forces a newline** (guarded by `isComposing` so IME confirmation never sends); the textarea auto-grows to 96px and resets when the draft clears.
- **Every text-entry control must render at `font-size: 16px` or larger** — the iOS no-auto-zoom threshold. Anything smaller makes iPhone Safari zoom the whole page on focus and KEEP that zoom after the keyboard closes, so the app appears "rendering too wide" with the right side clipped off-screen (a production iPhone report on the composer, which was 14px). `maximum-scale=1` in the viewport meta is deliberately NOT used — it's an accessibility anti-pattern and iOS ignores `user-scalable=no`. The contract test in `tests/chat.test.mjs` enforces the threshold across `chat.css` and `prototype.css`.
- Chat CSS composes with prototype.css classes (`.subpage-header`, `.icon-button`, `.primary-button`), so colliding rules MUST win by specificity, never by CSS load order — chat.css and prototype.css load order is not guaranteed. `.subpage-header.chat-thread-header` exists because prototype's `.subpage-header { grid-template-columns: 36px 1fr }` and `.subpage-header h1 { font-size: 34px }` otherwise wrap the mute bell onto a second row over the message list (a production-reported overlap). Also: pseudo-elements (`::after`) don't render on SVG elements — decorative overlays (like the mute slash) must live on an HTML wrapper span, and the mute state surfaces a pinned "Muted" flag in the thread subtitle so the toggle is visibly doing something.
- Crewmate AI is the in-chat coordinator agent (M2, ships disabled): it reads every thread as a visible participant (sender_kind='agent', sender_name='Crewmate AI'), answers schedule questions, and posts structured `chat_proposals` (cancel_ride / switch_slot / swap_drive / coverage_fill) rendered as cards. The LLM never mutates the schedule directly — `confirm_chat_proposal` executes the existing invariant-enforcing RPCs transactionally after the required parent confirms (button tap or detected in-thread consent). Nothing changes unless a parent says OK. **Scope decision (Sep 9, 2026): Crewmate manages custom drives too** — offering, joining, changing, and cancelling custom drives flow through the same consent-gated proposal machinery as regular drives; M2 adds the corresponding proposal kinds and `confirm_chat_proposal` branches calling the custom-drive RPCs.
- Ad hoc custom drives: any parent with a vehicle can offer a one-off drive at an arbitrary time (e.g. a 4:50 PM pickup) and take other kids along. Custom drives are `trips` rows with `slot='custom'`, created against the **week's published schedule_version** (any time after the Sunday 7 PM publish), so they appear in every live roster read. **Offers require the published schedule (decision 2026-09-26/27, migrations 202609270001/2 — reverting the Sep 13 `202609130001` any-juncture relaxation for offers): the RPC raises "The schedule for that week is not published yet" pre-publish, no placeholder draft is ever seeded, and the Home offer button renders visible-but-disabled with an explainer until publish.** Join/leave/cancel keep the published→latest-draft resolution (legacy pre-publish drives stay manageable). **Custom-seat coverage invariant (decision 2026-09-27, same family as the 2026-09-13 pm_early↔pm_late dedup): a child seated on a custom drive is COVERED for every standard trip of the same date+direction, for both specific and either preferences. The client's three coverage computations (`getUncoveredChildren`, draft loader, published loader), the scheduler (full + surgical regen filter out custom-covered riders; same-time custom drivers are excluded from standard-trip selection), `volunteer_for_uncovered_trip` + `manually_assign_driver` (sweeps skip custom-covered children), and send-push's uncovered/admin-escalation branches all compute it; nothing mutates `ride_requests`, so leave/cancel restores the need. `offer`/`join` reject a child already on ANOTHER extra drive that same date+direction; a child may join while seated on a standard trip only via the client's "Cancel the other ride / Keep both" overlap prompt.** Multiple custom drives per day are allowed — the old unique(week_id, service_date, slot) became a partial unique index covering standard slots only. Four security-definer RPCs (202609100002, following the volunteer-RPC invariants — auth/membership/future-trip guards, vehicle auto-selection mirroring `resolveDriverVehicle`, capacity enforcement, audit): `offer_custom_drive(group_id, service_date, direction, meeting_time, child_ids[])` creates the trip + a confirmed driver assignment with the caller's own children as initial riders; `join_custom_drive(trip_id, child_ids[])` is first-come-first-served up to remaining capacity; `leave_custom_drive(trip_id, child_id)`; `cancel_custom_drive(trip_id)` (driver-initiated, returns rider ids for notification). The scheduler EXCLUDES custom drives from optimization and carries them over intact on regeneration (generate-schedule). Reminders include custom drives (cron widened, 202609100003). send-push has `custom_drive_offered` / `custom_drive_joined` / `custom_drive_left` / `custom_drive_cancelled` notification types. Contract tests: `tests/custom-drives.test.mjs`; E2E: `tests/custom-drive.spec.ts`.
- Coordinator oversight: while `groups.coordinator_chat_access` is true, coordinators read and post in ALL group threads (RLS via `can_read_chat_thread`). This near-term flag exists to be flipped off once Crewmate AI has earned trust — coordinators then see only threads they participate in. Do not remove the flag.
- Chat disclosure: every thread creation posts a system note that Crewmate AI will be in the conversation and that nothing changes without a parent's OK. Do not remove the disclosure.
- **Crewmate AI Phase 1 (Q&A-only) is built and ships disabled** (spec: `CREWMATE_REQUIREMENTS.md` at the repo root — read §5/§13 before touching Crewmate). Everything is gated on `groups.crewmate_enabled` (default false, migration `202609140001`): the `notify_chat_agent` trigger (parent messages only) POSTs via pg_net to the `chat-agent` Edge Function (fail-soft vault pattern), which claims a `crewmate_runs` row (`claim_crewmate_run`, one-running-per-thread partial unique index + 90s stale reaping = per-thread coalescing), checks the monthly token budget, triages with a fast model (private `kind='agent'` threads skip triage — always respond), answers via a tool-calling planner (structured read tools + the SELECT-only `crewmate_readonly_query` RPC), and posts ONE agent message. Phase 1 hard boundary: the function's only writes are agent `chat_messages` and `crewmate_runs` — contract-tested (`tests/crewmate.test.mjs`); never add proposal/schedule-table writes to it without updating the requirements doc first. The `crewmate_readonly` role (nologin) + RLS policies scope the SQL tool to one group via the transaction-local `app.crewmate_group` GUC; children is column-granted (no kid phone/photo); profiles/chat tables are not granted at all. The LLM stack: Vercel AI SDK (`ai@7` + `@ai-sdk/openai-compatible` + `zod`) against Together.ai; model IDs are `CREWMATE_TRIAGE_MODEL`/`CREWMATE_PLANNER_MODEL` secrets (defaults Gemma 4 31B IT / DeepSeek V4 Flash), qualified by the eval gate (`npm run eval:crewmate` triage mode; `npm run eval:crewmate:e2e` full staging pipeline) BEFORE a group's flag turns on. Private Crewmate threads: `chat_threads.kind='agent'`, one per parent per group (`ensure_agent_thread` RPC + pinned row in the new-conversation sheet, pinned above Everyone in the inbox). Agent replies push ONLY in agent threads — send-push's `chat_message` branch accepts `sender_kind='agent'` messages there (and only there); everywhere else agent messages arrive silently via Realtime. @Crewmate mentions (202609150001): the one sanctioned null-profile mention form — `{profile_id: null, label: '@Crewmate', span-exact}` — validates in `validate_chat_mentions`; any other null label rejects. The composer pins 'Crewmate AI' in the @-picker for every thread kind except the agent's own private thread. A tagged message is an explicit invocation: chat-agent skips the Jev gate (always responds, friendly one-liner for casual tags). **Jev gate calibration — cards-only in untagged shared threads (decisions 2026-09-29/30: engage only when Crewmate proposes a card or confirms one; silence and zero planner tokens otherwise): five categories (question/action/consent/status/chatter). `status` is the statements-of-fact bucket (ETAs, "I'm in the grey BMW today") that used to be force-filed into `action`. In untagged Everyone/group messages only confident actions (`messageConfidence >= 0.5` — "Almost there!" classified action at 0.24 and Crewmate posted prose, production incident 2026-09-30) and consents pass the gate; questions are answered when tagged or in Crewmate's private thread, never untagged. Structural guarantee: an untagged gate-pass in Everyone/group that produces NO CARD posts NOTHING (`no_card_shared_thread`; genuine action gaps still log `action_deferred` for Phase 3). Parent-to-parent DMs (`kind='dm'`) engage for pending-card consent detection ONLY. The planner may also reply `[SILENT]` to post nothing. Gate-criteria changes are qualified by `npm run eval:crewmate -- --mode jev-gate` (the deployed gate; `triage` mode is the legacy Together prompt) — extend `TRIAGE_SAMPLES` with production-derived statements when recalibrating.** Consumers are null-safe by construction (chatRecipients set membership, push title comparisons, span-based <mark> rendering). Crewmate tests: `node --test tests/crewmate.test.mjs` (contracts), the "Crewmate:" block at the end of `tests/integration.test.mjs` (agent threads, claim coalescing, readonly RPC scoping/denylist, flag gate + missing-API-key fail-soft — the function test is local-only), `tests/crewmate.spec.ts` (E2E: pinned entry, disclosure, private-thread invisibility). Enablement runbook (staging first): `docs/crewmate-runbook.md`.
- **Crewmate AI Phase 2 (proposal engine) is built and verified locally, NOT yet on staging** (migrations `202609140002` catalog + `202609140003` proposals/consent/admin tier). The agent now CREATES pending `chat_proposals` cards via a fenced ```crewmate block in the planner reply (validated against a zod catalog; required confirmers resolved from DB facts, never model output); execution stays in Postgres (`execute_chat_proposal` → the catalog RPCs). Dual consent: swap_drive creates two linked cards, first confirm parks, second executes both, and only in threads both drivers can see; **each card is anchored to its own agent message (`proposal_id` — cards render message-attached, and the asker's reply carries only the asker's card, so the second driver's card gets a dedicated message or it is invisible; production incident 2026-09-29), and swaps dedupe: a re-ask supersedes live pairs for the same two drives at creation (chat-agent) and the executor auto-declines any other live swap proposal for the same assignments (either order) once one executes (`202609290001`) — a late confirm on a stale pair would swap the drives BACK.** In-thread "yes": `confirm_chat_proposal_via_consent` (service-only, evidence-checked, runs the chain with the confirmer's JWT claims). Coordinator `admin_sql`: the DML executor is a definer function OWNED BY the `crewmate_admin` role (confinement by ownership — SET ROLE is illegal in definer frames, and postgres can't grant `auth` schema usage so the actor is passed as a parameter); single statement, table allowlist, group-scoped RLS with-check, RETURNING capture, before/after audit. Contract tests in `tests/crewmate.test.mjs` (Phase 2 block); integration "Crewmate 2:" tests cover range cancels, dual consent, admin confinement + group scoping, consent evidence. **Notification parity (2026-09-30): when a proposal EXECUTES, `execute_chat_proposal` collects a per-kind notification batch and POSTs each to send-push via the vault pg_net pattern (fail-soft, audited as `proposal_fanout` with the exact batch; parked swaps return before the fan-out, `executed_at` belts re-runs).** Matrix: cancel_ride/range → `rider_cancelled` (range snapshots affected assignments BEFORE the cancel loop deletes rider rows); place_child/add_ride → `rider_added` (new: the driver whose car gained the child — production incident: a place_child executed in a private thread and the driver was never told); switch_slot → `rider_switched_old/new`; decline_drive → `declined`; volunteer_drive → `volunteered` (uncovered volunteering captures the NEW assignment row); custom kinds → `custom_drive_*`; swap_drive → `drive_swapped` (new: both drivers). Deferred by design: adjust_times, cancel_trip, change_vehicle; admin_sql never. **Cards whose required confirmer is NOT the asker get a targeted `proposal_created` push from chat-agent (trigger-only, push-only, deep-links `#thread=`)** — the second swap driver previously never knew a card was waiting.
- **Trusted-group placement delegation (2026-10-12, custom-drive correction 2026-10-16):** `place_child` and bulk `place_children` are the narrow exception to child-household confirmation. Any active parent may request an existing rider's move into an existing standard car and confirm that one card; a multi-child move into the same car is atomic. For a custom drive, any active parent may also coordinate an open seat for another household's child even when that child has no prior ride-request row; the placement removes the child's other assignment for the same date + direction so it is a move rather than a silent double booking. The private proposal executor re-checks active group membership, future trip, current vehicle capacity, same-group children, and standard-trip ride need/afternoon dedup. It notifies the affected child's household plus old/new drivers and audits the requester. Cancellations, standard-trip new ride requests, driver commitments, vehicle changes, and swaps keep their ownership/dual-consent rules. Migrations: `202610120001_relax_crewmate_placement_consent.sql`, `202610160001_allow_delegated_custom_drive_placement.sql`.
- **Cross-slot card routing (2026-11-10):** a child already seated on `pm_early` who moves to `pm_late` (or vice versa) must use `switch_slot` with the **current** car's `driver_assignment_id`, never the target car's ID and never `place_child`. The switch executor starts from the current assignment and chooses an open car on the sibling trip. The planner prompt states this explicitly, and chat-agent normalizes a mistaken single-child `place_child` block to `switch_slot` from live assignment facts before resolving consent or inserting the card. This preserves child-household confirmation and lets the existing switch executor remove the old seat, add the sibling-trip seat, audit, and notify both drivers.
- **Crewmate driver reassignment + planner recovery (2026-10-22):** `reassign_driver` exposes the existing guarded drive-transfer semantics to Crewmate in either direction. If the replacement parent offers to take the drive, the current driver confirms; if the current driver asks a replacement, the replacement confirms. Execution moves every rider atomically, releases the old assignment, selects an eligible replacement vehicle with enough seats, reuses the accepted-reassignment notification pipeline, and audits requester + confirmer. The agent retries transient planner failures once with compact context (optional `CREWMATE_PLANNER_FALLBACK_MODEL`), records failed-attempt metadata, skips consent-like chatter when no pending card exists, and dispatches the newest successor message after a coalesced run finishes or fails instead of losing it. Migration: `202610220001_crewmate_driver_reassignment.sql`.
- The Chat tab's unread badge is an app-level concern in Prototype.tsx, not the inbox's: a count refresh (`refreshChatUnread`, muted threads excluded) runs when identity resolves — so the badge is present at sign-in before the tab is ever opened — and a nav-level realtime channel (`chat-threads-nav:<group_id>`, RLS-enforced delivery, ~1.5s debounce for bursts) re-counts on message activity from any tab. Thread opens re-sync via `handleChatThreadOpened`. Count source is `list_chat_threads`; swap to a dedicated count RPC only if scale warrants it.
- Chat notifications are push-only (no email): the `chat_messages` AFTER INSERT trigger POSTs to send-push via pg_net (fail-soft vault pattern); the `chat_message` branch skips the sender, muted participants (`notifications_muted`), and non-active members, and deep-links to `/#thread=<id>` (the SPA parses it on load and opens the thread). One notification per thread (`tag: chat-<thread_id>` replaces).
- **App icon badge (iOS home-screen web apps + desktop Chrome):** the `chat_message` push payload carries the recipient's TOTAL unread via `count_unread_chat(target_profile_id)` (mirrors the in-app badge: muted threads excluded, read cursors respected, active membership required — migration `202609090001`). The service worker calls `navigator.setAppBadge(payload.badge)` on push; the app re-syncs it via `syncAppIconBadge` on every `refreshChatUnread` and clears it on sign-out. All paths feature-detect and fail soft (Android and in-browser are no-ops).
- **Service-worker takeover must not reload the app:** keep push registration and network-first navigation without a `controllerchange` reload or a forced startup update check. For chat deep links, keep the captured `#thread=` id in sessionStorage (`consumeChatDeepLink`) until the thread opens, so a manual refresh during sign-in preserves the destination.
- The Admin tab (formerly Status) is coordinator-only and acts as a triage board: "Needs your attention" (uncovered trips, declined drives, not-started households) → "On track" summary → "The week" (trip demand + household responses) → "Overrides" (de-emphasized generate/publish with automation copy).
- Schedule generation and publication are automated via pg_cron: Saturday is check-in collection only (reminders at 9 AM, 6 PM, and 11 PM Pacific; deadline Sat 11:59 PM — no draft generation on Saturday). Sunday 7 AM Pacific generates the draft with all check-ins (`generate-schedule-sunday-morning`), confirmation reminders go out Sun 8 AM and 5 PM (deadline 7 PM), and Sunday 7 PM Pacific auto-publishes the draft as-is with unconfirmed drivers left tentative (`auto-publish-sunday`). The coordinator's manual generate/publish buttons are overrides, not required steps.
- **School-break weeks (2026-12-18):** Next Week displays an upcoming zero-trip week with no check-in required and keeps Earlier/Later navigation. Home, This Week, and Admin also recognize zero-trip weeks. The generation and publication jobs only target the immediately upcoming Monday with trips, even across consecutive breaks. Check-in reminders skip zero-trip weeks, and auto-publication waits for the confirmation deadline and requires a completed draft generated after check-in closes (`schedule_generated` audit event). The morning job runs at 14:00 UTC (6 AM PST / 7 AM PDT).
- The admin can manually assign any active member with a vehicle to an uncovered trip via the `manually_assign_driver` RPC, regardless of the driver's stated availability.
- Either-preference children covered on one standard afternoon trip are never double-placed on the sibling (pm_early <-> pm_late): `volunteer_for_uncovered_trip` and `manually_assign_driver` carry the same cross-trip dedup the scheduler, surgical mode, and the client's uncovered alerts have (production incident 2026-09-13 — an Either child seated on 4:20 was re-placed on 5:15 by a pm_late volunteer).
- Multi-vehicle households: households may have several active vehicles, each tagged with its primary driver via `vehicles.default_driver_id`. There is no car picker at check-in — `resolveDriverVehicle` (carpool-repository, mirrored in the volunteer RPCs' SQL) resolves "your car" automatically: the vehicle tagged to the parent, else the household's single active vehicle, else the smallest-capacity one (never overstates a car). The Account screen lists vehicles with add/edit/remove and a "Who drives this car?" tag for multi-car households. The scheduler was already per-driver (it reads each parent's `driver_availability.vehicle_id`), so no scheduler changes were needed. The shared-car rule stands: at most one driver per household per trip.
- Today emphasis: the This Week tab and Home screen treat the current pilot-timezone date as "today" only when the displayed week contains it. Today's day card gets a teal tint + left accent bar + a bold `TODAY` chip; today's legs read `TODAY · Tuesday Morning` (full weekday). Home flips its hero to `TODAY` / "You're driving today" when the user has a drive today, and today's rows sort to the top with a chip + accent. Other days stay muted. The day-name + today treatment is intentionally scoped to This Week and Home — Review, Drive-detail, and alert screens still use the short `tripLabel`.
- Parent photos: parents upload their own avatar via the `parent-avatars` Storage bucket (RLS keyed on `auth.uid()`), surfaced through `repository.uploadParentAvatar` + `updateCurrentProfile({avatarUrl})`. Home shows a dismissible "Add your photo" nudge when `profile.avatar_url` is null. Google OAuth still seeds the avatar on signup; manual upload overrides it. The `child-photos` bucket remains for child photos (RLS keyed on household membership).
- Kid phone numbers: `children.phone` (text, nullable) is an optional direct-contact number provided by the parent in the Account screen. Providing the number is the opt-in — there is no `share_phone` toggle because visibility is drive-scoped, not group-wide: the number surfaces only as a "Call {first_name}" `tel:` link on the `DriveDetailScreen` child card, visible to the driver assigned to that drive. No directory surface for kid phones.
- Home drive rows are clickable: `AssignmentRow` accepts an optional `onClick` that opens `DriveDetailScreen` via `setDriveDetailId`. The `findDriveDetail` render branch falls back to `homeSchedule` when `publishedSchedule` is null so draft-schedule drives are also openable from Home. Reacceptable (declined/expired) and Review-screen rows are intentionally NOT clickable (they aren't in any schedule's rosters, so the lookup would return null).
- Tap-to-enlarge photos: parent avatars and child photos are tappable to open a near-fullscreen `BottomSheet` lightbox (`snap={0.85}`) via the reusable `PhotoButton` component. Each instance manages its own open state. Placeholder icons (no photo) stay non-interactive. The AppHeader avatar (top-right) remains a navigation button that opens Account — it is NOT a photo viewer. Applied to Account (parent + child), Directory, and Drive detail; not to Review or alert screens.

Before planning or implementing any mobile-app change, read this `AGENTS.md` in full. It is the source of truth for the template's runtime and component guidance.

Before making substantial visual changes, use the Product Design plugin's `get-context` skill when the visual source is unclear or no longer matches the current goal. When the user gives durable prototype-specific design feedback, preferences, or decisions, record them in `AGENTS.md`.

When implementing from a selected generated mock, treat that image as the source of truth for layout, component anatomy, density, spacing, color, typography, visible content, and hierarchy.

## Editing Boundary

- Build app-specific UI in `src/Prototype.tsx` and `src/prototype.css`.
- Treat `src/App.tsx`, `src/main.tsx`, `src/styles.css`, `src/mobile/`, `public/assets/iphone/`, `public/assets/android/`, `public/assets/status/`, `vite.config.ts`, `worker/index.js`, and `scripts/prepare-sites-build.mjs` as protected runtime files. Do not edit, replace, remove, or recreate them unless the user explicitly asks to change the mobile runtime itself. For an explicit runtime change, update the affected lock hashes only after verifying the new runtime behavior.
- Run `npm run check:runtime` before preview or handoff. If it fails, restore the protected runtime instead of weakening or bypassing the check.
- `npm run build` preserves the mobile runtime and prepares the static Cloudflare Worker output required by Sites. Before a Sites handoff, confirm `dist/client/index.html`, `dist/server/index.js`, `dist/.openai/hosting.json`, and source `.openai/hosting.json` exist, then run `npm run test:sites`. Do not replace this project with a Vinext starter.

## Runtime Contract

- Preserve the mobile device runtime unless the user's task explicitly asks otherwise. Do not replace it with a standalone page. Visual fidelity applies to app-owned content inside the device screen, not to template-owned device chrome.
- Keep `App` composed around `PhoneFrame` -> `KeyboardProvider`, with `StatusBar`, app content, `HomeIndicator`, and `KeyboardDock` mounted inside the phone frame. `StatusBar` and the iOS home indicator are overlaid device chrome. When the Android keyboard is closed, the app viewport reserves the protected navigation-bar region instead of painting behind it. When the Android keyboard is open, preserve the current full-screen keyboard layout: its asset includes the IME navigation strip and the separate black navigation bar is hidden. iOS screens continue to paint behind the home-indicator area and own their safe-area content padding.
- Preserve the `iPhone` / `Pixel 10` device picker and both calibrated device presets. The Pixel screen is `427 x 952`; its `32 x 32` camera circle and `public/assets/android/navigation-bar.svg` bottom navigation bar are protected device chrome, not app content.
- Preserve the device picker's intentionally lightweight Codex styling in the top-right corner: its trigger wrapper is borderless and transparent, its trigger sizes to content, and its right-aligned menu uses the compact 3px inset plus the specified hairline and elevation shadow layers. Keep the prototype root and default app screen white.
- Preserve `StatusBar` as live device chrome, including its platform-specific typography, source status-icon assets, and spacing. Pixel 10 uses Roboto, Android indicators, and 32px top, left, and right padding. iPhone uses its iOS indicators, system typography, and calibrated spacing. Do not hardcode screenshot times like `9:41` into the status bar, replace its real-time clock, or move status bar content into app markup unless the user explicitly asks for a fixed/mock device time.
- `PhoneFrame` owns the calibrated device frame, screen portal, device picker, camera cutout, and custom cursor. Keep device assets in `public/assets/iphone/` and `public/assets/android/`; if an asset fails to load, repair the asset path or restore the asset instead of removing the frame, keyboard, or image render.
- Use `MobileScroll` directly for simple single-screen prototypes. Use `FlowStack` for conventional multi-screen flows whose routes can own their fixed header and footer; when using it, define each route as a `FlowScreen`: `{ id, header?, headerHeight?, footer?, footerHeight?, render }`, and use `flow.push(screen)`, `flow.pop()`, and `flow.replace(screen)` from `FlowStack` render callbacks or `useFlow()` instead of introducing another router.
- Use `Carousel` for a carousel, horizontal rail, swipeable cards, image or media strip, horizontally scrollable cards, chip rail, or other horizontal collection.
- For a layered app shell—such as a persistent composer, independently presented sheet, pushed/peek sidebar, or app-wide transition—compose directly in `Prototype.tsx` rather than forcing it through `FlowStack`. Keep app-owned fixed chrome as sibling layers outside `MobileScroll`.
- When using `FlowScreen`, put route-owned fixed headers or footers in `FlowScreen.header` or `FlowScreen.footer`. Set `headerHeight` to the visible app-toolbar height; `FlowStack` adds the device's top safe-area/status-bar inset automatically. Do not include `StatusBar` or its height in the header. Set `footerHeight` to the full app-footer height. `FlowScreen.footer` is an overlay, not reserved layout space; screens using it must add their own bottom content padding such as `padding-bottom: calc(var(--flow-footer-height) + var(--mobile-safe-area-height) + 24px)` so final content can scroll above the footer while still painting behind it.
- Render only scrollable content inside `MobileScroll`; it is for content that should move with scroll and rubber-band overscroll. Keep app-owned headers, nav bars, tabs, composers, and overlays outside it. This keeps scroll physics, safe areas, keyboard insets, scrollbars, and drag click suppression active without letting content paint under fixed chrome.
- Buttons, links, cards, and images inside `MobileScroll` should still allow drag scrolling when the pointer moves beyond tap slop. Use `data-scroll-drag="ignore"` only for rare controls that must own the drag gesture themselves.
- Do not add `var(--keyboard-height)` to ordinary screen/content padding inside `MobileScroll`; the scroll viewport already shrinks above the simulated keyboard. For custom fixed composers, search bars, or toast chrome, use `useKeyboardInsets().bottomInset`. It is relative to the app viewport: Android returns `0` while the closed-keyboard viewport already reserves navigation, then returns the keyboard height while open; iOS continues to clear the home indicator while closed and ride directly above the keyboard while open. Do not pin custom bottom chrome to `bottom: 0` or only `keyboardHeight`.
- Use `KeyboardInput`, `KeyboardTextarea`, or `MobileTextField` for every text-entry control. A raw `input` or `textarea` disconnects focus, keyboard animation, safe-area insets, and attached surfaces.
- Use `BottomSheet` for phone-scoped sheets. Its props are `open`, `onOpenChange`, `title`, optional `description`, optional `snap`, and `children`; it renders through the phone screen portal and dismisses the keyboard before opening.

## Horizontal Carousels

- Use `Carousel` for horizontally draggable cards, images, media, chips, or other horizontal collections. Do not recreate these with `overflow-x`, custom pointer handlers, or a generic div.
- `Carousel` can be nested directly inside `MobileScroll`. It owns horizontal gestures and automatically yields vertical gestures to the parent.
- Never put `data-scroll-drag="ignore"` on or around a `Carousel`; doing so prevents vertical parent scrolling when a gesture begins inside it.
- Do not add CSS scroll snapping to `Carousel`; its runtime owns momentum and release motion.
- Use `data-scroll-drag="ignore"` only when a control must prevent parent scrolling in every drag direction.

See `src/mobile/COMPONENTS.md` for the full component and gesture contract.

## Keyboard Rule

The simulated keyboard is a separate top-layer component. Before presenting anything that behaves like iOS navigation or modal UI, dismiss it first.

Call `keyboard.hide()` before:

- pushing, popping, or replacing FlowStack routes
- opening bottom sheets, action sheets, dialogs, menus, or navigation sheets
- starting transitions where the destination should not inherit text-input focus

`FlowStack` already hides the keyboard for `push`, `pop`, and `replace`. `BottomSheet` already hides it before opening. If you add new modal/sheet/navigation primitives, follow the same rule.

When a composer, search surface, or other keyboard-attached component closes, call `keyboard.hide()` in the same event before changing that component's open state. Position attached surfaces from `useKeyboardInsets()` rather than a separate timer or visibility flag so both dismiss together.

When any text-entry control loses focus, dismiss the simulated keyboard. If the control is custom or does not use the runtime's keyboard-aware fields, handle its blur event and call `keyboard.hide()` explicitly. Keep the keyboard open only when focus is moving directly to another text-entry control that should share the same keyboard session.

## Interaction Rules

- Do not trigger buttons or inputs after a pointer has become a drag. Preserve the drag suppression behavior in `MobileScroll`.
- Do not allow native browser image/file dragging inside the phone frame. Preserve the phone-level `dragstart` suppression and non-draggable image styles so scroll drags that begin on images still scroll the prototype.
- Use `KeyboardInput`, `KeyboardTextarea`, or `MobileTextField` for text entry so the simulated keyboard and safe-area insets stay connected.
- Fixed phone chrome should not animate with pushed screens. Screen content can animate; the status bar, camera cutout, and preview chrome should stay put.
- Keep the keyboard below the home indicator/safe area layer in z-index, and above ordinary app UI while visible.
- Keep the home indicator as the topmost safe-area layer in the z-index above everything else in the prototype.

## Testing

Run these before considering any change complete:

```bash
npm run check:contracts       # static contract checks (no live DB, ~1s)
npm run test:integration:local # integration tests against local Supabase (~19s)
npm run test:runtime          # Playwright: full suite
npx tsc --noEmit              # TypeScript check
npm run check:runtime         # Mobile runtime integrity (28 protected files)
npm run build                 # Full production build
```

### Running Playwright from the agent (timeout guidance)

The full Playwright suite takes 20–40+ minutes and WILL exceed the agent's command timeout. Never run the full suite in a single command. Instead:

1. Run spec files individually, or in small groups (2-3 files max)
2. For specs that take >5 minutes, background them and poll:
   ```bash
   # Launch in background (fully detached)
   (TEST_DB_TARGET=local npx playwright test <spec>.spec.ts --retries=1 > /tmp/pw.log 2>&1 && echo PASS > /tmp/pw.done || echo FAIL > /tmp/pw.done) & disown
   # Then poll from a short command:
   ls /tmp/pw.done 2>/dev/null && cat /tmp/pw.done
   ```
3. Alternatively, use the chunked approach for the full suite:
   ```bash
   # Chunk 1: chat + crewmate (~3 min)
   TEST_DB_TARGET=local npx playwright test chat.spec.ts chat-enhancements.spec.ts chat-multi-user.spec.ts crewmate.spec.ts --retries=1
   # Chunk 2: scheduling flows (~8 min)
   TEST_DB_TARGET=local npx playwright test custom-drive.spec.ts reassignment.spec.ts afternoon-trip.spec.ts afternoon-cycle.spec.ts --retries=1
   # Chunk 3: journeys + cross-family + exploratory (~15 min, run individually)
   TEST_DB_TARGET=local npx playwright test cross-family.spec.ts --retries=1
   TEST_DB_TARGET=local npx playwright test app-journeys.spec.ts --retries=1
   TEST_DB_TARGET=local npx playwright test app-exploratory.spec.ts --retries=1
   ```
4. The critical pre-deploy check is `npm run test:runtime:local -- --grep "Chat|Crewmate"` (the surfaces Crewmate touches), not the full suite.
5. Always `pkill -f "vite --mode"` before launching to avoid the stale-server reuse trap (see the spec/dev-server pairing note below).

All behavioral tests must pass before pushing to `main`: `npm run test:all`.
- `check:contracts` (166 static checks) + `test:integration:local` (25) + `test:sites` (4) + `test:runtime` (Playwright) + `tsc` + `check:runtime`
- The 166 "foundation" tests are static contract checks (grep SQL/source for patterns), not behavioral tests. They run as `npm run check:contracts` and are included in `test:all`.

### Dev test-auth bypass

In development mode (`import.meta.env.DEV`), the app accepts `?testAuth=email|password` as a URL parameter to sign in with email/password instead of Google OAuth. This is stripped from production builds. Used by `tests/app-e2e.spec.ts` to create and sign in test users without OAuth.

### Staging and test isolation

Two Supabase projects:
- **Production:** `ujcrnrcgbvzyqosykkjy` — real pilot data only
- **Staging:** `jfyjgmhqnlbdcafoarrg` — demo families, integration tests, E2E tests, pipeline simulations

Switch between them with:
```bash
npm run link:test   # supabase link --project-ref jfyjgmhqnlbdcafoarrg (staging)
npm run link:prod   # supabase link --project-ref ujcrnrcgbvzyqosykkjy (production)
```

`.env.local` points to production (used by Vercel builds). `.env.staging.local` points to staging. E2E tests run `npm run dev:staging` (Vite `--mode staging`) to load staging env vars.

All test/seed scripts (`seed-demo`, `pipeline-sim`, `integration.test.mjs`, `app-e2e.spec.ts`) default to staging and abort if `PROJECT_REF` is production. `delete-user` defaults to production (ops tool). All scripts verify the CLI's linked project matches `PROJECT_REF`.

### Integration test data cleanup

Integration and E2E tests create auth users and DB rows with `@test.kidpool` and `@e2e.kidpool` email domains. The cleanup functions delete ALL data for the pilot group (`c1000000-0000-4000-8000-000000000001`) — not just `deadbeef`-prefixed IDs — because the `weeks` table has a `unique(group_id, starts_on)` constraint that blocks inserts if stale weeks from other tests remain.

### Demo family data

10 demo families seeded via `npm run seed-demo` with `@seed.kidpool` email domain. Seeds against staging only. All use password `SeedPass123!`.

| Family | Kids | Vehicle seats | Max drives | Edge case |
|---|---|---|---|---|
| Chen | 2 | 4 | 3 | **Coordinator**, standard driver |
| Garcia | 1 | 3 | 3 | Afternoon-only driver |
| Johnson | 2 | 5 | 5 | High-capacity, all-day |
| Patel | 1 | — | 0 | Pure rider, no vehicle |
| Williams | 3 | 4 | 3 | Large family |
| O'Brien | 2 | 3 | 3 | Afternoon driver |
| Anderson | 4 | 3 | 2 | More riders than seats |
| Thompson | 1 | 7 | 1 | Big car, barely drives (volunteer candidate) |
| Martinez | 2 | — | 0 | Pure rider, no vehicle |
| Lee | 1 | 5 | 0 | Has car, max_drives 0 (volunteer edge case) |

```bash
npm run seed-demo       # seed 10 families into staging
npm run delete-seed     # delete all @seed.kidpool data from staging
```

### Priority child scheduling

The `children.is_priority` column (boolean, default `false`) marks a child for guaranteed seat allocation. When the scheduling algorithm has a seat available on a trip, a priority child wins that seat before any non-priority rider — including over another child's buddy-in-car advantage. Priority is the first tiebreaker in the `while`-loop seat selection in `greedy-v1.ts`, ahead of buddy-in-car and name sort.

### Chat data model

Tables (all RLS'd via the `can_read_chat_thread(target_thread_id uuid)` helper): `chat_threads` (kind dm/group/everyone; DM pairs canonicalized `dm_a_id < dm_b_id`, one per pair per group; one everyone-thread per group), `chat_participants` (read cursor `last_read_at`, `notifications_muted`; auto-enrolled into the everyone thread by the memberships insert trigger), `chat_messages` (immutable; `sender_kind` parent/agent/system; sender name/avatar denormalized at insert), `chat_proposals` (Crewmate AI's structured change cards; confirm/decline RPCs only). All three are in the `supabase_realtime` publication with `replica identity full` so Realtime enforces RLS. Threads RPCs: `ensure_everyone_thread`, `create_dm_thread`, `create_group_thread`, `ensure_drive_thread`, `mark_thread_read`, `set_thread_notifications_muted`, `list_chat_threads` (inbox). **Drive parent threads (2026-09-30): "Message parents" on the Home Today card (driver's own drive + the first of the household's riding-child cards) and the drive detail screen opens ONE shared group thread with the driver + the active parent members of every rider child's household — `ensure_drive_thread(trip_id, schedule_version_id)` is find-or-create keyed on the drive title (`Wed Oct 1 morning drive`, afternoon titles carry the time) + the exact roster parent set, so every tap from any connected parent lands in the same conversation; roster drift deliberately yields a fresh thread that includes late-added parents (the old thread is untouched). Creation delegates to `create_group_thread`, inheriting participant validation and the Crewmate disclosure; riderless drives reject with "No other parents to message".** Run chat tests: `node --test tests/chat.test.mjs` (contracts), `npm run test:runtime:local -- --grep "Chat"` (E2E), chat integration tests live at the end of `tests/integration.test.mjs`. `tests/chat-multi-user.spec.ts` covers real-human multi-session patterns (two-way conversations, three-way threads, DM badge/reply loops, live inbox rows, Shift+Enter multiline, and the UI-driven proposal Confirm against a real generated schedule).

### Migration numbering note

Two migrations briefly shared the version number `202609010003` (fix_reminder_cron_schedule + switch_afternoon_trip), which broke fresh `supabase start`/`db reset` (schema_migrations PK conflict) — CI was failing at stack startup before Sep 7, 2026. `switch_afternoon_trip` was renamed to `202609010004_…`. Never reuse a version number; the tracker treats filename prefix as the version.

### Spec/dev-server target pairing note

Playwright spec target must match the dev server playwright.config starts: `dev:test` (local Supabase) only when `TEST_DB_TARGET=local`, otherwise `dev:staging`. `getSpecEnv()` in tests/lib/playwright-helpers.ts pairs accordingly. Before Sep 8, 2026 it defaulted to local under plain `npm run test:runtime`, so helper-based specs (reassignment, chat) created users on local while the app ran against staging — every sign-in failed with "Invalid login credentials" (part of why CI Playwright had been red since Aug 20). The legacy specs (app-e2e, pilot-scenarios, etc.) hardcode staging in-file and only work under `npm run test:runtime` (staging mode). Also: never leave a stray vite dev server on the Playwright port — `reuseExistingServer` will silently reuse a mismatched-mode server.

Hard constraints still apply: if a trip has zero eligible drivers (no availability, all at `max_drives`, all declined/expired), a priority child is uncovered like anyone else. The guarantee is: **if any seat is available, the priority child gets it before any non-priority rider.**

Sara Pollock (`first_name='Sara'`, `last_name='Pollock'`) is marked priority in both staging and production via `202608030006_set_priority_sara.sql`. If Sara is deleted and re-added via the app, re-run that migration to re-apply the flag (the app's `createChild` insert defaults `is_priority` to `false`). The match is by name, not ID, so it's idempotent and survives row recreation.

Sara's own `preferred_buddy_child_id` continues to work for co-placement: once she's assigned to a car, her buddy gets buddy-in-car priority for that car. Set buddy preferences bidirectionally (Sara → buddy AND buddy → Sara) for best results.

No UI toggle exists yet; `is_priority` is managed via SQL. A coordinator-screen switch is future scope.

### Staging sign-in

The staging site (`kidpool-staging.vercel.app`) supports both Google OAuth and email/password via the `?testAuth=email|password` bypass. The bypass is enabled when `VITE_SUPABASE_URL` contains the staging project ref (baked at build time). The sign-in screen shows a "Demo accounts" panel with clickable chips for each demo family. Production builds never show the bypass or the panel.

### Hard-deleting a real user account

```bash
npm run delete-user <email>          # aborts if household has other active members
npm run delete-user <email> --force  # deletes entire household including co-parents
```

Deletes profile, auth user, household, children, vehicles, checkins, assignments, rider_assignments, and audit events in FK-safe order. `schedule_versions.generated_by` is set to NULL (published schedules preserved). Defaults to production; override with `SUPABASE_PROJECT_REF`. Requires Supabase CLI linked to the target project. See `scripts/delete-user.mjs`.

## Deployment

- **GitHub repo:** `ryanpollock/kidpool` (public)
- **Vercel project:** `kidpool` — connected to GitHub, auto-deploys both `main` and `staging` branches
- **Production URL:** `https://carpoolcrew.co` (also `https://kidpool-sf.vercel.app`; auto-deploys on push to `main`)
- **Staging URL:** `https://kidpool-staging.vercel.app` (auto-deploys on push to `staging`)
- **Production Supabase:** `ujcrnrcgbvzyqosykkjy` — auth `site_url` set to `https://kidpool-sf.vercel.app`
- **Staging Supabase:** `jfyjgmhqnlbdcafoarrg` — auth `site_url` set to `https://kidpool-staging.vercel.app`
- **Edge Functions:** auto-deployed by GitHub Action (`.github/workflows/deploy-edge-functions.yml`) on push to `main` (production) and `staging` (staging)

### Workflow: staging-first

```
1. git checkout staging && git pull
2. git checkout -b feature/my-change     # new branch from staging
3. ...make changes...
4. git push origin feature/my-change
   → Vercel auto-builds a PR preview URL (staging env vars)
   → Test on the PR preview URL
5. Open PR, merge to staging
   → Vercel auto-deploys to kidpool-staging.vercel.app
   → GitHub Action deploys Edge Functions to staging Supabase
   → Test on staging site
6. Merge staging to main
   → Vercel auto-deploys to carpoolcrew.co (also kidpool-sf.vercel.app, production)
   → GitHub Action deploys Edge Functions to production Supabase
```

### What stays manual

- **DB migrations:** Apply to staging first (`npm run link:test && supabase db query --linked -f <file>`), test, then apply to production (`npm run link:prod && supabase db query --linked -f <file>`)
- **Seed data:** `npm run seed-demo` / `npm run delete-seed` (staging only)
- **Supabase secrets:** `supabase secrets set` (manual per project)

### Chat enhancements (September 10, 2026)

- `list_chat_threads_v2` adds `notification_mode` and `attention_count`; the original inbox RPC remains for older clients. New badges use attention counts (exclude the sender, respect all/mentions/muted), while inbox rows retain full unread counts. Everyone supports all messages / mentions only / muted; mute also suppresses mentions. The legacy boolean and RPC are synchronized for compatibility.
- Messages carry validated `mentions` JSON (`profile_id`, `label`, zero-based Unicode-code-point `start`/`end`). A BEFORE INSERT trigger validates recipients and visible text atomically before push delivery. Typed `@name` text alone does not tag anyone; select a suggestion. The composer uses the existing keyboard-aware textarea; Enter selects an open mention suggestion before it sends.
- `chat_reactions` stores one reaction per parent/message. Setting emoji to null removes it with an RLS-protected realtime UPDATE. Reacting never sends push. `ChatMessageContent.tsx` owns rich message text, reaction sheets and link cards; it is app-owned chat UI alongside `ChatScreens.tsx`.
- `chat-link-preview` validates authentication and conversation access, claims a cached record per message, fetches only public HTTP(S) destinations with bounded sizes/timeouts and validated redirects, and caches raster image bytes rather than exposing readers to third-party image requests. Preview failure never blocks sending. Explicit table grants are required for this project's new tables; RLS alone is insufficient for realtime.
- `tests/chat-enhancements.spec.ts` uses run-specific accounts and scoped cleanup. `playwright.staging.config.ts` targets the actual deployed staging URL, never a local dev server. Do not run legacy suites with broad cleanup against a staging session people are reviewing. Run shared-database suites serially.

- Chat thread layers must stay below the runtime sheet overlay/content (z-index 20/21). Radix disables background pointer events, so a visually covered picker can still pass ordinary Playwright clicks; the chat browser test temporarily restores background hit testing to detect this occlusion.

- Each parent message shows a persistent thumbs-up button: tap toggles thumbs up, hold opens the reaction picker. Holding must not also submit a thumbs up. Existing reaction counts stay visible and open the people/reaction details sheet.

- The persistent thumbs-up control also displays the aggregate thumbs-up count. Never render a second thumbs-up chip; tap toggles the current user’s like, and hold opens the picker (including View reactions).

- **Crewmate explicit-invocation budget rule (2026-10-28):** a valid `@Crewmate` mention bypasses both the Jev invocation gate and `crewmate_monthly_token_budget`; only untagged/background engagement is budget-capped. This prevents a deliberate parent request from disappearing silently after ambient monthly usage reaches the cap.

- **Crewmate uncovered cross-slot placement (2026-10-28):** delegated `place_child` / `place_children` may move an uncovered same-date, same-direction ride need onto the selected standard trip before seating the child. The transfer and placement are one transaction; children already seated on another afternoon trip still require the dedicated pickup-time change path, and children with no ride need remain protected from third-party placement.
