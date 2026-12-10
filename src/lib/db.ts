import { neon, types } from '@neondatabase/serverless';
import { env } from './env';

// datas e instantes voltam como texto ISO (o app compara 'YYYY-MM-DD' como string), não como Date
types.setTypeParser(1082, (v: string) => v);
const timestamptz = types.getTypeParser(1184) as (v: string) => Date;
types.setTypeParser(1184, (v: string) => timestamptz(v).toISOString());

type Sql = ReturnType<typeof neon>;
let client: Sql | undefined;

/** Só no servidor. Consulta parametrizada ($1, $2…); devolve as linhas. */
export const q = <T = Record<string, any>>(text: string, params: unknown[] = []) =>
  (client ??= neon(env('DATABASE_URL'))).query(text, params) as Promise<T[]>;

// valores objeto/array das tabelas de execução são sempre jsonb
const val = (v: unknown) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : v);

/** Insert de várias linhas com as mesmas colunas; com `conflict`, vira upsert (atualiza só as colunas enviadas). */
export function upsert(table: string, rows: Record<string, unknown>[], conflict?: string[], ignoreDuplicates = false) {
  if (!rows.length) return Promise.resolve([]);
  const cols = Object.keys(rows[0]!);
  const values = rows.map((r, i) => `(${cols.map((_, j) => `$${i * cols.length + j + 1}`)})`).join(',');
  const set = cols.filter((c) => !conflict?.includes(c)).map((c) => `${c}=excluded.${c}`).join(',');
  const on = !conflict ? '' : ignoreDuplicates || !set ? ` on conflict (${conflict}) do nothing` : ` on conflict (${conflict}) do update set ${set}`;
  return q(`insert into ${table} (${cols}) values ${values}${on}`, rows.flatMap((r) => cols.map((c) => val(r[c]))));
}

/** update <table> set <patch> where <col> = <v> */
export function patch(table: string, set: Record<string, unknown>, col: string, v: unknown) {
  const cols = Object.keys(set);
  return q(`update ${table} set ${cols.map((c, i) => `${c}=$${i + 1}`)} where ${col}=$${cols.length + 1}`, [...cols.map((c) => val(set[c])), v]);
}

export interface RaceRow {
  id: string; name: string; race_date: string; distance_m: number;
  goal_type: 'pr' | 'terminar' | 'ambos'; goal_time_seconds: number | null; priority: 'A' | 'B' | 'C';
}
export interface PrRow { id: string; distance_m: number; time_seconds: number; achieved_on: string | null; source: string }
export interface ExecRow {
  id: string; executed_on: string; source: string; name: string | null; sport: string | null;
  distance_m: number | null; duration_s: number | null; avg_pace_s_km: number | null; avg_hr: number | null;
  max_hr: number | null; laps: unknown; splits?: unknown; calories?: number | null;
}
export interface HealthEventRow {
  id: string; kind: 'afastamento' | 'dor'; body_region: string | null; severity: number | null;
  mode: 'seguir_restrito' | 'parar'; started_on: string; expected_end_on: string | null; ended_on: string | null;
  status: 'ativo' | 'resolvido';
}
export interface SkippedRow { id: string; skipped_on: string; workout_type: string; reason: 'sem_tempo' | 'dor' | 'doenca' }
export interface SettingsRow { runs_per_week: number; gym_per_week: number; rest_days: number[] }
