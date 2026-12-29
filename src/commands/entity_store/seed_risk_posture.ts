import { createHash } from 'crypto';
import { log } from '../../utils/logger.ts';
import { bulkUpsert } from '../shared/elasticsearch.ts';
import { getEsClient } from '../utils/indices.ts';
import { getAlertIndex } from '../../utils/get_alert_index.ts';
import createAlerts from '../../generators/create_alerts.ts';
import {
  assignWatchlistEntities,
  createWatchlist,
  deleteWatchlist,
  listWatchlists,
} from '../../utils/kibana_api.ts';
import {
  FIRST_SEEN_HOURS_AGO,
  HISTORY_HOURS,
  HOUR_MS,
  alertsFor,
  assertPosturePlan,
  buildEntities,
  contributionScore,
  formatPosturePreview,
  resolveCohorts,
  scoreAt,
  type AlertSpec,
  type PostureEntity,
  type PosturePlanOptions,
  type ScoreSnapshot,
  type WatchlistPlan,
} from './risk_posture_plan.ts';

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

const severityOf = (riskScore: number): 'low' | 'medium' | 'high' | 'critical' => {
  if (riskScore >= 90) return 'critical';
  if (riskScore >= 70) return 'high';
  if (riskScore >= 40) return 'medium';
  return 'low';
};

const alertDocId = (space: string, entity: PostureEntity, alert: AlertSpec): string =>
  `seed-posture-${space}-${entity.entityId}-${alert.key}`;

const riskDocId = (space: string, entity: PostureEntity, hoursAgo: number): string =>
  `seed-posture-${space}-${entity.entityId}-h${hoursAgo}`;

const entityIndexName = async (space: string): Promise<string> => {
  const alias = `.entities.v2.latest.security_${space}`;
  const client = getEsClient();
  try {
    const aliasInfo = await client.indices.getAlias({ name: alias });
    const index = Object.keys(aliasInfo)[0];
    if (index) return index;
  } catch {
    // The message below covers a missing alias and an empty one.
  }
  throw new Error(
    `Entity store alias ${alias} was not found. Install Entity Store in the "${space}" space before seeding the risk posture chart.`,
  );
};

// `_id` cannot be used in a prefix query. These ids are deterministic, so delete them directly.
const deleteOwnDocs = async (index: string, ids: string[]) => {
  const client = getEsClient();
  const chunkSize = 5_000;
  for (let start = 0; start < ids.length; start += chunkSize) {
    await client.deleteByQuery({
      index,
      ignore_unavailable: true,
      refresh: true,
      conflicts: 'proceed',
      query: { ids: { values: ids.slice(start, start + chunkSize) } },
    });
  }
};

// Re-runs change which entities are on a watchlist. The assign API only adds, so drop this
// command's previous memberships first. The assign that follows writes the current ones.
const deleteOwnWatchlistMembers = async (space: string) => {
  const client = getEsClient();
  await client.deleteByQuery({
    index: `.entity_analytics.watchlists.${space}`,
    ignore_unavailable: true,
    refresh: true,
    conflicts: 'proceed',
    query: {
      bool: {
        should: [
          { prefix: { 'entity.id': 'user:posture-' } },
          { prefix: { 'entity.id': 'host:posture-' } },
        ],
        minimum_should_match: 1,
      },
    },
  });
};

const deleteOwnEntities = async (index: string) => {
  const client = getEsClient();
  await client.deleteByQuery({
    index,
    ignore_unavailable: true,
    refresh: true,
    conflicts: 'proceed',
    query: {
      bool: {
        should: [
          { prefix: { 'entity.id': 'user:posture-' } },
          { prefix: { 'entity.id': 'host:posture-' } },
        ],
        minimum_should_match: 1,
      },
    },
  });
};

const writeInChunks = async (operations: unknown[]) => {
  const chunkSize = 2_000;
  for (let start = 0; start < operations.length; start += chunkSize) {
    await bulkUpsert({ documents: operations.slice(start, start + chunkSize), refresh: false });
  }
};

const currentRisk = (entity: PostureEntity) => {
  const current = scoreAt(entity, 0);
  if (!current) return undefined;
  return {
    calculated_level: current.level,
    calculated_score_norm: current.scoreNorm,
    calculated_score: current.alerts.reduce(
      (sum, alert, position) => sum + contributionScore(alert.riskScore, position),
      0,
    ),
  };
};

const buildEntityDoc = (entity: PostureEntity, now: number, watchlistIds: Map<string, string>) => {
  const nowIso = new Date(now).toISOString();
  const firstSeen = new Date(now - FIRST_SEEN_HOURS_AGO * HOUR_MS).toISOString();
  const risk = currentRisk(entity);
  const watchlistId = entity.cohort.watchlist
    ? watchlistIds.get(entity.cohort.watchlist.name)
    : undefined;
  const attributes = watchlistId ? { attributes: { watchlists: [watchlistId] } } : {};
  const lifecycle = { first_seen: firstSeen, last_activity: nowIso, last_seen: nowIso };

  if (entity.kind === 'host') {
    return {
      '@timestamp': nowIso,
      host: { name: entity.name, id: entity.name },
      event: { module: 'okta', dataset: 'okta.system' },
      entity: {
        lifecycle,
        EngineMetadata: { Type: 'host', UntypedId: entity.name },
        name: entity.name,
        source: 'okta',
        id: entity.entityId,
        type: 'Host',
        ...(risk ? { risk } : {}),
        ...attributes,
      },
    };
  }

  return {
    '@timestamp': nowIso,
    data_stream: { dataset: 'okta.system' },
    event: { kind: 'asset', module: 'okta', category: 'iam', type: 'user', dataset: 'okta.system' },
    user: {
      name: entity.name,
      id: `posture-${entity.cohort.id}-${entity.index}`,
      email: entity.email,
    },
    entity: {
      lifecycle,
      EngineMetadata: { Type: 'user', UntypedId: `${entity.email}@okta` },
      confidence: 'high',
      namespace: 'okta',
      name: entity.name,
      source: 'okta',
      id: entity.entityId,
      type: 'Identity',
      ...(risk ? { risk } : {}),
      ...attributes,
    },
  };
};

const buildAlertDoc = (
  entity: PostureEntity,
  alert: AlertSpec,
  space: string,
  now: number,
): { _id: string; doc: Record<string, unknown> } => {
  const timestamp = now - alert.hoursAgo * HOUR_MS;
  const severity = severityOf(alert.riskScore);
  const doc = createAlerts(
    {
      'kibana.alert.uuid': alertDocId(space, entity, alert),
      'kibana.alert.risk_score': alert.riskScore,
      'kibana.alert.rule.risk_score': alert.riskScore,
      'kibana.alert.rule.name': alert.ruleName,
      'kibana.alert.severity': severity,
      'kibana.alert.rule.severity': severity,
      'kibana.alert.entity.id': entity.entityId,
      '@timestamp': timestamp,
    },
    {
      userName: entity.kind === 'user' ? entity.name : 'posture-user',
      hostName: entity.kind === 'host' ? entity.name : 'posture-workstation',
      space,
      timestamp,
      ruleName: alert.ruleName,
    },
  );
  return { _id: alertDocId(space, entity, alert), doc };
};

const buildInputs = (
  entity: PostureEntity,
  snapshot: ScoreSnapshot,
  space: string,
  alertIndex: string,
  now: number,
) =>
  snapshot.alerts.map((alert, position) => ({
    id: alertDocId(space, entity, alert),
    index: alertIndex,
    description: `Alert from Rule: ${alert.ruleName}`,
    category: 'category_1',
    risk_score: alert.riskScore,
    timestamp: new Date(now - alert.hoursAgo * HOUR_MS).toISOString(),
    contribution_score: contributionScore(alert.riskScore, position),
    entity_id: entity.entityId,
  }));

const buildRiskDoc = (
  entity: PostureEntity,
  snapshot: ScoreSnapshot,
  hoursAgo: number,
  space: string,
  alertIndex: string,
  watchlistIds: Map<string, string>,
  now: number,
) => {
  const inputs = buildInputs(entity, snapshot, space, alertIndex, now);
  const calculatedScore = inputs.reduce((sum, input) => sum + input.contribution_score, 0);
  const watchlistId = snapshot.watchlist ? watchlistIds.get(snapshot.watchlist.name) : undefined;
  const modifiers =
    snapshot.watchlist && watchlistId
      ? [
          {
            type: 'watchlist',
            subtype: snapshot.watchlist.name,
            modifier_value: snapshot.watchlist.riskModifier,
            contribution: snapshot.watchlistContribution,
            metadata: { watchlist_id: watchlistId },
          },
        ]
      : [];
  const timestamp = new Date(now - hoursAgo * HOUR_MS).toISOString();
  return {
    _id: riskDocId(space, entity, hoursAgo),
    doc: {
      '@timestamp': timestamp,
      event: { ingested: timestamp },
      [entity.kind]: {
        name: entity.entityId,
        risk: {
          calculated_score: calculatedScore,
          calculated_score_norm: snapshot.scoreNorm,
          calculated_level: snapshot.level,
          id_field: 'entity.id',
          id_value: entity.entityId,
          score_type: 'base',
          calculation_run_id: `seed-posture-${space}-h${hoursAgo}`,
          category_1_score: snapshot.baseScore,
          category_1_count: inputs.length,
          category_2_score: 0,
          category_2_count: 0,
          notes: [],
          inputs,
          modifiers,
        },
      },
    },
  };
};

const ensureWatchlist = async (plan: WatchlistPlan, space: string): Promise<string> => {
  const listed = await listWatchlists(space);
  const existing = Array.isArray(listed) ? listed : [];
  const found = existing.find((watchlist) => watchlist.name === plan.name);
  if (found?.id && found.riskModifier === plan.riskModifier) {
    log.info(`Reusing watchlist "${plan.name}" (${found.id}), modifier ${plan.riskModifier}.`);
    return found.id;
  }
  if (found?.id) {
    log.info(
      `Replacing watchlist "${plan.name}": its modifier is ${found.riskModifier}, this seed needs ${plan.riskModifier}.`,
    );
    await deleteWatchlist({ id: found.id, space });
  }
  const created = await createWatchlist({
    name: plan.name,
    riskModifier: plan.riskModifier,
    space,
  });
  if (!created.id) throw new Error(`Watchlist "${plan.name}" was created without an id`);
  log.info(`Created watchlist "${plan.name}" (${created.id}), modifier ${plan.riskModifier}.`);
  return created.id;
};

const writeWatchlistMembership = async (
  index: string,
  watchlist: { id: string; name: string },
  entities: PostureEntity[],
  now: number,
) => {
  const nowIso = new Date(now).toISOString();
  const operations = entities.flatMap((entity) => [
    { index: { _index: index, _id: `${watchlist.id}:${entity.entityId}` } },
    {
      '@timestamp': nowIso,
      event: { ingested: nowIso },
      entity: { id: entity.entityId, name: entity.name, type: entity.kind },
      labels: { sources: ['manual'], source_ids: ['manual'] },
      watchlist: { id: watchlist.id, name: watchlist.name },
    },
  ]);
  await writeInChunks(operations);
};

const assignMembers = async (
  watchlist: { id: string; name: string },
  entities: PostureEntity[],
  space: string,
  now: number,
) => {
  const euids = entities.map((entity) => entity.entityId);
  let assigned = false;
  try {
    const result = await assignWatchlistEntities({ watchlistId: watchlist.id, euids, space });
    assigned = result.successful === euids.length;
    log.info(
      `Watchlist "${watchlist.name}": assigned ${result.successful}/${result.total}` +
        ` (${result.not_found} not found, ${result.failed} failed).`,
    );
  } catch (error) {
    log.warn(
      `Watchlist assign API failed for "${watchlist.name}" (${error instanceof Error ? error.message : String(error)}). Writing the membership index directly.`,
    );
  }
  if (assigned) return;
  // The assign route writes `.entity_analytics.watchlists.<space>` and the entity attribute.
  // When it cannot see the entities, write that index here. The entity attribute is set below.
  await writeWatchlistMembership(`.entity_analytics.watchlists.${space}`, watchlist, entities, now);
  log.info(
    `Wrote ${entities.length} membership documents for "${watchlist.name}" to .entity_analytics.watchlists.${space}.`,
  );
};

// The assign API merges the watchlist onto the entity and can drop fields it did not send back.
// Put the current risk, which the chart's right edge reads, back afterwards.
const restoreCurrentRisk = async (entityIndex: string, entities: PostureEntity[]) => {
  const operations = entities.flatMap((entity) => {
    const risk = currentRisk(entity);
    if (!risk) return [];
    return [
      { update: { _index: entityIndex, _id: sha256(entity.entityId) } },
      { doc: { entity: { risk } } },
    ];
  });
  await writeInChunks(operations);
};

export interface SeedRiskPostureOptions extends PosturePlanOptions {
  space: string;
}

export const seedRiskPosture = async ({
  space,
  spikes,
  wobble,
}: SeedRiskPostureOptions): Promise<void> => {
  const entities = buildEntities(resolveCohorts({ spikes, wobble }));
  assertPosturePlan(entities);
  const now = Date.now();
  const scored = entities.filter((entity) => !entity.cohort.unscored);
  const entityIndex = await entityIndexName(space);
  const alertIndex = getAlertIndex(space);
  const riskIndex = `risk-score.risk-score-${space}`;
  const client = getEsClient();

  const watchlistIds = new Map<string, string>();
  for (const entity of scored) {
    const plan = entity.cohort.watchlist;
    if (!plan || watchlistIds.has(plan.name)) continue;
    watchlistIds.set(plan.name, await ensureWatchlist(plan, space));
  }

  log.info(`Clearing previous risk posture docs in "${space}"...`);
  await deleteOwnEntities(entityIndex);
  await deleteOwnWatchlistMembers(space);
  await deleteOwnDocs(
    riskIndex,
    scored.flatMap((entity) =>
      Array.from({ length: HISTORY_HOURS + 1 }, (_, hoursAgo) =>
        riskDocId(space, entity, hoursAgo),
      ),
    ),
  );
  await deleteOwnDocs(
    alertIndex,
    scored.flatMap((entity) => alertsFor(entity).map((alert) => alertDocId(space, entity, alert))),
  );

  log.info(`Writing ${entities.length} entities to ${entityIndex}...`);
  await writeInChunks(
    entities.flatMap((entity) => [
      { index: { _index: entityIndex, _id: sha256(entity.entityId) } },
      buildEntityDoc(entity, now, watchlistIds),
    ]),
  );
  await client.indices.refresh({ index: entityIndex });

  for (const [name, id] of watchlistIds) {
    const members = scored.filter((entity) => entity.cohort.watchlist?.name === name);
    await assignMembers({ id, name }, members, space, now);
  }
  await restoreCurrentRisk(entityIndex, entities);

  const alertOps = scored.flatMap((entity) =>
    alertsFor(entity).flatMap((alert) => {
      const built = buildAlertDoc(entity, alert, space, now);
      return [{ create: { _index: alertIndex, _id: built._id } }, built.doc];
    }),
  );
  log.info(`Writing ${alertOps.length / 2} alerts to ${alertIndex}...`);
  await writeInChunks(alertOps);

  const riskOps: unknown[] = [];
  for (const entity of scored) {
    for (let hoursAgo = 0; hoursAgo <= HISTORY_HOURS; hoursAgo++) {
      const snapshot = scoreAt(entity, hoursAgo);
      if (!snapshot) continue;
      const built = buildRiskDoc(entity, snapshot, hoursAgo, space, alertIndex, watchlistIds, now);
      riskOps.push({ create: { _index: riskIndex, _id: built._id } }, built.doc);
    }
  }
  log.info(
    `Writing ${riskOps.length / 2} hourly risk documents to ${riskIndex} ` +
      `(${HISTORY_HOURS + 1} hours × ${scored.length} scored entities)...`,
  );
  await writeInChunks(riskOps);
  await client.indices.refresh({ index: [entityIndex, alertIndex, riskIndex] });

  log.info(`\n${formatPosturePreview(entities)}`);
  log.info(
    `\nDone. Open Entity Analytics and switch the risk posture chart across 24h, 7d and 30d.`,
  );
};
