# Continuum Client SDK

The **customer-facing** browser SDK. Every consumer app loads `guard.js` from the
Continuum **gateway** (which serves this folder) — it is *not* part of any single
app. This is the single source of truth for the client bundle.

```
sdk/
├── guard.js                              # the SDK (drop-in)
├── js/keystroke-tracker.js               # keystroke capture (window.continuumKeystrokes)
├── js/mouse-features.js                  # mouse feature windows (window.mouseFeatures)
└── vendor/simplewebauthn/index.umd.min.js # WebAuthn browser lib
```

## Use (consumer app, any backend)
```html
<script src="https://<gateway>/guard.js"
        data-api-base="https://<gateway>"
        data-site-key="pk_live_…"
        data-defer="1"></script>
<!-- optional: data-panel="show|hide", data-keystroke="on|off", data-mouse="optional|on|off",
     data-onboarding="eager|lazy", data-lang="auto|en|ar" (the panel's language; auto = the page's
     <html lang>, else the browser's), data-theme="auto|light|dark" (its colours; auto = the device's
     mode). A value the organisation chose in its console (or the operator on the operator page)
     overrides these; a deployment default does not. An open page follows the console as it changes,
     with no reload: every answer carries the version of the settings it was made with
     (settingsVersion), and another version, the page coming back into view, or 10 s in view make
     the SDK read them again and apply what changed (a channel turned off stops and shows "off for
     this site"; turned on, it starts as at a page load). The pages of one tab work as one session
     (2026-11-29): a page hands the next its panel as it looked (drawn at once, with no entrance) and
     the mouse's last steps (|dx|,|dy| only, in sessionStorage, for the same user, within 15 s, at most
     30 s old, never across a lock, an unlock, a top-up, a reset or a sign-out), so the mouse does not
     warm up again on every page. Typing goes on too (2026-11-29), from a carry ca-service seals with a
     key only it holds (services/ca-service/lib/typingCarry.js): the page keeps that ciphertext and
     nothing else of its typing, sends it with the next page's checks (same user, within 30 s), and
     ca-service refuses it after a lock, any passkey, a typing reset or top-up, the organisation
     turning typing off, or a sign-out. The SDK's own sign-out ends it (/v1/sdk/keystroke/carry/end); a
     backend that signs users out itself calls /v1/server/keystroke/carry/end. The Arabic phrases are in js/guard-ar.js, loaded
     only when Arabic is used; the enrolment passages stay English (the typing model is trained on them). -->
<script>
  // after your own login, hand the SDK a backend-signed identity token
  Continuum.identify(tokenMintedByYourBackend);
</script>
```
`guard.js` self-loads the two capture modules + the WebAuthn lib from the same
origin, injects the onboarding wizard + guard + step-up (Shadow DOM), and talks
only to the gateway. See the gateway + `@continuum/node` for the server side.

**What leaves the page.** Key codes and timings from every input, textarea and rich-text
editor (`contenteditable`) on the page, and the typed text's length, never the text itself.
Password fields send timing with key code 0. Field types the organisation never watches
(console → Protection; `hidden` by default) send nothing, and the server drops them too.
Between the pages of a tab the page holds one thing of its typing: the carry above, which only
ca-service can open (in memory, and in sessionStorage for the moment of a navigation).

## Served by
- **Gateway** (`services/gateway`) → mounts this folder at `/app/sdk-public`; this
  is the URL customers load.
- **Demo app** (`apps/demo`) also mounts it (`/app/sdk-assets`) so its own pages
  use the same libs — no duplication.
