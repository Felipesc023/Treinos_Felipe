import { evaluateWorkout, isGymSport, type ExecLike, type Zones } from './evaluate';
import type { PlanDay, SkippedInput } from './plan';
import { diffPlans } from './replan';
import { addDays, formatPace, weekDates, weekStartSunday, weekdayName, type ISODate, type PlannedWorkout } from './planner';

const isRun = (s: string | null) => /run/i.test(s ?? '');
const isRunType = (t: string) => ['leve', 'longao', 'intervalado', 'tempo', 'ativacao'].includes(t);
const isGymType = (t: string) => t.startsWith('academia');
/** Caminhada, yoga e alongamento não substituem treino nenhum. */
const LIGHT = /walk|hike|stretch|yoga|pilates/i;
const mins = (e: ExecLike) => Math.round((e.duration_s ?? 0) / 60);
/** Atividade que vale como "fez alguma coisa": corrida de 2 km+ ou 15 min+, o resto 20 min+. */
const counts = (e: ExecLike) => !LIGHT.test(e.sport ?? '') && (isRun(e.sport) ? (e.distance_m ?? 0) >= 2000 || mins(e) >= 15 : mins(e) >= 20);

const LABEL: [RegExp, string][] = [
  [/soccer|football|futsal/i, 'futebol'], [/ride|bike|cycl/i, 'bicicleta'], [/swim/i, 'natação'],
  [/tennis|padel|pickle|squash|badminton|basket|volley|handball|rugby|racquet/i, 'esporte de quadra'],
];
const km = (m: number) => (m / 1000).toFixed(1).replace('.', ',');

function describe(es: ExecLike[]): string {
  const run = es.filter((e) => isRun(e.sport));
  if (run.length) {
    const m = run.reduce((n, e) => n + (e.distance_m ?? 0), 0);
    return `uma corrida de ${km(m)} km`;
  }
  const e = es[0]!;
  if (isGymSport(e.sport)) return 'academia';
  return `${LABEL.find(([re]) => re.test(e.sport ?? ''))?.[1] ?? (e.sport ?? 'outra atividade').toLowerCase()} (${mins(e)} min)`;
}

/** Corrida feita fora de um dia de corrida: entra como carga (forte se o ritmo foi de treino forte ou durou muito). */
function runLoad(date: ISODate, runs: ExecLike[], zones: Zones): PlannedWorkout {
  const m = runs.reduce((n, e) => n + (e.distance_m ?? 0), 0);
  const min = runs.reduce((n, e) => n + mins(e), 0);
  const pace = m > 0 ? (min * 60) / (m / 1000) : null;
  const fast = !!zones && pace !== null && pace < zones.leve[0] - 15;
  return {
    date, type: 'externo', title: `Corrida · ${km(m)} km${pace ? ` a ${formatPace(pace)}` : ''}`,
    intensity: fast ? 4 : min >= 75 ? 3 : 2, legLoad: m >= 10_000 ? 2 : 1, estMinutes: min,
    rationale: 'Corrida fora do plano: conta na carga dos próximos dias.',
  };
}

export interface Adaptation {
  /** Treinos planejados que viraram outra atividade (não contam como falta e voltam ao plano se der). */
  replaced: SkippedInput[];
  /** Corridas feitas em dia que não era de corrida, como carga para as regras de recuperação. */
  extra: PlannedWorkout[];
  extraRuns: number;
  /** O que aconteceu, em frases curtas. */
  notes: string[];
}

/**
 * Compara a semana planejada com o que foi feito e descobre as trocas sozinho:
 * era academia e você correu, era corrida e você fez academia ou futebol, correu num dia de folga…
 * O plano dos próximos dias é recalculado a partir disso (ver `generatePlan`: reencaixe e corridas extras).
 * `weekPlan` precisa ser o plano original da semana (inclui os dias já passados).
 */
export function reconcileWeek(o: { weekPlan: PlanDay[]; execs: ExecLike[]; zones: Zones; today: ISODate }): Adaptation {
  const planned = new Map(o.weekPlan.map((p) => [p.date, p]));
  const out: Adaptation = { replaced: [], extra: [], extraRuns: 0, notes: [] };
  const when = (d: ISODate) => (d === o.today ? 'Hoje' : d === addDays(o.today, -1) ? 'Ontem' : weekdayName(d));
  for (const date of weekDates(weekStartSunday(o.today)).filter((d) => d <= o.today)) {
    const p = planned.get(date);
    const day = o.execs.filter((e) => e.executed_on === date);
    const runs = day.filter((e) => isRun(e.sport) && counts(e));
    const wasRunDay = !!p && isRunType(p.type);
    if (runs.length && !wasRunDay) { out.extra.push(runLoad(date, runs, o.zones)); out.extraRuns++; }

    if (p && date < o.today && (isRunType(p.type) || isGymType(p.type))) {
      const s = evaluateWorkout(p, o.execs, o.zones, o.today).status;
      const other = day.filter(counts);
      if (s !== 'feito' && s !== 'parcial' && other.length) {
        out.replaced.push({ date, type: p.type, replaced: true });
        out.notes.push(`${when(date)} era ${p.title.toLowerCase()} e você fez ${describe(other)}.`);
      }
    } else if (runs.length && !wasRunDay && (!p || p.type === 'descanso')) {
      out.notes.push(`${when(date)} era folga e você correu ${km(runs.reduce((n, e) => n + (e.distance_m ?? 0), 0))} km.`);
    }
  }
  return out;
}

/** O que mudou nos próximos dias por causa do ajuste, em frases curtas (treino movido, entrou ou saiu). */
export function describeChanges(before: PlanDay[], after: PlanDay[], today: ISODate): string[] {
  const dia = (d: ISODate) => (d === today ? 'hoje' : d === addDays(today, 1) ? 'amanhã' : weekdayName(d).toLowerCase());
  const { removed, added } = diffPlans(before.filter((d) => d.date >= today), after.filter((d) => d.date >= today));
  const left = [...removed];
  const lines: string[] = [];
  for (const a of added) {
    const i = left.findIndex((r) => r.type === a.type);
    if (i >= 0) { const r = left.splice(i, 1)[0]!; lines.push(`${a.title} passou de ${dia(r.date)} para ${dia(a.date)}.`); }
    else lines.push(`${a.title} entrou ${dia(a.date)}.`);
  }
  for (const r of left) lines.push(`${r.title} de ${dia(r.date)} saiu do plano.`);
  return lines;
}
