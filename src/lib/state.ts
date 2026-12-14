import { q, type ExecRow, type HealthEventRow, type PrRow, type RaceRow, type SettingsRow, type SkippedRow } from '@/lib/db';
import { toHealthInput } from '@/lib/health';
import { DEFAULT_SETTINGS, addDays, type PlannedWorkout, fitnessFrom, referencePace5k, weekDates, weekStartSunday, zonesFrom, type Fitness, type ISODate, type WorkoutType } from '@/lib/planner';
import type { Zones } from '@/lib/evaluate';
import { generatePlan, templateFrom, type HealthInput, type PlanDay, type PlanResult, type SkippedInput } from '@/lib/plan';
import { offPlanLoad } from '@/lib/actual';
import { describeChanges, reconcileWeek } from '@/lib/adapt';
import { estimateMaxHr } from '@/lib/hr';
import { weekTrend, type Trend } from '@/lib/trend';
import { missedCandidates } from '@/lib/replan';
import { todayISO } from '@/lib/today';

export interface AppState {
  today: string;
  races: RaceRow[];
  nextRace: RaceRow | null;
  prs: PrRow[];
  execs: ExecRow[];
  health: HealthEventRow[];
  skipped: SkippedRow[];
  settings: SettingsRow;
  fitness: Fitness;
  /** Plano da semana atual inteira (inclui dias já passados, para comparar com o feito) e o que foi feito nela. */
  weekPlan: PlanDay[];
  weekExecs: ExecRow[];
  zones: Zones;
  /** Treinos de corrida de ontem sem corrida no Strava e sem "não deu". */
  missed: PlanDay[];
  strava: { status: string; lastSyncedAt: string | null } | null;
  plan: PlanResult | null;
  /** Atividades fora do plano dos últimos dias (futebol, bike…), já convertidas em carga. */
  actual: PlannedWorkout[];
  /** Treinos trocados por outra atividade (academia → corrida, corrida → futebol…): tratados como "não deu", sem contar falta. */
  autoSkipped: SkippedInput[];
  /** O que o app percebeu de diferente na semana e o que mudou nos próximos dias por causa disso. */
  adjustments: { notes: string[]; changes: string[] };
  /** O que as últimas semanas dizem sobre as próximas (null = pouco dado ou afastado). */
  trend: Trend | null;
  /** Dias com alguma atividade registrada (Strava ou à mão): um "não fiz" nesses dias foi troca, não falta. */
  replacedDates: ReadonlySet<string>;
  /** FC máxima estimada pelo histórico do Strava (null = poucas corridas com FC). */
  maxHr: number | null;
}

type PlanInputs = Pick<AppState, 'today' | 'nextRace' | 'prs' | 'health' | 'skipped' | 'settings' | 'fitness'> & Partial<Pick<AppState, 'actual' | 'autoSkipped' | 'trend' | 'replacedDates'>> & { extraRuns?: number };

export const DEFAULT_SETTINGS_ROW: SettingsRow = { runs_per_week: DEFAULT_SETTINGS.runsPerWeek, gym_per_week: DEFAULT_SETTINGS.gymPerWeek, rest_days: [0, 3] };

/** Plano do estado + eventos hipotéticos (`extra`, para a tela de proposta). `today` permite olhar um dia passado. */
export function buildPlan(s: PlanInputs, extra: HealthInput[] = [], today: ISODate = s.today): PlanResult {
  const r = s.nextRace;
  return generatePlan({
    today,
    ...(r ? { race: { name: r.name, date: r.race_date, distanceM: r.distance_m } } : {}),
    prs: s.prs.map((p) => ({ distanceM: p.distance_m, timeSeconds: p.time_seconds })),
    health: [...s.health.map((e) => toHealthInput(e, s.today)), ...extra],
    skipped: [...s.skipped.map((k) => ({ date: k.skipped_on, type: k.workout_type as WorkoutType, ...(s.replacedDates?.has(k.skipped_on) && { replaced: true }) })), ...(s.autoSkipped ?? [])],
    // só o plano "de hoje" enxerga o que foi feito; os planos de dias passados (comparação) ficam como eram
    ...(today === s.today && s.actual?.length ? { actual: s.actual } : {}),
    ...(today === s.today && s.extraRuns ? { extraRuns: s.extraRuns } : {}),
    fitness: s.fitness,
    ...(s.trend && today === s.today ? { loadFactor: s.trend.factor } : {}),
    settings: { runsPerWeek: s.settings.runs_per_week, gymPerWeek: s.settings.gym_per_week },
    template: templateFrom(s.settings.rest_days),
  });
}

const EXEC_COLS = 'id,executed_on,source,name,sport,distance_m,duration_s,avg_pace_s_km,avg_hr,max_hr,calories';
const isRun = (sport: string | null) => /run/i.test(sport ?? '');

export type BaseData = Pick<AppState, 'today' | 'races' | 'nextRace' | 'prs' | 'health' | 'skipped' | 'settings' | 'fitness' | 'strava'> & { execs120: ExecRow[]; maxHr: number | null };

/** Só leituras do banco (sem montar plano): o que as telas simples (Provas, Perfil, Saúde) precisam. */
export async function loadData(): Promise<BaseData> {
  const today = todayISO();
  const [raceRows, prs, execs120, [strava], health, skipped, [settings]] = await Promise.all([
    q<RaceRow>('select * from races where race_date >= $1 order by race_date', [today]),
    q<PrRow>('select * from personal_records order by distance_m'),
    // uma leitura só das execuções (120 dias, sem as voltas: o JSON das voltas é pesado e só a tela do treino usa)
    q<ExecRow>(`select ${EXEC_COLS} from workout_executions where executed_on >= $1 order by executed_on desc`, [addDays(today, -120)]),
    q<{ status: string; last_synced_at: string | null }>(`select status, last_synced_at from integrations where provider='strava'`),
    // ativos, ou resolvidos há pouco (a retomada continua depois do "liberado")
    q<HealthEventRow>(`select * from health_events where status='ativo' or ended_on >= $1 order by started_on`, [addDays(today, -90)]),
    q<SkippedRow>('select * from skipped_workouts where skipped_on >= $1', [addDays(today, -30)]),
    q<SettingsRow>('select * from athlete_settings where id=1'),
  ]);

  return {
    today, races: raceRows, execs120, maxHr: estimateMaxHr(execs120),
    nextRace: raceRows.find((r) => r.priority === 'A') ?? raceRows[0] ?? null,
    prs, health, skipped,
    settings: settings ?? DEFAULT_SETTINGS_ROW,
    fitness: fitnessFrom(execs120.filter((e) => isRun(e.sport)), today),
    strava: strava ? { status: strava.status, lastSyncedAt: strava.last_synced_at } : null,
  };
}

/** Tudo da semana atual e do plano (Hoje, Calendário, proposta de saúde). */
export async function loadState(): Promise<AppState> {
  const { execs120, maxHr, ...base } = await loadData();
  const { today } = base;
  const weekStart = weekStartSunday(today);
  const week = weekDates(weekStart);
  const weekPlan = buildPlan(base, [], weekStart).days.filter((d) => week.includes(d.date));
  const yesterday = addDays(today, -1);
  // ontem quase sempre está na semana já calculada; só no domingo é preciso um plano à parte
  const planned = (yesterday >= weekStart ? weekPlan : buildPlan(base, [], yesterday).days).filter((d) => d.date === yesterday);
  const zones = base.prs.length ? zonesFrom(referencePace5k(base.prs.map((p) => ({ distanceM: p.distance_m, timeSeconds: p.time_seconds })))) : null;
  // o que foi feito × o que estava planejado na semana: trocas (academia → corrida…) e corridas extras viram ajuste do plano
  const adapt = reconcileWeek({ weekPlan, execs: execs120, zones, today });
  const actual = [...offPlanLoad(execs120, today), ...adapt.extra];
  const autoSkipped = adapt.replaced;
  // um plano recalculado desde 2 semanas atrás, só para comparar com o que foi feito
  const trend = weekTrend({ past: buildPlan(base, [], addDays(weekStart, -14)).days, execs: execs120, zones, maxHr, today, handled: autoSkipped.concat(base.skipped.map((k) => ({ date: k.skipped_on, type: k.workout_type as WorkoutType }))) });
  const replacedDates = new Set(execs120.map((e) => e.executed_on));
  const withActual = { ...base, actual, autoSkipped, trend, replacedDates, extraRuns: adapt.extraRuns };
  const plan = buildPlan(withActual);
  const adapted = actual.length > 0 || autoSkipped.length > 0;
  // o mesmo plano sem o ajuste: a diferença é o que o app mudou por causa do que você fez
  const changes = adapted ? describeChanges(buildPlan({ ...base, trend, replacedDates }).days, plan.days, today) : [];
  // treino que ficou para trás e não coube nos dias que restam: o app avisa em vez de sumir com ele
  for (const d of plan.dropped) if (d.request.notBefore === today) changes.push(`${d.request.title} não coube nos dias que restam desta semana.`);
  return {
    ...withActual,
    maxHr,
    execs: execs120.slice(0, 10),
    weekExecs: execs120.filter((e) => e.executed_on >= weekStart),
    plan,
    weekPlan,
    adjustments: { notes: adapt.notes, changes },
    missed: missedCandidates({
      planned, execs: execs120,
      skipped: [...base.skipped.map((k) => ({ date: k.skipped_on, type: k.workout_type as WorkoutType })), ...autoSkipped],
    }),
    zones,
  };
}
