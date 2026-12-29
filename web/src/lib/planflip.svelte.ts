// Transient flip state per floor plan block: 'plan' (graphic floor plan) or 'rooms' (large room-grouped tiles).
// Kept in memory only (resets on page change or edit mode, never saved to settings).
export type PlanSide = 'plan' | 'rooms';

export interface PlanFlipState {
  side: PlanSide;
  dir: 1 | -1;
  seq: number;
  at: number;
}

export const planFlips = $state<Record<number, PlanFlipState>>({});

export function planSide(planId: number): PlanSide {
  return planFlips[planId]?.side ?? 'plan';
}

export function flipPlan(planId: number, to?: PlanSide, dir: 1 | -1 = 1): boolean {
  const now = Date.now();
  const cur = planFlips[planId];
  if (cur && now - cur.at < 320) return false;
  const next: PlanSide = to ?? (cur?.side === 'rooms' ? 'plan' : 'rooms');
  if ((cur?.side ?? 'plan') === next) return false;
  planFlips[planId] = { side: next, dir, seq: (cur?.seq ?? 0) + 1, at: now };
  return true;
}

export function resetPlanFlips(): void {
  for (const k of Object.keys(planFlips)) delete planFlips[Number(k)];
}
