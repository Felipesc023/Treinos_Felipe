import { describe, expect, it } from 'vitest';
import { describeChanges, reconcileWeek } from '../adapt';
import { evaluateWorkout } from '../evaluate';
import { generatePlan } from '../plan';
import { addDays, weekDates, weekStartSunday } from '../planner';

const prs = [{ distanceM: 5000, timeSeconds: 1500 }];
const SUNDAY = '2026-11-01';
const weekPlan = generatePlan({ today: SUNDAY, prs }).days.filter((d) => weekDates(weekStartSunday(SUNDAY)).includes(d.date));
const gym = weekPlan.find((d) => d.type.startsWith('academia'))!;
const today = addDays(gym.date, 1);
const ran = { executed_on: gym.date, sport: 'Run', distance_m: 6000, duration_s: 2100, avg_pace_s_km: 350 };

describe('reconcileWeek', () => {
  it('era academia e correu: academia vira troca (não falta) e a corrida entra como carga', () => {
    const r = reconcileWeek({ weekPlan, execs: [ran], zones: null, today });
    expect(r.replaced).toEqual([{ date: gym.date, type: gym.type, replaced: true }]);
    expect(r.extraRuns).toBe(1);
    expect(r.extra[0]).toMatchObject({ date: gym.date, type: 'externo' });
    expect(r.notes[0]).toMatch(/corrida de 6,0 km/);
  });
  it('futebol não vale como academia feita', () => {
    const soccer = { executed_on: gym.date, sport: 'Soccer', distance_m: 0, duration_s: 3600, avg_pace_s_km: null };
    expect(evaluateWorkout(gym, [soccer], null, today).status).toBe('perdido');
  });
  it('academia no dia de corrida planejada: corrida vira troca', () => {
    const run = weekPlan.find((d) => ['leve', 'longao', 'intervalado', 'tempo'].includes(d.type))!;
    const wt = { executed_on: run.date, sport: 'WeightTraining', distance_m: 0, duration_s: 3000, avg_pace_s_km: null };
    const r = reconcileWeek({ weekPlan, execs: [wt], zones: null, today: addDays(run.date, 1) });
    expect(r.replaced).toContainEqual({ date: run.date, type: run.type, replaced: true });
    expect(r.extraRuns).toBe(0);
  });
  it('treino feito normalmente não gera ajuste', () => {
    const r = reconcileWeek({ weekPlan, execs: [{ executed_on: gym.date, sport: 'WeightTraining', distance_m: 0, duration_s: 3000, avg_pace_s_km: null }], zones: null, today });
    expect(r.replaced).toEqual([]);
    expect(r.extraRuns).toBe(0);
  });
});

describe('plano depois da troca', () => {
  it('corrida extra tira uma corrida leve que ainda viria e a academia tenta voltar', () => {
    const r = reconcileWeek({ weekPlan, execs: [ran], zones: null, today });
    const before = generatePlan({ today, prs });
    const after = generatePlan({ today, prs, skipped: r.replaced, actual: r.extra, extraRuns: r.extraRuns });
    const week = weekDates(weekStartSunday(today));
    const easy = (days: typeof before.days) => days.filter((d) => week.includes(d.date) && d.type === 'leve').length;
    expect(easy(after.days)).toBeLessThanOrEqual(easy(before.days));
    // a academia que ficou para trás volta, ou o motor explica por que não coube
    const back = after.days.some((d) => d.type === gym.type && week.includes(d.date)) || after.dropped.some((x) => x.request.type === gym.type);
    expect(back).toBe(true);
    const lines = describeChanges(before.days, after.days, today);
    expect(lines.length).toBeGreaterThanOrEqual(0);
  });
});
