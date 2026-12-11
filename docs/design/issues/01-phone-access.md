# 01: Make Skills Cabinet accessible from iPhone over Tailscale

Category: bug
Status: ready-for-agent
State: closed
Created: 2026-10-03
Resolved: 2026-10-03

## Problem and resolution

The existing private HTTPS root route proxied to port 4317, but the running Bun
server was started without `--allow-origin`, producing HTTP 403. Restarted the
same cabinet with its exact private origin and promoted the phone URL and correct
launch command in the README. Existing Serve handlers, including Later's port,
were preserved.

Mobile styles now reserve safe areas, size fields to avoid Safari focus zoom,
use dynamic viewport heights, restrict hover effects to appropriate pointers,
and synchronize the browser chrome color with the selected header theme.

## Acceptance criteria

- [x] Private HTTPS root, JavaScript, stylesheet, and catalog API return HTTP 200.
- [x] A foreign-origin API request remains HTTP 403.
- [x] Later's private session endpoint remains authenticated and returns HTTP 200.
- [x] Narrow portrait and landscape layouts remain within the viewport and
      visible input/select/textarea fields compute to at least 16px.
- [x] Phone-size search, details/back navigation, profile-dialog open/close,
      and light/dark switching work in browser automation.
- [x] Document launch, scope of shutdown, and service-lifetime requirements.

## Validation — 2026-10-03

- Graceful restart and loopback readiness: 1.4s.
- Live private HTTPS checks: 0.1s; root/assets/API 200, foreign origin 403,
  Later session 200/authenticated. No personal Later content was requested.
- `bun test cabinet/catalog.test.ts`: 21 passed, 154 assertions,
  0 failed in 3.03s. These use temporary homes, including Apply/Undo and HTTPS
  proxy protection checks.
- Playwright/Chromium with mobile/touch context: 320×568, 390×844, 844×390;
  desktop: 1280×800. All overflow/font-size/interaction assertions passed.
  No page JavaScript exceptions; the existing absent favicon returns 404.
- Local screenshot: `output/playwright/skills-phone-2026-10-03.png` (ignored).
- `git diff --check` passed for changed tracked files. The repository overview
  needed no change: the existing manual Serve route and component relationships
  are unchanged.

## Evidence limits

Browser touch emulation does not establish physical Safari keyboard behavior,
notch/home-indicator placement, Home Screen operation, or cellular/reboot
reliability. Those remain device checks. The Mac must stay awake and the Bun
server must stay running. Serve's background route does not supervise Bun.

The `mobile-native` skill
requires “Test on hardware before calling it done.” The software and private URL
are verified as above; physical-iPhone behavior has not been certified.

## References

- [Run instructions](../../../cabinet/README.md#open-it-from-a-phone)
- [Tailscale Serve command](https://tailscale.com/docs/reference/tailscale-cli/serve)
- [WebKit safe-area guidance](https://webkit.org/blog/7929/designing-websites-for-iphone-x/)
- [WebKit dynamic viewport units](https://webkit.org/blog/12445/new-webkit-features-in-safari-15-4/)
