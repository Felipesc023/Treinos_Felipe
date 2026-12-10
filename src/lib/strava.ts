import { decrypt, encrypt } from './crypto';
import { patch, q, upsert } from './db';
import { env } from './env';
import { stravaPrs, type EffortRow } from './prs';

const API = 'https://www.strava.com/api/v3';

export const authorizeUrl = (state: string) =>
  'https://www.strava.com/oauth/authorize?' + new URLSearchParams({
    state,
    client_id: env('STRAVA_CLIENT_ID'),
    redirect_uri: `${env('APP_URL')}/api/strava/callback`,
    response_type: 'code',
    approval_prompt: 'auto',
    scope: 'read,activity:read_all',
  });

interface TokenResponse {
  access_token: string; refresh_token: string; expires_at: number; scope?: string; athlete?: { id: number };
}

async function tokenRequest(body: Record<string, string>): Promise<TokenResponse> {
  const r = await fetch('https://www.strava.com/oauth/token', {
    method: 'POST',
    body: new URLSearchParams({ client_id: env('STRAVA_CLIENT_ID'), client_secret: env('STRAVA_CLIENT_SECRET'), ...body }),
  });
  if (!r.ok) throw new Error(`Strava token ${r.status}`);
  return r.json() as Promise<TokenResponse>;
}

export async function connectWithCode(code: string, grantedScope: string | null) {
  const t = await tokenRequest({ code, grant_type: 'authorization_code' });
  const scope = grantedScope ?? t.scope ?? '';
  if (!scope.includes('activity:read')) throw new Error('Permissão de leitura de atividades não concedida.');
  await upsert('integrations', [{
    provider: 'strava',
    external_athlete_id: String(t.athlete?.id ?? ''),
    access_token_enc: encrypt(t.access_token),
    refresh_token_enc: encrypt(t.refresh_token),
    expires_at: new Date(t.expires_at * 1000).toISOString(),
    scope,
    status: 'ativa',
  }], ['provider']);
}

/** Token válido; renova se faltar < 5 min (tokens duram 6 h). */
async function accessToken(): Promise<string> {
  const [data] = await q(`select * from integrations where provider='strava'`);
  if (!data || data.status !== 'ativa') throw new Error('Strava não conectada.');
  if (new Date(data.expires_at).getTime() - Date.now() > 5 * 60_000) return decrypt(data.access_token_enc);
  const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: decrypt(data.refresh_token_enc) });
  await patch('integrations', {
    access_token_enc: encrypt(t.access_token),
    refresh_token_enc: encrypt(t.refresh_token),
    expires_at: new Date(t.expires_at * 1000).toISOString(),
  }, 'provider', 'strava');
  return t.access_token;
}

interface Activity {
  id: number; name: string; sport_type?: string; type?: string; start_date_local: string;
  distance: number; moving_time: number; average_heartrate?: number; max_heartrate?: number;
  laps?: { distance: number; moving_time: number; average_heartrate?: number }[];
  best_efforts?: { name: string; elapsed_time: number }[];
  calories?: number; // só no detalhe da atividade, não na lista resumida
  splits_metric?: { distance: number; moving_time: number; average_heartrate?: number }[];
}

async function fetchActivity(id: string, token?: string): Promise<Activity> {
  const r = await fetch(`${API}/activities/${id}`, { headers: { Authorization: `Bearer ${token ?? (await accessToken())}` } });
  if (!r.ok) throw new Error(`Strava atividade ${r.status}`);
  return r.json() as Promise<Activity>;
}

const toSplits = (a: Activity) => (a.splits_metric ?? []).map(({ distance, moving_time, average_heartrate }) => ({
  distance, moving_time, ...(average_heartrate && { average_heartrate }),
}));

const toRow = (a: Activity) => {
  const km = a.distance / 1000;
  return {
    executed_on: a.start_date_local.slice(0, 10),
    source: 'strava',
    external_id: String(a.id),
    name: a.name,
    sport: a.sport_type ?? a.type ?? null,
    distance_m: Math.round(a.distance),
    duration_s: a.moving_time,
    avg_pace_s_km: km > 0 ? Math.round(a.moving_time / km) : null,
    avg_hr: a.average_heartrate ? Math.round(a.average_heartrate) : null,
    max_hr: a.max_heartrate ? Math.round(a.max_heartrate) : null,
    ...(a.laps && { laps: a.laps }), // a lista resumida não traz laps nem calorias; não sobrescreve os que já existem
    ...(a.calories !== undefined && { calories: Math.round(a.calories) }),
    ...(a.splits_metric && { splits: toSplits(a) }),
  };
};

export async function importActivity(id: string) {
  await upsert('workout_executions', [toRow(await fetchActivity(id))], ['source', 'external_id']);
  await patch('integrations', { last_synced_at: new Date().toISOString() }, 'provider', 'strava');
}

/** Busca o detalhe (calorias, e best_efforts + laps + parciais por km nas corridas) das atividades ainda sem ele: 1 chamada cada, então em lotes (limite do Strava: 100/15 min). */
async function loadEfforts(max: number) {
  const rows = await q<{ id: string; external_id: string; sport: string | null }>(
    `select id, external_id, sport from workout_executions
     where source='strava' and (calories is null or (sport ilike '%run%' and splits is null))
     order by executed_on desc limit $1`, [max]);
  if (!rows.length) return;
  const token = await accessToken();
  for (let i = 0; i < rows.length; i += 5) {
    const results = await Promise.allSettled(rows.slice(i, i + 5).map(async (r) => {
      const a = await fetchActivity(r.external_id, token);
      await patch('workout_executions', {
        calories: Math.round(a.calories ?? 0),
        ...(/run/i.test(r.sport ?? '') && { best_efforts: (a.best_efforts ?? []).map(({ name, elapsed_time }) => ({ name, elapsed_time })), splits: toSplits(a) }),
        ...(a.laps && { laps: a.laps }),
      }, 'id', r.id);
    }));
    if (results.some((x) => x.status === 'rejected')) break; // limite de taxa: o resto fica para a próxima sync
  }
}

/** Recalcula os recordes de origem Strava a partir dos melhores esforços; os manuais (provas) não são tocados. */
async function refreshPrs() {
  const prs = stravaPrs(await q<EffortRow>(`select executed_on, best_efforts from workout_executions where source='strava' and best_efforts is not null`));
  await q(`delete from personal_records where source='strava'`);
  await upsert('personal_records', prs.map((p) => ({ ...p, source: 'strava' })));
}

/** Importa tudo desde `after` (epoch s; 0 = histórico inteiro). Usa a lista resumida: 1 chamada por 200 atividades. */
export async function backfill(after = 0, maxEfforts = 90) {
  const headers = { Authorization: `Bearer ${await accessToken()}` };
  let n = 0;
  for (let page = 1; ; page++) {
    const r = await fetch(`${API}/athlete/activities?after=${after}&per_page=200&page=${page}`, { headers });
    if (!r.ok) throw new Error(`Strava lista ${r.status}`);
    const list = (await r.json()) as Activity[];
    if (!list.length) break;
    await upsert('workout_executions', list.map(toRow), ['source', 'external_id']);
    n += list.length;
  }
  await loadEfforts(maxEfforts);
  await refreshPrs();
  await patch('integrations', { last_synced_at: new Date().toISOString() }, 'provider', 'strava');
  return n;
}

/** Sync automático ao abrir o app: incremental, no máx. a cada 15 min. Sem webhook (precisa de URL pública). */
export async function syncIfStale() {
  const [data] = await q<{ status: string; last_synced_at: string | null }>(`select status, last_synced_at from integrations where provider='strava'`);
  if (!data || data.status !== 'ativa') return;
  const prev: string | null = data.last_synced_at;
  const last = prev ? new Date(prev).getTime() : 0;
  if (Date.now() - last < 15 * 60_000) return;
  // reserva a vez: abas e pré-carregamentos simultâneos não disparam a mesma sincronização várias vezes
  const won = await q(
    `update integrations set last_synced_at=now() where provider='strava' and last_synced_at is not distinct from $1::timestamptz returning provider`, [prev]);
  if (!won.length) return;
  try {
    await backfill(last ? Math.floor(last / 1000) - 86_400 : 0, 15); // lote pequeno: não travar a abertura da tela
  } catch (e) {
    // devolve o marcador: senão a próxima tentativa partiria de uma data que já passou sem importar nada
    await patch('integrations', { last_synced_at: prev }, 'provider', 'strava');
    throw e;
  }
}

export interface WebhookEvent {
  object_type: 'activity' | 'athlete'; object_id: number; aspect_type: 'create' | 'update' | 'delete';
  owner_id: number; updates?: Record<string, string>;
}

/** Grava o evento (log/auditoria) e processa. O upsert por (source, external_id) torna repetições inofensivas. */
export async function handleEvent(ev: WebhookEvent) {
  const [row] = await q<{ id: string }>(
    'insert into ingestion_events (source, event_type, external_id, payload) values ($1, $2, $3, $4) returning id',
    ['strava', `${ev.object_type}.${ev.aspect_type}`, String(ev.object_id), JSON.stringify(ev)]);
  const finish = (status: 'processado' | 'erro', error?: string) =>
    patch('ingestion_events', { status, error: error ?? null, processed_at: new Date().toISOString() }, 'id', row!.id);
  try {
    // o webhook não é assinado: só vale evento do próprio atleta conectado
    const [me] = await q<{ external_athlete_id: string }>(`select external_athlete_id from integrations where provider='strava'`);
    if (!me || String(ev.owner_id) !== me.external_athlete_id) {
      await finish('erro', 'owner_id diferente do atleta conectado');
      return;
    }
    if (ev.object_type === 'athlete' && ev.updates?.authorized === 'false') {
      await patch('integrations', { status: 'revogada' }, 'provider', 'strava');
    } else if (ev.object_type === 'activity' && ev.aspect_type === 'delete') {
      await q(`delete from workout_executions where source='strava' and external_id=$1`, [String(ev.object_id)]);
    } else if (ev.object_type === 'activity') {
      await importActivity(String(ev.object_id));
    }
    await finish('processado');
  } catch (e) {
    await finish('erro', e instanceof Error ? e.message : String(e));
  }
}
