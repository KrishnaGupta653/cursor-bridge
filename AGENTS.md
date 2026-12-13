# AGENTS.md

Instructions for AI coding agents (Claude Code, Cursor, Codex and others) working in this repository:
how to set Cursor Remote up on a person's laptop, and how to build, test and change it. People can read
[SETUP.md](SETUP.md) instead; it covers the same setup with screenshots-level detail.

## What this is

Cursor Remote lets a phone control Cursor on a computer: the Agents window chats, Cursor CLI chats, and
a terminal. Three parts:

| Part | Folder | Stack | Runs on |
|------|--------|-------|---------|
| Extension | `cursor-extension/` | TypeScript, VS Code API, `ws` | Inside Cursor (or a Cursor fork) on the computer |
| Relay | `relay-server/` | TypeScript on Vercel Functions + Upstash Redis | The person's own Vercel project |
| App | `mobile-app/` | Flutter (web build is the main target) | Hosted at https://cursor-remote-app.vercel.app, or self-hosted |

```
phone (web app / Telegram) ⇄ relay (Vercel + Upstash) ⇄ extension ⇄ Cursor (CDP on 127.0.0.1:9222, CLI, shell)
```

On the same Wi-Fi the phone can also talk to the extension directly (WebSocket on port 8766), without
the relay.

## Rules for agents

- **Never print, log, echo or commit a secret**: Upstash tokens, `VAPID_PRIVATE_KEY`, `CURSOR_API_KEY`,
  Telegram bot tokens, relay capability tokens, pairing codes. Pipe secrets straight into the command
  that needs them (`… | vercel env add NAME production`). If you must check a value, print only a
  hostname or the variable's name.
- **Ask the person for anything that needs their account or their hands**: signing in to Vercel,
  Upstash, GitHub or Telegram; creating the Upstash database; pasting tokens; running commands in the
  editor's Command Palette; scanning a QR code; pairing the phone. Tell them exactly what to click.
- **Don't edit the editor's `settings.json` without asking.** On macOS it is
  `~/Library/Application Support/Cursor/User/settings.json` (other Cursor forks use their own folder).
  Back it up first.
- **Don't turn on `cursorRemote.remoteTerminal` unless the person asks for the Terminal tab.** It lets
  any paired phone run any command as them.
- Don't commit `.env*`, `.vercel/`, `*.vsix` or `mobile-app/build/`. All are git-ignored.

## Set it up on a laptop

Ask first which parts the person wants: Agents window control (default), the CLI tab, the Terminal tab,
the Telegram bot. Also ask roughly where they are, to pick the relay region.

### 0. Check the tools

```bash
node --version    # 24.x (CI and the relay use Node 24)
npm --version
git --version
cursor --version  # if missing: in Cursor, Command Palette → "Shell Command: Install 'cursor' command"
vercel --version  # if missing: npm i -g vercel
```

Only for some parts:

- Flutter (stable), only to build or self-host the app: `flutter --version`.
- Cursor CLI, only for the CLI tab: `agent --version`. Install with `curl https://cursor.com/install -fsS | bash`.
- Python 3, only for the Telegram bot on networks that block Telegram's Bot API.

### 1. Clone and build the extension

```bash
git clone https://github.com/KrishnaGupta653/cursor-bridge.git
cd cursor-bridge
npm ci
npm --workspace cursor-extension test        # compiles and runs the unit tests
cd cursor-extension
npx @vscode/vsce package --no-dependencies   # bundles with esbuild → cursor-remote-extension-<version>.vsix
cursor --install-extension cursor-remote-extension-*.vsix --force
```

Instead of building, the person can install **Cursor Remote** by `krishnagupta653` from the Extensions
view (Open VSX). After installing, ask them to run **Developer: Reload Window**. A **Remote** item
appears in the status bar.

### 2. Deploy the relay

Each person runs their own relay; there is no shared one.

1. **Person:** create a free Redis database at https://console.upstash.com. Set **Primary Region** to
   the AWS region nearest them, leave **Eviction** off, and choose the free plan. Keep the page open:
   its **REST** section has `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`.
2. **Agent:** set the relay's region to match, in `relay-server/vercel.json` (`"regions": ["bom1"]` is
   Mumbai). Codes are listed at https://vercel.com/docs/regions; for example `iad1` US East, `fra1`
   Frankfurt, `sin1` Singapore. A relay far from its database is several times slower.
3. **Agent**, with the person signing in when asked:

   ```bash
   cd relay-server
   npm ci
   npm test                      # command policy + security + push tests, no network
   vercel login                  # person signs in
   vercel link                   # new project, e.g. cursor-remote-relay
   vercel env add UPSTASH_REDIS_REST_URL production     # person pastes the URL
   vercel env add UPSTASH_REDIS_REST_TOKEN production   # person pastes the token
   ```

4. **Agent**, optional but recommended: keys for notifications with the app closed. Generate them and
   pipe them straight in, without printing the private key:

   ```bash
   K=$(node -e 'process.stdout.write(JSON.stringify(require("web-push").generateVAPIDKeys()))')
   printf %s "$K" | node -pe 'JSON.parse(require("fs").readFileSync(0)).publicKey'  | tr -d '\n' | vercel env add VAPID_PUBLIC_KEY production
   printf %s "$K" | node -pe 'JSON.parse(require("fs").readFileSync(0)).privateKey' | tr -d '\n' | vercel env add VAPID_PRIVATE_KEY production --sensitive
   unset K
   ```

5. **Agent:** deploy and check:

   ```bash
   vercel --prod
   curl -s https://<relay-domain>/api/health    # expect "status":"healthy","redis":"ok"
   ```

   - A `401`/`403` with a Vercel login page means Deployment Protection is on. **Person:** Vercel →
     project → Settings → Deployment Protection → turn off Vercel Authentication for production.
   - Environment variable changes only apply after another `vercel --prod`.

### 3. Connect the extension to the relay

**Person:** Command Palette → **Cursor Remote: Set Up**, then paste the relay's domain. Set Up checks
the relay, can set up the Telegram bot, shows a QR code for the phone, and turns on session control
(`cursorRemote.enableCdp`). Session control lets the phone send, stop and approve in Cursor's Agents
window. It uses Cursor's debugging port on `127.0.0.1:9222` and may ask to restart Cursor.

Then run **Cursor Remote: Diagnose**. It names any broken part and never shows secrets.

### 4. Pair the phone

**Person:**

1. Scan the QR code from Set Up, or send `/pair` to the Telegram bot. The code works once, within 5
   minutes.
2. On iPhone, add the app to the Home Screen (Safari → Share → Add to Home Screen) and open it from
   there. Notifications with the app closed only work that way.
3. In the app, turn on **Settings → Notifications**.

### 5. Optional parts

- **CLI tab:** install the Cursor CLI (step 0). Then **the person** adds
  `export CURSOR_API_KEY=<their key>` to `~/.zshrc` (or `~/.bashrc`), or runs `agent login`. The
  extension reads the key from the login shell, so no restart is needed. Approval behaviour for CLI
  runs is set on the computer only: `cursorRemote.cliApproval`.
- **Terminal tab:** only if asked. Set `"cursorRemote.remoteTerminal": true` (with permission), then
  Developer: Reload Window. The shell is `$SHELL -l` in the open folder, using the editor's own
  `node-pty`.
- **Same Wi-Fi without the relay:** status bar **Remote** → **Pair a device**. Then in the app choose
  **Local** and enter the computer's IP and port 8766.
- **Self-host the web app:** see [docs/self-host-app.md](docs/self-host-app.md).

### 6. Keep the computer reachable

The phone loses the computer when it sleeps. A locked screen is fine.

- macOS: `caffeinate -dimsu` while away, with the lid open and power connected.
- Windows: Power → never sleep when plugged in.
- Linux: `systemd-inhibit --what=sleep:idle sleep infinity`.

### Done when

- `curl https://<relay>/api/health` returns `"redis":"ok"`.
- Diagnose shows the relay connected and session control on.
- The phone shows the Agents sidebar and can send a prompt.
- If set up, the CLI and Terminal tabs work.
- With the app closed, a finished reply arrives as a notification.

## Develop

### Tests

Run these before every commit:

```bash
npm --workspace cursor-extension test               # extension
(cd relay-server && npm test && npx tsc --noEmit)   # relay
(cd mobile-app && flutter analyze lib test && flutter test)   # app
```

### Run things locally

- **App against a local relay:**
  `cd relay-server && vercel dev`, then
  `cd mobile-app && flutter run -d chrome --dart-define=RELAY_URL=http://localhost:3000`.
- **Build the web app:**
  `cd mobile-app && flutter build web --release && cp vercel-build-output.json build/web/vercel.json`,
  then deploy with `vercel --prod` from `build/web`.
- **Try an extension change:** package and install it (step 1), then reload the window. Its log is in
  Output → **Cursor Remote**.

### Where things are

- **Protocol:** [PROTOCOL.md](PROTOCOL.md).
- **Adding a phone command** needs all of these:
  - the type in `cursor-extension/src/command-policy.ts` and `relay-server/lib/command-policy.ts`
  - a handler in `cursor-extension/src/command-router.ts`
  - a case in `relay-server/scripts/test-command-policy.ts`
  - a line in PROTOCOL.md
- **Relay endpoints:** all are served by `relay-server/api/relay.ts`, because Vercel Hobby allows 12
  functions. Add a route there; don't add a new function file outside the router.
- **Commands sent many times a second** (like `term_input`) are listed as frequent in
  `relay-server/api/send.ts` and `cursor-extension/src/ws-auth.ts`, so they don't use up the
  per-session limits.
- **Terminal:**
  - `cursor-extension/src/terminal/terminal-service.ts` (computer side)
  - `mobile-app/lib/services/terminal_store.dart` and `term_predict.dart` (typed keys shown at once)
  - `mobile-app/lib/screens/terminal_screen.dart` (screen)
- **Notifications:**
  - `relay-server/lib/push.ts` and `api/push.ts`
  - `mobile-app/web/push/` (service worker in its own scope; Flutter's own worker unregisters itself
    at the root)
  - `mobile-app/lib/services/push_service.dart`
- **CLI chats:** `cursor-extension/src/cli-chat-service.ts`.

### Conventions

- Commit messages use Conventional Commits: `feat:`, `fix:`, `docs:`, `style:`, `refactor:`, `test:`,
  `chore:`. The commit hook rejects other types.
- Branches follow [.cursor/rules/git_flow.mdc](.cursor/rules/git_flow.mdc). Install the hooks with
  `./scripts/install-git-flow-hooks.sh`.
- Keep security behaviour in step with [SECURITY.md](SECURITY.md) and user-facing behaviour in step
  with [USER_MANUAL.md](USER_MANUAL.md). Update them in the same change.

## Troubleshooting

| Symptom | Cause and fix |
|---------|---------------|
| `/api/health` → `"redis":"not_configured"` | Upstash variables are missing. Add them and run `vercel --prod` again. |
| `/api/health` → `"redis":"unreachable"` | Wrong token, or the database is paused. Check it in the Upstash console. |
| Relay answers with a Vercel login page | Turn off Deployment Protection for production. |
| Every message takes 0.5 s or more | The relay region (`vercel.json`) and the Upstash primary region are far apart, or far from the person. |
| Phone can read but not send or approve | Session control is off. Run **Cursor Remote: Restart Cursor with Session Control**. |
| CLI tab: "Authentication required" | No `CURSOR_API_KEY` in the login shell, and no `agent login`. |
| Terminal tab says it's off | `cursorRemote.remoteTerminal` is false, or the window wasn't reloaded after changing it. |
| Terminal tab says the terminal is unavailable | The editor has no bundled `node-pty`, which is rare for Cursor builds. |
| No notifications with the app closed | Check in this order: the relay has VAPID keys; on iPhone, the app is opened from the Home Screen; Notifications is on in the app; pairing happened after the relay's database last changed. |
| Pairing code rejected | It was used already, or more than 5 minutes passed. Make a new one. |
