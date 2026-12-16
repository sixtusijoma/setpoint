# Deploy the shared Setpoint server

The Supabase project already exists. Name `setpoint`, ref `rdyjczebydnmfvbgylya`. This repo does not deploy it. Apply the SQL, deploy the functions, and set the secrets after review. Do not commit secret values, and do not paste them into logs.

The server owns SwitchBot when the app is in live mode and `EXPO_PUBLIC_SUPABASE_URL` plus `EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY` are set. The token is stored in `private.switchbot_credentials` (written by the `credentials` function) or, if that row is empty, in the function secrets `SWITCHBOT_TOKEN` and `SWITCHBOT_SECRET`. Demo mode never calls the server. Live mode without those app env vars still uses the phone Keychain, so the app works before this deploy.

Every press from the app, the scheduler, and the MCP server goes through one press-session function. A single lease row expires, so a crash cannot lock the house forever.

## 1. Apply the database

From this repo, with the Supabase CLI logged in as an owner of the project:

```bash
supabase link --project-ref rdyjczebydnmfvbgylya
supabase db push
```

That applies `supabase/migrations/20261111120000_setpoint.sql`, `supabase/migrations/20261112120000_meter_import.sql`, `supabase/migrations/20261112180000_setpoint_change_pages.sql`, `supabase/migrations/20261113090000_history_windows.sql`, `supabase/migrations/20261118120000_system_mode.sql`, `supabase/migrations/20261125120000_schedule_event_mode.sql`, `supabase/migrations/20261205120000_mode_change_history.sql`, `supabase/migrations/20261207120000_change_entry_mode.sql`, and `supabase/migrations/20261215120000_change_step.sql`. The first creates the shared state row, the press lease, meter reads, setpoint changes, and the private credential table. The second adds an `origin` column (`live` or `import`) on meter reads, the `import_meter_reads` function, and `since` / `until` arguments on the history functions. The third adds an index on setpoint changes by time and the `list_setpoint_changes_page` function that the History list pages through. The fourth makes `list_meter_reads` start daily (86400 second) buckets at midnight Eastern Time instead of midnight UTC, and adds `meter_read_bounds`, which returns the first and last stored reading times. The fifth adds the thermostat mode, separate Heat and Cool setpoints, the mode-bot device slot, the press-step setting, and the bot battery cache. It copies the old single setpoint onto both modes and leaves the mode unknown. The sixth checks each object in `shared_state.events`: `mode` may be omitted or null, or one of `heat`, `cool`, and `off`. Schedule events stay in that JSON array. There is no separate events table. The seventh makes `setpoint_changes.setpoint` nullable and adds `from_mode` and `to_mode`. A temperature row still has a setpoint and leaves from_mode and to_mode empty. A mode row stores the mode it left and the mode it entered, and has no temperature, so Off can be logged. `insert_setpoint_change` takes the two modes. `list_setpoint_changes` and `list_setpoint_changes_page` return them as `fromMode` and `toMode`. The eighth adds `mode`. A temperature row stores the thermostat mode it was written in (`heat`, `off`, or `cool`), or null when that mode is not known. Rows already stored take that mode from the latest mode-change row at or before them, and stay null when there is no such row. The ninth adds `step` on the history lists: the degree difference from the previous temperature row in the same mode, or null for the first row in that mode and for a mode-change row. Row level security is on and there are no anon policies. The functions run as the owner and are granted to `service_role` only.

## 2. Set function secrets

Set these names in the function secret store. Do not put the values in the repo.

- `SWITCHBOT_TOKEN`
- `SWITCHBOT_SECRET`
- `SETPOINT_APP_KEY`
- `SETPOINT_MCP_KEY`
- `CRON_SECRET`

`SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` are injected by the platform. The service role key stays on the server. The app never sees it.

`SETPOINT_APP_KEY` is the private key the phone sends. The function hashes it with SHA-256 at startup and keeps that hash for comparisons. The raw value is not copied onto the request environment object. Do not put this key in `EXPO_PUBLIC_*`, the app bundle, or a log.

Optional: `SETPOINT_WEB_ORIGIN`, an exact browser origin such as `http://127.0.0.1:43117`. Leave it unset for the native app. The functions do not send `Access-Control-Allow-Origin: *`.

```bash
supabase secrets set SWITCHBOT_TOKEN SWITCHBOT_SECRET SETPOINT_APP_KEY SETPOINT_MCP_KEY CRON_SECRET
```

The CLI prompts for the values. `SWITCHBOT_TOKEN` and `SWITCHBOT_SECRET` can be omitted when the phone will upload them through Settings. The scheduler still needs one of the two sources before it can press. Generate `SETPOINT_APP_KEY` yourself and enter the same value once in the app. It is stored in the device secure store, not in the Expo project.

## 3. Deploy the functions

`supabase/config.toml` sets `verify_jwt = false` for every function. Each function checks its own credential in one helper:

- App functions (`state`, `press`, `recalibrate`, `session`, `history`, `import-meter`, `credentials`, `devices`, and `meter` when the phone calls it) require the header `x-setpoint-app-key`. The helper hashes that header and compares it to the stored hash of `SETPOINT_APP_KEY` in constant time. A missing or wrong key returns 401. The public anon key is not enough.
- `import-meter` is `POST`. Send JSON `{ "csv": "<file text>" }` or a raw `text/csv` body. It returns `{ "inserted", "duplicates", "skipped", "firstAt", "lastAt", "skipReasons" }`. `skipReasons` lists up to three sample reasons when `skipped` is greater than 0. It uses the existing `SETPOINT_APP_KEY`. It does not add a secret. `tick` and `prune` stay on `CRON_SECRET`. `mcp` stays on `SETPOINT_MCP_KEY`.
- `history` takes `?span=day|week|month|year` and returns `{ "changes", "samples" }` for that many days back from now, as before. With both `since` and `until` (ISO timestamps, `since` first, 800 days at most) it returns `{ "since", "until", "bucketSeconds", "samples", "changes", "firstAt", "lastAt" }` for exactly that window. `bucketSeconds` is the averaging size the server chose (5 minutes for a day up to one Eastern Time day for windows over 120 days). `firstAt` and `lastAt` are the first and last stored readings, or `null` when there are none. Passing only one of `since` and `until`, or a range that does not parse, returns 400. `span` is ignored when `since` and `until` are present. The History chart sends the whole Eastern Time days it shows. `?view=changes&limit=20&cursor=<nextCursor>` returns one page of setpoint changes, newest first, as `{ "changes", "nextCursor" }`. `limit` is 1 to 100 and defaults to 20. Pass the previous `nextCursor` to get older changes. It is `null` on the last page. A cursor that does not decode returns 400.
- `meter` also accepts `x-setpoint-cron-secret` so the ten-minute job can keep running. A phone call still needs the app key.
- `tick` and `prune` accept only `x-setpoint-cron-secret` matching `CRON_SECRET`.
- `mcp` requires `Authorization: Bearer` to match `SETPOINT_MCP_KEY`. The app key does not open it.

```bash
supabase functions deploy state
supabase functions deploy press
supabase functions deploy recalibrate
supabase functions deploy session
supabase functions deploy tick
supabase functions deploy meter
supabase functions deploy history
supabase functions deploy import-meter
supabase functions deploy credentials
supabase functions deploy devices
supabase functions deploy prune
supabase functions deploy mcp
supabase functions deploy set-mode
supabase functions deploy recalibrate-mode
```

### Upgrading a project that already runs

Up and down on History rows need `supabase db push` for `20261215120000_change_step.sql`, then:

```bash
supabase functions deploy history
```

Run the migration first. It replaces `list_setpoint_changes` and `list_setpoint_changes_page`. `step` is the degrees moved from the previous temperature row in the same mode. The first row in a mode, and every mode-change row, has a null step. `history` puts `step` on the paged list. The chart window and MCP `room_history` return that SQL as stored, so they include `step` after the migration. Do not publish an EAS update for the server change alone. An older app ignores `step`.

Temperature rows that name the thermostat mode need `supabase db push` for `20261207120000_change_entry_mode.sql`, then:

```bash
supabase functions deploy press
supabase functions deploy mcp
supabase functions deploy tick
supabase functions deploy recalibrate
supabase functions deploy history
```

Run the migration first. It adds `setpoint_changes.mode` and fills older temperature rows from the latest mode-change row at or before the same time, including a temperature row written in that same save. Rows with no earlier mode change stay empty. `press` records the mode for app presses, including a temperature change that was waiting behind a mode change. `mcp` records it for `set_to` and `nudge`, and `room_history` returns it. `tick` records it for a schedule temperature change. `recalibrate` records the mode active after the save. `history` returns `mode` on the chart window and the paged list. Mode-change rows are unchanged. Do not publish an EAS update for the server change alone. An older app still lists the rows and omits the mode.

Mode changes in History need `supabase db push` for `20261205120000_mode_change_history.sql`, then:

```bash
supabase functions deploy set-mode
supabase functions deploy mcp
supabase functions deploy tick
supabase functions deploy recalibrate
supabase functions deploy recalibrate-mode
supabase functions deploy history
```

Run the migration first. `set-mode` logs each press from the mode button, including a switch to Off. `mcp` logs `set_mode`, and `recalibrate` / `recalibrate_mode` when the mode actually changes. `tick` logs a schedule event that switches mode. `history` returns those rows to the chart and the change list. Off rows have no temperature. Temperature rows are unchanged. The other functions bundle the same server code, but their behavior did not change, so they do not need a redeploy. Do not publish an EAS update for the server change alone. An older app still lists temperature rows and shows a mode row's label. The line under that label starts with a bare ° until the app that knows mode rows is installed.

Optional thermostat mode on a schedule event needs `supabase db push` for `20261125120000_schedule_event_mode.sql`, then `supabase functions deploy tick` and `supabase functions deploy mcp`. The migration adds a check on `shared_state.events`. `tick` switches the thermostat when a due event includes `mode`, then sets that mode's temperature. `mcp` accepts and returns `mode` on `edit_schedule` and `show_schedule`. `state` already stores the events JSON as given, so it does not need a redeploy for the field to round-trip. Do not publish an EAS update for this server change. An older app still saves events without `mode`, and those events leave the thermostat mode alone.

Recording the mode and both Heat and Cool setpoints in one Recalibrate save needs `supabase functions deploy recalibrate` and `supabase functions deploy mcp`. No migration. An older app still sends `{ "temperatureF" }` and that still updates only the active setpoint. A new app sends `mode`, `heatF`, and `coolF` in that same request. An older `recalibrate` function answers the new body with 400 until these two functions are deployed. `recalibrate-mode` is unchanged.

Thermostat mode and bot batteries need `supabase db push` first, for `20261118120000_system_mode.sql`. It adds `system_mode`, `heat_setpoint`, `cool_setpoint`, and `battery_cache`, copies the existing setpoint onto both Heat and Cool, and leaves the mode `unknown` until someone names it. Then redeploy `state`, `press`, `recalibrate`, `tick`, `meter`, `mcp`, `set-mode`, and `recalibrate-mode`. `set-mode` and `recalibrate-mode` are new. The others changed because presses, the scheduler, meter reads, and MCP status now use the active mode's setpoint and the battery cache. `session`, `credentials`, `devices`, `history`, `import-meter`, and `prune` do not need a redeploy for this change. An old `press` function, talking to the new database while the mode is still unknown, writes a temperature change onto both Heat and Cool and then clears the mirrored active setpoint. The numbers stay. After the new `press` is deployed, temperature changes refuse until the mode is Heat or Cool.

Browsing older History windows (the arrows, the date picker, and the Year span) needs `supabase db push` (for `20261113090000_history_windows.sql`), then `supabase functions deploy history` and `supabase functions deploy mcp`. Run the migration first: `history` and `mcp` call `meter_read_bounds` and the Eastern Time daily buckets. `mcp` changed because `room_history` now takes `span: "year"` and its long ranges use the same Eastern Time days. The other functions bundle the shared code but their behavior did not change, so they do not need a redeploy. An app build with these windows still works against an older `history` function for the current day, week, and month. Older windows and the Year span show an error that asks for the redeploy.

The paged setpoint change list needs `supabase db push` (for `20261112180000_setpoint_change_pages.sql`) and then `supabase functions deploy history`. The other functions bundle the same shared server code, but their behavior did not change, so they do not need a redeploy. The MCP `room_history` tool is unchanged. Run the migration first: a `history` function deployed before it still answers `?span=` requests, but `?view=changes` fails until the database function exists. An app build that pages the list still works against an older `history` function. It gets every change in one response and shows the end of the list.

## 4. Schedule the jobs

Store two Vault secrets, then run `supabase/cron.sql` in the SQL editor.

- `setpoint_functions_base`: `https://rdyjczebydnmfvbgylya.supabase.co/functions/v1` (no trailing slash)
- `setpoint_cron_secret`: the same value as `CRON_SECRET`

```sql
select vault.create_secret('https://rdyjczebydnmfvbgylya.supabase.co/functions/v1', 'setpoint_functions_base');
select vault.create_secret('<the CRON_SECRET value>', 'setpoint_cron_secret');
```

Replace the cron secret placeholder in the editor. Do not save that statement.

Then run the contents of `supabase/cron.sql`. It enables `pg_cron` and `pg_net` and schedules:

| Job | When | Function |
| --- | --- | --- |
| `setpoint-schedule-tick` | every minute | `POST /tick` |
| `setpoint-meter-read` | every 10 minutes | `POST /meter` |
| `setpoint-prune-reads` | 04:15 UTC daily | `POST /prune` |

The tick honors skips, run-now done marks, catch-up (latest due target only), and holds. It presses only when shared mode is `live`. The meter job stores temperature, humidity, and CO2. The prune job keeps live raw reads for 30 days, then rolls those into hourly averages. Live hourly rows older than 400 days are deleted. Rows imported from a meter CSV stay as raw readings and are not rolled or deleted.

The phone also requests a meter read when the app opens.

## 5. Point the app at the project

```bash
EXPO_PUBLIC_SUPABASE_URL=https://rdyjczebydnmfvbgylya.supabase.co
EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY=<the public anon key>
```

Use the public anon key, the same value the edge runtime sees as `SUPABASE_ANON_KEY`. It is a public client key, not the service role key, and it does not authorize the functions. The first launch asks for `SETPOINT_APP_KEY` and stores it in the secure store. Settings can change or clear that key. Then enter the SwitchBot token and secret. That uploads them to the private table and switches the app to live mode only if the device list loads.

## 6. Connect an MCP client

URL:

```text
https://rdyjczebydnmfvbgylya.supabase.co/functions/v1/mcp
```

Header:

```text
Authorization: Bearer <SETPOINT_MCP_KEY>
```

Send JSON-RPC over HTTP `POST` with `Content-Type: application/json`. The function also accepts `Accept: application/json`. If the gateway asks for an `apikey` header, send the public anon key there. The function does not treat that header as the MCP secret.

Tools: `set_to`, `nudge`, `read_room`, `room_history` (`span` of `day`, `week`, `month`, or `year`, or both `since` and `until` as ISO timestamps, 800 days at most; ranges over 120 days come back as daily Eastern Time averages), `import_meter_csv` (`csv` is the CSV text; the result is the same summary as `import-meter`), `show_schedule` (each event is marked enabled or disabled), `edit_schedule` (pass `enabled` true or false to turn an event on or off without changing anything else; days can never be empty; re-enabling resets the catch-up cursor so missed occurrences are not replayed), `skip_wake` (pass `undoKey` to undo), `run_schedule_now` (refuses a disabled event), `set_mode_step` (`step` is 1 or 2, how many modes one Mode bot press moves; the other settings stay as they are), `recalibrate` (corrects the mode and the stored Heat and Cool setpoints in one call, presses nothing; pass any of `mode`, `heatF`, and `coolF`, and omitted fields stay as they are. `temperatureF` still corrects only the active setpoint), `status` (includes `modeStep`). Deploy `mcp` after this tool is reviewed.

A client starts with `initialize`, then `notifications/initialized`, then `tools/list` and `tools/call`.

## Local tests

Docker was not available in the environment that added this server, so the suite does not boot the Supabase CLI stack. `npm test` loads the migrations into PGlite and runs the press lease, the scheduler, skips, run-now, meter prune, CSV import, history ranges and windows (including daylight saving days and daily Eastern Time buckets), setpoint change pages, mode-change rows, and the MCP tools against those rows. The edge entrypoints are thin wrappers around the same handlers.
