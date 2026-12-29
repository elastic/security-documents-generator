# Entity Store Commands

## `entity-resolution-demo`

Load sample data for entity resolution demos.

### Usage

```bash
yarn start entity-resolution-demo [options]
```

### Options

- `--mini`: Load a smaller dataset
- `--delete`: Delete old data before loading
- `--keep-emails`: Keep email variants disabled
- `--space <space>`: Kibana space (default: `default`)

## `entity-store`

Interactive Entity Store generation flow.

### Usage

```bash
yarn start entity-store [--space <space>]
```

### Prompts

- Generation options (seed, criticality, risk engine, rule, agents, API enrichment)
- Entity counts (users, hosts, services, generic entities)
- Event offset hours
- Seed value (optional)

## `quick-entity-store`

Create a default Entity Store dataset without interactive prompts.

### Usage

```bash
yarn start quick-entity-store [--space <space>]
```

### Defaults

- 10 users, 10 hosts, 10 services, 10 generic entities
- Includes asset criticality, risk engine, and rule setup

## `clean-entity-store`

Clean Entity Store data and related generated artifacts.

### Usage

```bash
yarn start clean-entity-store
```

## `risk-score-v2`

End-to-end Entity Store V2 risk scoring test flow with optional interactive follow-on actions.

### Usage

```bash
yarn start risk-score-v2 [options]
```

### Common options

- `--entity-kinds <kinds>`: `host,idp_user,local_user,service`
- `--users <n>`, `--hosts <n>`, `--local-users <n>`, `--services <n>`
- `--alerts-per-entity <n>`
- `--alert-risk-score-min <n>`: minimum `kibana.alert.risk_score` per alert, 0–100 (default `20`)
- `--alert-risk-score-max <n>`: maximum `kibana.alert.risk_score` per alert, 0–100 (default `100`)
- `--seed-source <source>`: `basic|org`
- `--perf`: high-volume preset
- `--no-setup`, `--no-criticality`, `--no-watchlists`, `--no-alerts`
- `--follow-on` / `--no-follow-on`: enable or skip interactive post-run action menu
- phase2 relationships are enabled by default
- `--no-phase2`: disable relationship + entity-resolution flows throughout the command
- `--no-resolution`: disable resolution linking when `--phase2` is enabled
- propagation ownership links are enabled by default when phase2 is on
- `--no-propagation`: disable ownership relationship writes when `--phase2` is enabled
- `--resolution-group-rate <n>`: default `0.2`
- `--avg-aliases-per-target <n>`: default `2`
- `--ownership-edge-rate <n>`: default `0.3`
- `--table-page-size <n>`: rows per page in summary tables
- `--dangerous-clean`: clear alerts, entity docs, risk-score docs, and risk lookup docs in target space before run
- `--debug-resolution`: enable verbose resolution diagnostics (relationship sync/read traces)

### Follow-on actions

After the initial summary (TTY mode), you can choose:

- reset to zero (delete seeded alerts, rerun maintainer)
- post more alerts (same seeded entities, rerun maintainer)
- remove modifiers (clear watchlists and criticality, rerun maintainer)
- re-apply modifiers (new watchlists and criticality, rerun maintainer)
- refresh table (no data mutations; re-read latest risk/entity docs)
- run maintainer and refresh table (no data mutations beyond maintainer recalculation)
- graph summary (prints resolution groups, ownership edges, sampled resolution group sizes)
- explain resolution score for a single target (prints synthetic resolution key + contributors)
- link aliases / unlink entities in resolution groups
- mutate ownership links, clear all relationships, reapply default relationship topology

Each action prints a compact before/after comparison table with score, level, modifier, and relationship deltas.
The command also prints a dedicated **resolution scorecard** (with synthetic `resolution_key`) so parent-anchored resolution scores are visible and referenceable.

### Phase 2 sensible defaults

When phase2 is enabled (default) and no topology overrides are provided:

- resolution targets are generated with `resolution-group-rate=0.2`
- aliases are assigned with `avg-aliases-per-target=2`
- ownership links use `ownership-edge-rate=0.3` (only with `--propagation`)
- summary table page size defaults to `30` rows

## `seed-risk-score-history`

Populate `risk-score.risk-score-<space>` with two backdated batches to drive the **Risk Movers** and **Newly High/Critical** tiles on the EA home page. Reads entities already in the entity store and writes synthetic scoring runs at controllable timestamps.

### Usage

```bash
yarn start seed-risk-score-history [options]
```

### Options

- `--space <space>`: Kibana space ID (default `default`)
- `--count <n>`: max entities to use per entity type — user, host, and service (default `10`)
- `--today-hours <n>`: hours ago for the "today" batch (default `2`)
- `--movers <n>`: entities guaranteed to have score delta ≥15 between batches (default `3`)
- `--newly-high <n>`: entities that move from Low/Moderate → High/Critical between batches (default `2`)
- `--clean`: delete previously-seeded docs before writing — prevents count inflation on re-runs. Safe alongside real risk engine data: only removes docs with the deterministic IDs this command assigns, not auto-ID'd docs written by the risk engine.

### Scenario assignment

Entities are assigned scenarios in order:

Boundary docs are written at 25h, 169h, and 721h ago so the Risk Movers tile sees a valid "before" score regardless of whether the user selects the 24h, 7d, or 30d view.

| Scenario     | Boundary score              | Today score           | Drives tile |
| ------------ | --------------------------- | --------------------- | ----------- |
| `newly_high` | 5–65 (Unknown/Low/Moderate) | 72–98 (High/Critical) | Newly H/C   |
| `mover`      | 5–65 (Unknown/Low/Moderate) | 80–98 (High/Critical) | Risk Movers |
| `stable`     | 5–95                        | boundary ± 5          | —           |

### Example

```bash
# Requires entities to be in the store first (run risk-score-v2 if needed)
yarn start seed-risk-score-history --space default --count 10 --movers 4 --newly-high 3
```

## `seed-risk-posture`

Seed a small, consistent dataset for the **Risk posture** chart. The chart counts entities at each risk level over the 24h, 7d and 30d presets, reading the newest risk document in the two hours before each point (every 3 hours for 24h, every day for 7d and 30d). The rightmost point is the live entity store count.

Nothing else in this repo writes that shape. `seed-risk-score-history` writes four documents per entity for the Risk Movers tile, with no alerts or watchlist modifier behind the score.

This command writes all four places a real scoring run would:

- Entity store documents, including the current risk level. Three entities have no score.
- An hourly document in `risk-score.risk-score-<space>` for the last 30 days. Each document lists the alerts that counted for that hour and, when the entity is on a watchlist, the watchlist modifier.
- Those alerts, in the alerts index, with the same ids the risk documents point at.
- Two watchlists, created through Kibana. Members are assigned through the watchlist API, which writes the watchlist index and `entity.attributes.watchlists`. Re-running replaces only this command's own documents.

Each spike is a hill. An entity's score follows a raised cosine from its baseline up to a peak and back down. The entities peak on different days, packed toward the middle of the hill, and the ones at the ends peak lower, so the count above a level rises and falls instead of holding a flat top. The steady High entities also drift, so a quiet week is a wave rather than a straight line.

Default hills:

| Where                                        | Shape                                         | What changed the level                                                                                                                   |
| -------------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 24h, centered 18h ago, 10h wide              | A short High bump between the daily points    | Credential-dumping alerts. The 7d and 30d views do not sample this window.                                                               |
| 7d and 30d, centered 4 days ago, 3 days wide | A small High wave                             | Alerts stay Moderate. The **Risk posture departing** watchlist (modifier 2) crosses into High near the top. Those hosts are still on it. |
| 30d, centered 16 days ago, 4 days wide       | A rounded hill, Critical only on the peak day | Exfiltration alerts. The days on either side are High, so Critical is a cap on the tip.                                                  |
| The right edge, tip 4h ahead, 60h wide       | Still climbing at now                         | Alerts climb into High. The **Risk posture active incident** watchlist makes the tip Critical. Those hosts are still on it.              |

### Usage

```bash
yarn start seed-risk-posture [--space <space>] [--wobble <points>] [--spike <spec> ...]
```

`--spike` replaces the default hills. Repeat it for more than one. The spec is `<when>:<width>:<entities>:<peakScore>[:departing|incident]`.

- `when` is the center of the hill: `24h`, `7d`, `30d`, `now`, or a time like `16d` or `8h`. A negative time, like `-4h`, puts the tip in the future so the chart is still climbing
- `width` is the full rise and fall, like `6d` or `12h`
- `entities` is how many entities climb the hill
- `peakScore` is the alert score at the tip, from 0 to 100, before a watchlist modifier
- `departing` or `incident` puts them on that watchlist (modifier 2) for the whole history

```bash
# One wide Critical hill 12 days ago, and a climb that is still rising
yarn start seed-risk-posture \
  --spike 12d:8d:8:94 \
  --spike now:2d:6:86:incident

# Flat baseline, no drift
yarn start seed-risk-posture --wobble 0
```

`--wobble` is how far the steady High entities drift, in score points (default 8, max 40).

Entity Store must already be installed in the space, and the risk score index must exist (run the risk engine once, or `risk-score-v2`). The command prints the Critical/High count at every chart point, oldest first.
