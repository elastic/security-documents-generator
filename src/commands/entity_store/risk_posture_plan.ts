/**
 * The shape of the data behind the Risk posture chart.
 *
 * The chart samples the risk score history. A 24h view reads one point every 3 hours, and the 7d
 * and 30d views read one point a day. Each point keeps the newest risk document in the two hours
 * before that moment, and the area chart draws a straight line between those points. A cohort that
 * jumps to a level together and stays there draws a rectangle. A hill draws a curve: each entity's
 * score rises and falls on a bell, and the entities peak a few hours apart, so the count of entities
 * above a level steps up and back down.
 *
 * History is written hourly. The level at each hour comes from that bell, then from the watchlist
 * modifier when the entity is on one. While the bell is up, the risk document lists the alerts that
 * fired at the start of the hill. The same score is written on the current entity.
 */

export const HOUR_MS = 3_600_000;

/** Hours of history to write: the oldest 30d point plus the two-hour window it reads. */
export const HISTORY_HOURS = 722;

/** Kibana risk levels. 20 / 40 / 70 / 90, same boundaries as getRiskLevel. */
export type RiskLevel = 'Unknown' | 'Low' | 'Moderate' | 'High' | 'Critical';

export const levelOf = (score: number): RiskLevel => {
  if (score >= 90) return 'Critical';
  if (score >= 70) return 'High';
  if (score >= 40) return 'Moderate';
  if (score >= 20) return 'Low';
  return 'Unknown';
};

/** The risk engine's bayesian modifier. A watchlist modifier is capped at 2 by the API. */
export const applyModifier = (score: number, modifier: number): number => {
  if (modifier === 1 || score >= 100) return Math.min(score, 100);
  const prior = score / (100 - score);
  const next = prior * modifier;
  return (100 * next) / (1 + next);
};

const round2 = (score: number): number => Math.round(score * 100) / 100;
const clampScore = (score: number): number => round2(Math.max(0, Math.min(100, score)));

export type EntityKind = 'user' | 'host';

export interface WatchlistPlan {
  name: string;
  /** 2 is the maximum the watchlist API accepts. */
  riskModifier: number;
}

/** A slow drift around the baseline, so a quiet week is not a flat line. */
export interface WanderPlan {
  /** Points added and subtracted. */
  amplitude: number;
  periodHours: number;
  phase: number;
}

/**
 * One entity's score follows a raised cosine from baseline up to `peakScore` and back down.
 * Entity peaks are packed within `staggerHours` of the center, so the count above a level forms a hill.
 */
export interface HillPlan {
  /** Hours before now at the middle of the hill, before per-entity stagger. */
  centerHoursAgo: number;
  /** Full width. The score is back to baseline at both edges. */
  widthHours: number;
  /** How far entity peaks spread on each side of the center, in hours. */
  staggerHours: number;
  /** Above 1 packs peaks toward the middle of the hill. 1 spreads them evenly. */
  cluster: number;
  /** Ends of the stagger peak this much shorter than the middle. 0 peaks everyone equally. */
  gainDrop: number;
  /** Normalized alert score at the tip, before the watchlist modifier. */
  peakScore: number;
  ruleName: string;
  alertRiskScore: number;
  alertCount: number;
}

export interface CohortPlan {
  id: string;
  kind: EntityKind;
  count: number;
  baselineScore: number;
  baselineRule: string;
  baselineAlertRiskScore: number;
  wander?: WanderPlan;
  hill?: HillPlan;
  /** Members stay on this watchlist for the whole history, and are assigned now. */
  watchlist?: WatchlistPlan;
  /** In the entity store with no risk score and no risk history. */
  unscored?: boolean;
}

const WATCHLIST_DEPARTING: WatchlistPlan = {
  name: 'Risk posture departing',
  riskModifier: 2,
};

const WATCHLIST_INCIDENT: WatchlistPlan = {
  name: 'Risk posture active incident',
  riskModifier: 2,
};

export interface SpikeSpec {
  /** Hours before now at the middle of the hill. 0 peaks at the right edge of the chart. */
  centerHoursAgo: number;
  widthHours: number;
  count: number;
  /** Normalized alert score at the tip, before a watchlist modifier. */
  peakScore: number;
  /** `departing` or `incident`. Members are assigned, and the modifier applies all history. */
  watchlist?: 'departing' | 'incident';
  /** How far peaks spread on each side of the center. Defaults to half the width. */
  staggerHours?: number;
  /** Above 1 packs peaks toward the middle. Defaults to 1.8. */
  cluster?: number;
  /** How much shorter the end peaks are, from 0 to 1. Defaults to 0.4. */
  gainDrop?: number;
}

const PRESET_CENTER: Record<string, number> = {
  now: 0,
  '24h': 18,
  '7d': 96,
  '30d': 16 * 24,
};

/** `now`, `24h`, `7d`, `30d`, `16d`, `12h`, or a number of hours. */
export const parseWhen = (token: string): number => {
  if (token in PRESET_CENTER) return PRESET_CENTER[token];
  return parseDurationHours(token, 'when');
};

const parseDurationHours = (token: string, label: string): number => {
  const match = /^(-?\d+(?:\.\d+)?)(h|d)$/.exec(token);
  if (match) return Math.round(parseFloat(match[1]) * (match[2] === 'd' ? 24 : 1));
  if (/^\d+$/.test(token)) return parseInt(token, 10);
  throw new Error(
    `${label} "${token}" is not a time. Use now, 24h, 7d, 30d, or a duration like 16d or 12h.`,
  );
};

/**
 * `<when>:<width>:<entities>:<peakScore>[:departing|incident]`
 * `when` is where the hill is centered. `width` is how long the rise and fall take.
 */
export const parseSpikeSpec = (spec: string): SpikeSpec => {
  const parts = spec.split(':').map((part) => part.trim());
  if (parts.length < 4 || parts.length > 5) {
    throw new Error(
      `Spike "${spec}" must be <when>:<width>:<entities>:<peakScore>[:departing|incident]. Example: 16d:6d:6:93`,
    );
  }
  const [when, width, countToken, peakToken, watchlistToken] = parts;
  const centerHoursAgo = parseWhen(when);
  const widthHours = parseDurationHours(width, 'width');
  const count = parseInt(countToken, 10);
  const peakScore = Number(peakToken);
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`Spike "${spec}": entities must be a positive integer.`);
  }
  if (!(widthHours > 0)) throw new Error(`Spike "${spec}": width must be greater than 0.`);
  if (!(peakScore >= 0 && peakScore <= 100)) {
    throw new Error(`Spike "${spec}": peak score must be between 0 and 100.`);
  }
  if (
    watchlistToken !== undefined &&
    watchlistToken !== 'departing' &&
    watchlistToken !== 'incident'
  ) {
    throw new Error(`Spike "${spec}": the last part must be departing or incident.`);
  }
  return {
    centerHoursAgo,
    widthHours,
    count,
    peakScore,
    watchlist: watchlistToken,
  };
};

const ruleForPeak = (peakScore: number): { ruleName: string; alertRiskScore: number } => {
  if (peakScore >= 90) return { ruleName: 'Data exfiltration to a rare host', alertRiskScore: 95 };
  if (peakScore >= 80) return { ruleName: 'Credential dumping tool', alertRiskScore: 88 };
  if (peakScore >= 70) return { ruleName: 'Suspicious PowerShell execution', alertRiskScore: 78 };
  return { ruleName: 'Anomalous login time', alertRiskScore: 60 };
};

const hillFromSpec = (spec: SpikeSpec): HillPlan => ({
  centerHoursAgo: spec.centerHoursAgo,
  widthHours: spec.widthHours,
  // Half the width, packed toward the middle, so the count above a level rises and falls
  // instead of holding flat while one entity enters and another leaves.
  staggerHours: spec.staggerHours ?? Math.round(spec.widthHours * 0.5),
  cluster: spec.cluster ?? 1.8,
  gainDrop: spec.gainDrop ?? 0.4,
  peakScore: spec.peakScore,
  alertCount: 3,
  ...ruleForPeak(spec.peakScore),
});

const watchlistByName = (name: SpikeSpec['watchlist']): WatchlistPlan | undefined => {
  if (name === 'departing') return WATCHLIST_DEPARTING;
  if (name === 'incident') return WATCHLIST_INCIDENT;
  return undefined;
};

/** The steady population. `wobble` is how far the High entities drift, in points. */
export const baselineCohorts = (wobble: number): CohortPlan[] => [
  {
    id: 'steady-high',
    kind: 'host',
    count: 8,
    baselineScore: 76,
    baselineAlertRiskScore: 76,
    baselineRule: 'Repeated failed logins',
    wander: { amplitude: wobble, periodHours: 72, phase: 0.4 },
  },
  {
    // Usually Moderate, and over the High line on the crests, which puts the small waves in the band.
    id: 'crest',
    kind: 'user',
    count: 3,
    baselineScore: 64,
    baselineAlertRiskScore: 64,
    baselineRule: 'Unusual process execution',
    wander: { amplitude: wobble, periodHours: 96, phase: 2.1 },
  },
  {
    id: 'steady-moderate',
    kind: 'user',
    count: 3,
    baselineScore: 52,
    baselineAlertRiskScore: 52,
    baselineRule: 'Uncommon destination port',
    wander: { amplitude: 6, periodHours: 200, phase: 1.1 },
  },
  {
    id: 'steady-low',
    kind: 'host',
    count: 3,
    baselineScore: 30,
    baselineAlertRiskScore: 30,
    baselineRule: 'New country login',
    wander: { amplitude: 5, periodHours: 180, phase: 0.2 },
  },
  {
    id: 'no-score',
    kind: 'user',
    count: 2,
    baselineScore: 0,
    baselineAlertRiskScore: 0,
    baselineRule: '',
    unscored: true,
  },
];

/**
 * Hills that read as curves on each preset. The 24h hill sits between the daily points, so the
 * 7d and 30d views do not catch it. The right edge is the rising side of a hill whose tip is
 * a few hours ahead.
 */
export const defaultSpikeSpecs = (): SpikeSpec[] => [
  { centerHoursAgo: 18, widthHours: 10, count: 3, peakScore: 84 },
  {
    centerHoursAgo: 96,
    widthHours: 72,
    count: 5,
    peakScore: 64,
    watchlist: 'departing',
    staggerHours: 24,
    cluster: 1,
    gainDrop: 0.3,
  },
  {
    centerHoursAgo: 16 * 24,
    widthHours: 96,
    count: 9,
    peakScore: 90,
    staggerHours: 48,
    cluster: 1.8,
    gainDrop: 0.4,
  },
  {
    centerHoursAgo: -4,
    widthHours: 60,
    count: 7,
    peakScore: 90,
    watchlist: 'incident',
    staggerHours: 24,
    cluster: 1,
    gainDrop: 0.3,
  },
];

export const cohortsFromSpikes = (spikes: SpikeSpec[], wobble: number): CohortPlan[] => [
  ...baselineCohorts(wobble),
  ...spikes.map((spec, index): CohortPlan => {
    const hill = hillFromSpec(spec);
    return {
      id: `hill-${index}`,
      kind: index % 2 === 0 ? 'user' : 'host',
      count: spec.count,
      // Sit below the level the hill is meant to cross, so the rise is the visible part.
      baselineScore: Math.min(48, spec.peakScore - 20),
      baselineAlertRiskScore: 45,
      baselineRule: 'Multiple failed MFA prompts',
      hill,
      watchlist: watchlistByName(spec.watchlist),
    };
  }),
];

export interface PosturePlanOptions {
  spikes?: SpikeSpec[];
  /** Drift of the steady High entities. Defaults to 8. */
  wobble?: number;
}

export const resolveCohorts = (options: PosturePlanOptions = {}): CohortPlan[] => {
  const wobble = options.wobble ?? 8;
  const spikes = options.spikes && options.spikes.length > 0 ? options.spikes : defaultSpikeSpecs();
  return cohortsFromSpikes(spikes, wobble);
};

/** Standing alert: old enough to cover every written hour, and newer than first_seen. */
export const STANDING_ALERT_HOURS_AGO = 40 * 24;
export const STANDING_ALERT_LOOKBACK_HOURS = 50 * 24;
export const FIRST_SEEN_HOURS_AGO = 45 * 24;

export interface PostureEntity {
  cohort: CohortPlan;
  /** Index within the cohort, stable across runs. */
  index: number;
  kind: EntityKind;
  name: string;
  /** Entity store id. Also the risk document id_value. */
  entityId: string;
  email?: string;
}

export const buildEntities = (cohorts: readonly CohortPlan[]): PostureEntity[] =>
  cohorts.flatMap((cohort) =>
    Array.from({ length: cohort.count }, (_, index) => {
      if (cohort.kind === 'host') {
        const name = `posture-host-${cohort.id}-${index}`;
        return { cohort, index, kind: 'host' as const, name, entityId: `host:${name}` };
      }
      const name = `posture-user-${cohort.id}-${index}`;
      const email = `${name}@example.com`;
      return {
        cohort,
        index,
        kind: 'user' as const,
        name,
        email,
        entityId: `user:${email}@okta`,
      };
    }),
  );

/** -1 at the first entity, 0 in the middle, 1 at the last. */
const staggerPosition = (entity: PostureEntity): number => {
  const slots = Math.max(entity.cohort.count - 1, 1);
  return (entity.index / slots - 0.5) * 2;
};

/** Where this entity's own hill is centered, after stagger. */
export const hillCenterFor = (entity: PostureEntity): number | null => {
  const hill = entity.cohort.hill;
  if (!hill) return null;
  const position = staggerPosition(entity);
  const packed = Math.sign(position) * Math.pow(Math.abs(position), hill.cluster);
  return hill.centerHoursAgo + hill.staggerHours * packed;
};

/**
 * The middle entity reaches the full peak. Entities toward the ends of the stagger reach less,
 * so fewer of them are above a level, and not on the same day.
 */
const entityPeakScore = (entity: PostureEntity): number => {
  const hill = entity.cohort.hill;
  if (!hill) return entity.cohort.baselineScore;
  const gain = 1 - Math.abs(staggerPosition(entity)) * hill.gainDrop;
  return entity.cohort.baselineScore + (hill.peakScore - entity.cohort.baselineScore) * gain;
};

export interface AlertSpec {
  /** Stable per entity and alert, so re-runs overwrite the same alert. */
  key: string;
  ruleName: string;
  riskScore: number;
  hoursAgo: number;
  lookbackHours: number;
}

export const alertsFor = (entity: PostureEntity): AlertSpec[] => {
  const { cohort } = entity;
  if (cohort.unscored) return [];
  const standing: AlertSpec = {
    key: 'standing',
    ruleName: cohort.baselineRule,
    riskScore: cohort.baselineAlertRiskScore,
    hoursAgo: STANDING_ALERT_HOURS_AGO,
    lookbackHours: STANDING_ALERT_LOOKBACK_HOURS,
  };
  const hill = cohort.hill;
  const center = hillCenterFor(entity);
  if (!hill || center === null) return [standing];
  // Fired at the older edge of this entity's hill and still in the window until the newer edge.
  const fire = Math.max(0, center + hill.widthHours / 2);
  const burst = Array.from({ length: hill.alertCount }, (_, index) => ({
    key: `burst-${index}`,
    ruleName: hill.ruleName,
    riskScore: hill.alertRiskScore - index,
    hoursAgo: fire,
    lookbackHours: hill.widthHours,
  }));
  return [standing, ...burst];
};

/** A scoring run at `hoursAgo` still sees this alert. */
export const alertCountsAt = (alert: AlertSpec, hoursAgo: number): boolean =>
  hoursAgo <= alert.hoursAgo && alert.hoursAgo - hoursAgo <= alert.lookbackHours;

/** 0 at the edges of the hill, 1 at this entity's peak. */
const bellAt = (entity: PostureEntity, hoursAgo: number): number => {
  const hill = entity.cohort.hill;
  const center = hillCenterFor(entity);
  if (!hill || center === null) return 0;
  const half = hill.widthHours / 2;
  const distance = Math.abs(hoursAgo - center);
  if (distance >= half) return 0;
  return 0.5 * (1 + Math.cos((Math.PI * distance) / half));
};

const wanderAt = (entity: PostureEntity, hoursAgo: number): number => {
  const wander = entity.cohort.wander;
  if (!wander || wander.amplitude === 0) return 0;
  const phase = wander.phase + entity.index * 2.1;
  return wander.amplitude * Math.sin((hoursAgo / wander.periodHours) * Math.PI * 2 + phase);
};

export interface ScoreSnapshot {
  /** Normalized alert score before modifiers. */
  baseScore: number;
  scoreNorm: number;
  level: RiskLevel;
  /** Alerts whose ids the risk document lists, highest risk score first. */
  alerts: AlertSpec[];
  watchlist?: WatchlistPlan;
  /** How many points the watchlist added. Zero when the entity is not on one. */
  watchlistContribution: number;
}

export const scoreAt = (entity: PostureEntity, hoursAgo: number): ScoreSnapshot | null => {
  const { cohort } = entity;
  if (cohort.unscored) return null;
  const bell = bellAt(entity, hoursAgo);
  const baseScore = clampScore(
    cohort.baselineScore +
      wanderAt(entity, hoursAgo) * (1 - bell) +
      (entityPeakScore(entity) - cohort.baselineScore) * bell,
  );
  const watchlist = cohort.watchlist;
  const scoreNorm = clampScore(
    watchlist ? applyModifier(baseScore, watchlist.riskModifier) : baseScore,
  );
  const alerts = alertsFor(entity).filter((alert) => alertCountsAt(alert, hoursAgo));
  return {
    baseScore,
    scoreNorm,
    level: levelOf(scoreNorm),
    alerts: [...alerts].sort((a, b) => b.riskScore - a.riskScore),
    watchlist,
    watchlistContribution: round2(scoreNorm - baseScore),
  };
};

/** Logarithmic decay, the same shape the risk engine gives successive alerts. */
export const contributionScore = (riskScore: number, position: number): number =>
  Math.ceil(riskScore * Math.pow(0.5, position * 0.35));

export const CHART_SAMPLES = {
  '24h': Array.from({ length: 9 }, (_, index) => index * 3),
  '7d': Array.from({ length: 8 }, (_, index) => index * 24),
  '30d': Array.from({ length: 31 }, (_, index) => index * 24),
} as const;

export type ChartRange = keyof typeof CHART_SAMPLES;

export interface LevelCounts {
  Critical: number;
  High: number;
  Moderate: number;
  Low: number;
  NoScore: number;
}

export const countsAt = (hoursAgo: number, entities: readonly PostureEntity[]): LevelCounts => {
  const counts: LevelCounts = { Critical: 0, High: 0, Moderate: 0, Low: 0, NoScore: 0 };
  for (const entity of entities) {
    const score = scoreAt(entity, hoursAgo);
    // Unknown is not one of the chart's series. The chart counts it with the entities at no level.
    if (!score || score.level === 'Unknown') counts.NoScore += 1;
    else counts[score.level] += 1;
  }
  return counts;
};

const assert = (condition: boolean, message: string) => {
  if (!condition) throw new Error(message);
};

/**
 * Fails the command when a hill would draw a rectangle, or a scoring run would have no alert
 * behind it. The default hills also have to rise and fall on the chart's own sample points.
 */
export const assertPosturePlan = (entities: readonly PostureEntity[]): void => {
  const scored = entities.filter((entity) => !entity.cohort.unscored);
  for (const entity of scored) {
    const now = scoreAt(entity, 0);
    const oldest = scoreAt(entity, HISTORY_HOURS);
    if (!now || !oldest) throw new Error(`${entity.entityId} has no score`);
    if (now.scoreNorm < 0 || now.scoreNorm > 100) {
      throw new Error(`${entity.entityId} score ${now.scoreNorm} is outside 0 to 100`);
    }
    if (now.alerts.length === 0 || oldest.alerts.length === 0) {
      throw new Error(`${entity.entityId} has a scoring run with no alert behind it`);
    }
  }

  const hills = new Map<string, PostureEntity[]>();
  for (const entity of scored) {
    if (!entity.cohort.hill) continue;
    const group = hills.get(entity.cohort.id) ?? [];
    group.push(entity);
    hills.set(entity.cohort.id, group);
  }
  for (const [id, group] of hills) {
    const hill = group[0].cohort.hill;
    if (!hill || group.length < 2) continue;
    const center = Math.max(0, hill.centerHoursAgo);
    const levels = new Set(group.map((entity) => scoreAt(entity, center)?.level));
    assert(
      levels.size >= 2,
      `Spike ${id} is flat at its center: every entity is ${[...levels][0]}. Spread the peaks or lower the ones at the ends.`,
    );
  }
};

const series = (range: ChartRange, entities: readonly PostureEntity[]): string =>
  [...CHART_SAMPLES[range]]
    .reverse()
    .map((hoursAgo) => {
      const counts = countsAt(hoursAgo, entities);
      return `${counts.Critical}/${counts.High}`;
    })
    .join(' ');

export const formatPosturePreview = (entities: readonly PostureEntity[]): string => {
  const lines: string[] = [];
  const live = countsAt(0, entities);
  lines.push(
    `${entities.length} entities. The chart draws a line through these Critical/High counts.`,
  );
  lines.push(`  30d, oldest day first: ${series('30d', entities)}`);
  lines.push(`  7d, oldest day first:  ${series('7d', entities)}`);
  lines.push(`  24h, oldest first:     ${series('24h', entities)}`);
  lines.push(
    `Live entity store (the point the chart ends on): Critical ${live.Critical}, High ${live.High}, ` +
      `Moderate ${live.Moderate}, Low ${live.Low}, No score ${live.NoScore}.`,
  );
  const hillCohorts = entities.filter((entity) => entity.index === 0 && entity.cohort.hill);
  for (const entity of hillCohorts) {
    const hill = entity.cohort.hill;
    if (!hill) continue;
    const watchlist = entity.cohort.watchlist
      ? `, on ${entity.cohort.watchlist.name} (modifier ${entity.cohort.watchlist.riskModifier})`
      : '';
    lines.push(
      `Hill of ${entity.cohort.count} centered ${hill.centerHoursAgo}h ago, ${hill.widthHours}h wide, ` +
        `peak ${hill.peakScore} before modifiers${watchlist}. Alerts: ${hill.ruleName}.`,
    );
  }
  return lines.join('\n');
};
