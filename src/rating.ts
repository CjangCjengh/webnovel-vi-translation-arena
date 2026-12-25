import { ParticipantRow } from './types';

export interface VoteRecordForRating {
  left_participant_id: string;
  right_participant_id: string;
  outcome: 'left' | 'right' | 'tie';
}

export interface HeadToHeadCell {
  a: string;
  b: string;
  winsA: number;
  winsB: number;
  ties: number;
  total: number;
}

export interface CategorySummary {
  key: string;
  label: string;
  elo: number;
  ciLow: number;
  ciHigh: number;
  matches: number;
  wins: number;
  losses: number;
  ties: number;
  winRate: number;
  unrated?: boolean;
  hint?: string;
}

export function getParticipantTier(p: ParticipantRow): 'flagship' | 'local' | 'community' | 'fan' {
  if (p.model_tier === 'fan' || p.kind === 'human_translator') return 'fan';
  if (p.model_tier === 'local' || p.model_tier === 'community' || p.model_tier === 'flagship') {
    return p.model_tier;
  }
  return p.source === 'community' ? 'community' : 'flagship';
}

export interface RatingComputationResult {
  participants: Array<{
    id: string;
    elo_rating: number;
    elo_ci_low: number;
    elo_ci_high: number;
    matches_count: number;
    wins_count: number;
    losses_count: number;
    ties_count: number;
    dynamic_weight: number;
  }>;
  tieNu: number;
  categorySummaries: CategorySummary[];
  headToHead: HeadToHeadCell[];
  totalVotes: number;
}

const ELO_SCALE = 400.0 / Math.LN10;

interface IndexedMatch {
  i: number;
  j: number;
  y: number;
  isTie: boolean;
  weight: number;
}

function solveDavidsonBT(
  n: number,
  matches: IndexedMatch[],
  anchorIndices: number[],
  priorLambda = 0.85,
  maxIter = 80
): { theta: Float64Array; hessDiag: Float64Array; nu: number } {
  const theta = new Float64Array(n);
  const grad = new Float64Array(n);
  const hessDiag = new Float64Array(n);
  let eta = Math.log(0.55);

  if (matches.length === 0 || n === 0) {
    for (let k = 0; k < n; k++) hessDiag[k] = priorLambda;
    return { theta, hessDiag, nu: Math.exp(eta) };
  }

  for (let iter = 0; iter < maxIter; iter++) {
    grad.fill(0);
    hessDiag.fill(priorLambda);
    for (let k = 0; k < n; k++) {
      grad[k] = -priorLambda * theta[k];
    }

    const nu = Math.exp(eta);
    let etaGrad = -0.5 * (eta - Math.log(0.55));
    let etaHess = 0.5;

    for (let m = 0; m < matches.length; m++) {
      const { i, j, y, isTie, weight } = matches[m];
      if (weight <= 0) continue;
      const delta = Math.max(-16, Math.min(16, theta[i] - theta[j]));
      const ep = Math.exp(0.5 * delta);
      const em = 1.0 / ep;
      const denom = ep + em + nu;

      const expected = (ep + 0.5 * nu) / denom;
      const diff = (y - expected) * weight;
      grad[i] += diff;
      grad[j] -= diff;

      const curv = Math.max(0.02, Math.abs((1.0 + 0.25 * nu * (ep + em)) / (denom * denom))) * weight;
      hessDiag[i] += curv;
      hessDiag[j] += curv;

      const pTie = nu / denom;
      etaGrad += ((isTie ? 1.0 : 0.0) - pTie) * weight;
      etaHess += pTie * (1.0 - pTie) * weight;
    }

    let maxStep = 0;
    for (let k = 0; k < n; k++) {
      const step = Math.max(-1.0, Math.min(1.0, grad[k] / hessDiag[k]));
      theta[k] += step;
      if (Math.abs(step) > maxStep) maxStep = Math.abs(step);
    }

    const anchors = anchorIndices.length > 0 ? anchorIndices : Array.from({ length: n }, (_, idx) => idx);
    let sumAnchor = 0;
    for (const idx of anchors) sumAnchor += theta[idx];
    const meanAnchor = sumAnchor / anchors.length;
    for (let k = 0; k < n; k++) theta[k] -= meanAnchor;

    const etaStep = Math.max(-0.4, Math.min(0.4, etaGrad / Math.max(1.0, etaHess)));
    eta = Math.max(Math.log(0.12), Math.min(Math.log(2.5), eta + etaStep));

    if (maxStep < 1e-6 && Math.abs(etaStep) < 1e-5) break;
  }

  return { theta, hessDiag, nu: Math.exp(eta) };
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function samplePoissonOne(rng: () => number): number {
  const L = 0.36787944117144233;
  let k = 0;
  let p = 1.0;
  do {
    k++;
    p *= rng();
  } while (p > L);
  return k - 1;
}

export function computeArenaRatings(
  participants: ParticipantRow[],
  votes: VoteRecordForRating[]
): RatingComputationResult {
  const n = participants.length;
  const idToIdx = new Map<string, number>();
  participants.forEach((p, idx) => idToIdx.set(p.id, idx));

  const wins = new Int32Array(n);
  const losses = new Int32Array(n);
  const ties = new Int32Array(n);
  const totals = new Int32Array(n);

  const pairMap = new Map<string, HeadToHeadCell>();
  const indexedMatches: IndexedMatch[] = [];

  for (const v of votes) {
    const i = idToIdx.get(v.left_participant_id);
    const j = idToIdx.get(v.right_participant_id);
    if (i === undefined || j === undefined || i === j) continue;

    totals[i]++;
    totals[j]++;
    let y = 0.5;
    if (v.outcome === 'left') {
      wins[i]++;
      losses[j]++;
      y = 1.0;
    } else if (v.outcome === 'right') {
      losses[i]++;
      wins[j]++;
      y = 0.0;
    } else {
      ties[i]++;
      ties[j]++;
      y = 0.5;
    }

    indexedMatches.push({
      i,
      j,
      y,
      isTie: v.outcome === 'tie',
      weight: 1.0,
    });

    const [aId, bId, aIsLeft] =
      v.left_participant_id < v.right_participant_id
        ? [v.left_participant_id, v.right_participant_id, true]
        : [v.right_participant_id, v.left_participant_id, false];
    const key = `${aId}::${bId}`;
    let cell = pairMap.get(key);
    if (!cell) {
      cell = { a: aId, b: bId, winsA: 0, winsB: 0, ties: 0, total: 0 };
      pairMap.set(key, cell);
    }
    cell.total++;
    if (v.outcome === 'tie') cell.ties++;
    else if ((v.outcome === 'left') === aIsLeft) cell.winsA++;
    else cell.winsB++;
  }

  const anchorIndices: number[] = [];
  participants.forEach((p, idx) => {
    if (p.source === 'official' && (p.in_default_pool ?? 1) !== 0) anchorIndices.push(idx);
  });

  const { theta, hessDiag, nu } = solveDavidsonBT(n, indexedMatches, anchorIndices, 0.85, 90);

  const ciLowArr = new Float64Array(n);
  const ciHighArr = new Float64Array(n);

  if (indexedMatches.length >= 12) {
    const B = 80;
    const rng = mulberry32(indexedMatches.length * 2654435761 + 1337);
    const samples: number[][] = Array.from({ length: n }, () => []);
    const bootMatches: IndexedMatch[] = indexedMatches.map((m) => ({ ...m }));

    for (let b = 0; b < B; b++) {
      for (let m = 0; m < bootMatches.length; m++) {
        bootMatches[m].weight = samplePoissonOne(rng);
      }
      const res = solveDavidsonBT(n, bootMatches, anchorIndices, 0.85, 45);
      for (let k = 0; k < n; k++) {
        samples[k].push(1500 + ELO_SCALE * res.theta[k]);
      }
    }

    for (let k = 0; k < n; k++) {
      const elo = 1500 + ELO_SCALE * theta[k];
      if (totals[k] === 0) {
        ciLowArr[k] = 1500;
        ciHighArr[k] = 1500;
        continue;
      }
      samples[k].sort((a, b) => a - b);
      const bLow = samples[k][Math.floor(B * 0.025)];
      const bHigh = samples[k][Math.min(B - 1, Math.ceil(B * 0.975))];
      const seAnalytical = ELO_SCALE * (1.0 / Math.sqrt(Math.max(0.85, hessDiag[k])));
      ciLowArr[k] = Math.min(bLow, elo - 0.8 * seAnalytical);
      ciHighArr[k] = Math.max(bHigh, elo + 0.8 * seAnalytical);
    }
  } else {
    for (let k = 0; k < n; k++) {
      const elo = 1500 + ELO_SCALE * theta[k];
      if (totals[k] === 0) {
        ciLowArr[k] = 1500;
        ciHighArr[k] = 1500;
      } else {
        const halfWidth = 1.96 * ELO_SCALE * (1.0 / Math.sqrt(Math.max(0.85, hessDiag[k])));
        ciLowArr[k] = elo - halfWidth;
        ciHighArr[k] = elo + halfWidth;
      }
    }
  }

  const outParticipants = participants.map((p, k) => ({
    id: p.id,
    elo_rating: Math.round((1500 + ELO_SCALE * theta[k]) * 10) / 10,
    elo_ci_low: Math.round(ciLowArr[k] * 10) / 10,
    elo_ci_high: Math.round(ciHighArr[k] * 10) / 10,
    matches_count: totals[k],
    wins_count: wins[k],
    losses_count: losses[k],
    ties_count: ties[k],
    dynamic_weight: 1.0,
  }));

  return {
    participants: outParticipants,
    tieNu: Math.round(nu * 1000) / 1000,
    categorySummaries: [],
    headToHead: Array.from(pairMap.values()),
    totalVotes: indexedMatches.length,
  };
}
