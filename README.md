# worker-cms-plugin-google-sheet

Google Sheets sync plugin for Worker CMS. It exports one or more CMS page types
to a spreadsheet, flattens `lect` into columns that follow the CMS edit-form
field naming, then imports edited rows back into draft pages through the CMS
write-back API.

## What it does

- Exports each configured page type to its own sheet tab.
- Uses reversible column names:
  - `name`, `slug`, `weight`, `start`, `end`, `timezone`, `page_id`
  - `@status` for lect attributes/scalars
  - `*mail_list` for lect pointers
  - `.name|mis`, `.name|en`, `.name|zh-hant` for localized fields
  - `.response[0]@status` and `.response[0].message|en` for repeated items
  - `@_blocks[0]@_type`, `@_blocks[0]@title`, and `@_blocks[0].label|mis`
    for editor blocks
- Imports edited rows by `id` and updates the matching CMS draft page.
- Creates page versions and hooks via the normal CMS `/__cms/pages/:id` API.
- Sheet edits are pulled back when the plugin's **Import from Sheet** action is
  run. Google Sheets does not push edits to this Worker automatically.
- Filters exports by delegating advanced-search-style criteria to the CMS search API:
  - `search1`, `path1`, `search2`, `path2`, etc.
  - `AND`, `OR`, and `NOT` operators
  - paths such as `status`, `_pointers.mail_list`, or `position[*].title`
  - sort by updated, created, name, weight, or ID

Tag criteria from CMS advanced search are not included in this plugin form yet.

## Configuration

Set Worker variables/secrets:

```sh
wrangler secret put PLUGIN_SECRET
wrangler secret put GOOGLE_SERVICE_ACCOUNT_EMAIL
wrangler secret put GOOGLE_PRIVATE_KEY
wrangler secret put SHEET_WEBHOOK_SECRET
```

In `wrangler.toml`, set:

```toml
[vars]
CMS_URL = "https://cms.example.com"
SYNC_PAGE_TYPES = "contact,event,guest"
DEFAULT_LANGUAGE = "en"
```

`SYNC_PAGE_TYPES` is important: the manifest declares these as delegated
`readTypes` and `writeTypes`. After registering the plugin in Worker CMS,
approve each page type from the CMS plugin management UI before exporting or
importing.

Set `SYNC_PAGE_TYPES = "*"` to declare *all* page types in the manifest — the
CMS host still enforces its own per-type approvals, so a `*` here just means
"whatever the host has approved is allowed." The wildcard is only used in the
manifest; it is never sent as a literal `page_type`, so when you use `*` you
must choose the concrete page types to sync in the form on each run.

For page types that hold names, emails or phone numbers, also approve **See real
names and contact details** (`reveal:<type>`). The CMS hides those values until
then, and the plugin refuses to export or import such pages rather than put `***`
in a sheet. Whoever previews or exports also needs the `pii:reveal` permission.
Sheets exported before the approval must be exported again: their signatures were
made from hidden values, so their rows are skipped as changed.

For sync-back, approve both read and write access. If write access is missing,
the import page will show `forbidden_page_type` in the row notes and return a
non-OK status.

## CMS registration

Register the deployed HTTPS Worker URL under **Admin → Plugins → Register
plugin**, then approve the concrete page types (or the declared wildcard) for
both read and write. The manifest is `trusted-ui` + `autoTenant`; CMS Connect
uses `/__plugin/tenants/enroll` and `/__plugin/tenants/revoke` to maintain this
plugin's per-CMS record in `TENANTS` KV. `CMS_URL` + `PLUGIN_SECRET` remain the
single-tenant fallback for local development.

## Sheet edit callbacks

Google Sheets does not call plugin Workers directly when a user edits a cell.
To push edits back automatically, add an Apps Script installable edit trigger to
the spreadsheet. After export completes, the plugin shows a script template that
posts to:

```text
https://YOUR_PLUGIN_HOST/__plugin/sheets/callback
```

The callback authenticates with the `x-sheet-webhook-secret` header (a
`?secret=` query parameter is not accepted — it would leak into access logs).
The payload is a notification only: `spreadsheetId`, the tab name, and
`rowNumbers` — the 1-based rows the edit touched. The plugin re-reads **only
those rows** from the spreadsheet through the Sheets API (a one-cell edit
re-reads one row, not the whole sheet) and applies the same verified import
logic used by **Import from Sheet**. Row *content* is never taken from the
payload — `rowNumbers` only points at rows, so a caller holding the token can
at most trigger a re-import of rows that are already in the sheet, all
`_signature`-verified. A callback must include `rowNumbers`; at most `200` rows are
processed per callback.

### Service token

A callback import runs with no signed-in user. The manifest requires `scoped-service-identity`,
so the CMS refuses every write that has neither a proven user nor a service token.
Issue one grant for each CMS (job `sheet-import`), as described in `docs/plugin-service-grants.md`
of the CMS:

- `actions`: `page-read`, `page-update`, `page-publish` (an exported sheet has the
  `start`, `end` and `timezone` columns, so every row sets them)
- `types` and `wholeTypes`: the page types you sync by callback
- `reveal`: those of them that hold contact details
- `destination`: the spreadsheets

Keep the token with the CMS it belongs to:

- A CMS enrolled in `TENANTS`: add `SERVICE_TOKEN_IMPORT` to `vars` in the KV record
  `tenant:<CMS origin>`, and leave the rest of the record as it is.
- A single CMS set with `CMS_URL`: `wrangler secret put SERVICE_TOKEN_IMPORT`. The Worker never
  uses this secret for a CMS in `TENANTS`.

Without the token a callback imports nothing and answers `500 import_not_authorized`, and the Worker log names `SERVICE_TOKEN_IMPORT`. Install the grant, the
token and this version of the plugin together: the CMS takes the token only once it
has seen this manifest, and refuses unproven writes from then on. It then also checks
the CMS role of signed-in users: **Import from Sheet** needs `content:write`
and `content:publish`.

### Callback tokens (how the secret is shared with Apps Script)

Anything pasted into a container-bound Apps Script is readable by every editor
of that spreadsheet, so the generated script never contains the raw
`SHEET_WEBHOOK_SECRET`. Instead the plugin derives a **per-spreadsheet
callback token**:

```text
token = base64url( HMAC-SHA256( SHEET_WEBHOOK_SECRET, "callback:" + spreadsheetId ) )
```

The export-complete page includes the token for the exported spreadsheet, so
editors can set up their own triggers without an admin handing them any global
credential. A leaked token only authorizes callbacks for that one spreadsheet
(which the holder could already edit), and even then only triggers a re-import
of the sheet's own `_signature`-verified content. Rotating
`SHEET_WEBHOOK_SECRET` invalidates every issued token.

## Row integrity (`_signature`)

Every exported row carries a trailing `_signature` column: the first 10
characters of an HMAC-SHA256 hash (keyed on `PLUGIN_SECRET`) over the page's
exported state plus the spreadsheet id. On import, each row is verified before
it is written:

1. The current page is fetched from the CMS and its full hash is recomputed.
2. If the full hash does not contain the row signature, the row is skipped and
   reported as a conflict — the page changed in the CMS after the export (or
   the signature was forged/copied from another spreadsheet). Re-export to pick
   up the current state.
3. If they match, the update is applied and the `_signature` cell is refreshed with
   a 10-character signature for the new state, so the sheet stays importable.

Rows without a `_signature` are skipped (sheets exported before this feature must be
re-exported once). The signature also pins each row to its page id and spreadsheet:
retyping the `id` cell, editing the `page_type` cell (the tab name decides the
type), copying rows into another spreadsheet, or replaying an old callback all
fail verification instead of overwriting CMS content. Rotating `PLUGIN_SECRET`
invalidates all outstanding sheet signatures.

Do not edit or delete the `_signature` column in the spreadsheet.

The plugin admin page includes a **Plugin host** input. It is saved in browser
localStorage and used to build the callback URL shown on the export-complete
page.

Create the spreadsheet yourself (e.g. via [sheets.new](https://sheets.new)),
share it with the service account email, then paste its URL into the
**Spreadsheet ID or URL** field. The field is required for export and import —
the plugin no longer auto-creates a spreadsheet, since one owned by the
service account isn't accessible to the CMS user without extra sharing steps.

## Local callback testing

Google Apps Script cannot call `localhost` or `127.0.0.1`. Test in two steps:

1. Smoke-test the plugin callback locally.
2. Use an HTTPS tunnel for the real Apps Script edit trigger.

Run CMS and the plugin on different local ports:

```sh
# terminal 1, in the CMS repo
npm run dev -- --port 8787

# terminal 2, in this plugin repo
npm run dev -- --port 8788
```

For local plugin variables, use `.dev.vars`:

```dotenv
CMS_URL=http://127.0.0.1:8787
PLUGIN_SECRET=...
SHEET_WEBHOOK_SECRET=local-sheet-secret
GOOGLE_ACCESS_TOKEN=... # convenient for local smoke tests
# or use GOOGLE_SERVICE_ACCOUNT_EMAIL + GOOGLE_PRIVATE_KEY
```

Smoke-test the callback with `curl`:

```sh
curl -i http://127.0.0.1:8788/__plugin/sheets/callback \
  -X POST \
  -H 'content-type: application/json' \
  -H 'x-sheet-webhook-secret: local-sheet-secret' \
  --data '{"spreadsheetId":"YOUR_SHEET_ID","pageType":"guest","language":"mis"}'
```

For a real Google Sheets edit trigger, expose the plugin port with a tunnel:

```sh
cloudflared tunnel --url http://127.0.0.1:8788
# or: ngrok http 8788
```

Use the generated HTTPS URL in Apps Script:

```js
const CMS_PLUGIN_CALLBACK_URL = 'https://YOUR-TUNNEL.trycloudflare.com/__plugin/sheets/callback';
```

Keep `CMS_URL=http://127.0.0.1:8787` in the plugin `.dev.vars`; the tunnel only
solves inbound traffic from Google to the plugin. The plugin still calls your
local CMS directly from the local dev process.

## Development

```sh
npm install
npm test
npm run typecheck
```

## Self-host next to the CMS (workerd)

For a self-hosted CMS, running the plugin on the same server removes the
internet round trip on every `/__cms/*` call. [`scripts/build-workerd.mjs`](scripts/build-workerd.mjs)
bundles the worker and writes a standalone `config.capnp` from
[`wrangler.selfhost.toml`](wrangler.selfhost.toml) (Node and Miniflare run only
while building; add `--no-bundle` to reuse the last bundle), and
[`scripts/workerd.sh`](scripts/workerd.sh) keeps plain workerd running.

```bash
npm ci
npm run selfhost:build   # bundle + write config.capnp (private, gitignored)
npm run selfhost         # serve on 127.0.0.1:8806, cron socket on 127.0.0.1:8807
```

`HOST`, `PORT` and `CRON_PORT` go in `.env`; secrets (`GOOGLE_PRIVATE_KEY`, `SHEET_WEBHOOK_SECRET`, and optionally `GOOGLE_SERVICE_ACCOUNT_EMAIL`) in `.dev.vars`.
Regenerate with `npm run selfhost:build` after any code, config or secret change,
then restart (or `kill -USR2` the script to restart workerd in place). Local
state lives in `.wrangler/state/v3`; back it up.

1. **Reach the plugin from the CMS.** Register it in Admin → Plugins as
   `http://localhost:8806` (and add `localhost:8806=host.docker.internal:8806`
   to the CMS's `LOCAL_PLUGIN_ROUTES`, with `HOST=172.17.0.1` in `.env`), or
   serve it behind HTTPS on a public hostname.
2. **Move the tenant record.** If this plugin was previously enrolled on Cloudflare, copy its record with workerd stopped (or re-enroll from the CMS):

   ```bash
   # where Cloudflare credentials are available, using wrangler.toml:
   npx wrangler kv key get --remote --binding TENANTS "tenant:https://cms.example.com" > tenant.json
   # on the server:
   npx wrangler kv key put --local -c wrangler.selfhost.toml --binding TENANTS \
     "tenant:https://cms.example.com" "$(cat tenant.json)" && rm tenant.json
   ```
3. **Call the CMS directly.** Put the CMS's public origin and its local
   listening address in `.env`, then regenerate:

   ```bash
   CMS_ORIGIN=https://cms.example.com
   CMS_LOCAL_ADDRESS=127.0.0.1:8787
   ```

   Calls to that origin then go straight to the local port with
   `CF-Connecting-IP: 127.0.0.1`.
4. **Keep it running**, for example with systemd:

   ```ini
   [Service]
   WorkingDirectory=/var/www/worker-cms-plugins/google-sheet
   EnvironmentFile=/var/www/worker-cms-plugins/google-sheet/.env
   Environment=CRON_SECONDS=0
   ExecStart=/var/www/worker-cms-plugins/google-sheet/scripts/workerd.sh
   Restart=always
   ```

Differences from Cloudflare:

- **Webhook callbacks** from Google Apps Script still need a public hostname pointing at this port.
- **Outbound fetches reach public addresses only**, apart from the `CMS_LOCAL_ADDRESS` route.
