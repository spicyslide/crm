// Edge Function "toggl": синхронизация с Toggl Track и действия из CRM.
// Секрет TOGGL_API_TOKEN задаётся в Supabase → Edge Functions → Secrets.
// Бесплатный Toggl даёт 30 запросов в час, поэтому функция экономит запросы
// и останавливается, когда квота почти исчерпана.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const OWNER = "spicyslide@gmail.com";
const API = "https://api.track.toggl.com/api/v9";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
function secretKey(): string {
  const s = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (s) { try { const o = JSON.parse(s); const k = o.default || Object.values(o)[0]; if (k) return String(k); } catch { /* */ } }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
}
const db = createClient(Deno.env.get("SUPABASE_URL")!, secretKey(), {
  auth: { persistSession: false },
});

let quota: number | null = null;
class TogglError extends Error {
  constructor(public status: number, msg: string) { super(msg); }
}

async function toggl(path: string, init: RequestInit = {}) {
  const token = Deno.env.get("TOGGL_API_TOKEN");
  if (!token) throw new TogglError(0, "Не задан секрет TOGGL_API_TOKEN");
  const url = path.startsWith("http") ? path : API + path;
  const res = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: "Basic " + btoa(token + ":api_token"),
      ...(init.headers || {}),
    },
  });
  const q = res.headers.get("X-Toggl-Quota-Remaining");
  if (q !== null) quota = Number(q);
  const text = await res.text();
  if (!res.ok) {
    if (res.status === 402 || res.status === 429) {
      const wait = res.headers.get("X-Toggl-Quota-Resets-In");
      throw new TogglError(res.status, `Лимит запросов Toggl исчерпан${wait ? `, сброс через ${Math.ceil(Number(wait) / 60)} мин` : ""}`);
    }
    throw new TogglError(res.status, `Toggl ${res.status}: ${text.slice(0, 300)}`);
  }
  return text ? JSON.parse(text) : null;
}
const quotaLow = (min = 6) => quota !== null && quota < min;

async function getSetting<T>(key: string, def: T): Promise<T> {
  const { data, error } = await db.from("settings").select("value").eq("key", key).maybeSingle();
  if (error) throw new Error("База: " + error.message);
  return (data?.value ?? def) as T;
}
async function setSetting(key: string, value: unknown) {
  await db.from("settings").upsert({ key, value });
}
async function log(ok: boolean, message: string, details?: unknown) {
  await db.from("sync_log").insert({ ok, message, details: details ?? null });
}

type State = {
  workspace_id?: number;
  since?: number;              // unix, для инкрементальной синхронизации
  meta_at?: number;            // когда обновляли заказчиков и проекты
  backfill_before?: string;    // YYYY-MM-DD: история загружена начиная с этой даты
  backfill_done?: boolean;
  backfill_mode?: "me" | "reports";
  account_created?: string;
};

// ---------- справочники ----------
async function syncMeta(state: State) {
  const me = await toggl("/me?with_related_data=true");
  state.workspace_id = me.default_workspace_id;
  state.account_created = state.account_created || (me.created_at || "").slice(0, 10);
  const clients = (me.clients || []).filter((c: any) => c.wid === state.workspace_id && !c.server_deleted_at);
  for (const c of clients) {
    await db.from("clients").upsert({ toggl_id: c.id, name: c.name }, { onConflict: "toggl_id" });
  }
  const { data: cl } = await db.from("clients").select("id,toggl_id");
  const cmap = new Map((cl || []).map((c) => [Number(c.toggl_id), c.id]));
  const defRate = Number(await getSetting("default_rate", 1800)) || 1800;
  const projects = (me.projects || []).filter((p: any) => p.wid === state.workspace_id && !p.server_deleted_at);
  const { data: existing } = await db.from("projects").select("toggl_id");
  const known = new Set((existing || []).map((p) => Number(p.toggl_id)));
  for (const p of projects) {
    const row: Record<string, unknown> = { toggl_id: p.id, name: p.name, client_id: p.client_id ? cmap.get(p.client_id) ?? null : null };
    if (!known.has(p.id)) row.default_rate = defRate;
    await db.from("projects").upsert(row, { onConflict: "toggl_id" });
  }
  state.meta_at = Date.now();
  return { clients: clients.length, projects: projects.length };
}

// ---------- записи ----------
async function upsertEntries(list: any[], state: State) {
  const { data: pr } = await db.from("projects").select("id,toggl_id,default_rate");
  let pmap = new Map((pr || []).map((p) => [Number(p.toggl_id), p.id]));
  if (list.some((e) => e.project_id && !pmap.has(e.project_id)) && !quotaLow()) {
    await syncMeta(state);
    const { data: pr2 } = await db.from("projects").select("id,toggl_id");
    pmap = new Map((pr2 || []).map((p) => [Number(p.toggl_id), p.id]));
  }
  const { data: st } = await db.from("stages").select("id,project_id,name");
  const smap = new Map((st || []).map((s) => [s.project_id + "|" + s.name, s.id]));
  let added = 0, removed = 0;
  const rows: any[] = [];
  for (const e of list) {
    if (e.server_deleted_at || e.deleted_at) {
      await db.from("entries").delete().eq("toggl_id", e.id);
      removed++;
      continue;
    }
    if (e.workspace_id && state.workspace_id && e.workspace_id !== state.workspace_id) continue;
    const projectId = e.project_id ? pmap.get(e.project_id) ?? null : null;
    let stageId: number | null = null;
    if (projectId) {
      const name = (e.description || "").trim() || "Без описания";
      const k = projectId + "|" + name;
      stageId = smap.get(k) ?? null;
      if (!stageId) {
        const { data: ns, error } = await db.from("stages").insert({ project_id: projectId, name }).select("id").single();
        if (error) {
          const { data: ex } = await db.from("stages").select("id").eq("project_id", projectId).eq("name", name).single();
          stageId = ex!.id;
        } else stageId = ns.id;
        smap.set(k, stageId!);
      }
    }
    rows.push({
      toggl_id: e.id, project_id: projectId, stage_id: stageId,
      description: e.description || "", start_at: e.start,
      duration: e.duration, updated_at: e.at || null,
    });
  }
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await db.from("entries").upsert(rows.slice(i, i + 500), { onConflict: "toggl_id" });
    if (error) throw new Error("Запись в базу: " + error.message);
    added += Math.min(500, rows.length - i);
  }
  return { added, removed };
}

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (s: string, n: number) => { const d = new Date(s + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return ymd(d); };

async function fetchRange(state: State, start: string, end: string): Promise<any[]> {
  if (state.backfill_mode !== "reports") {
    try {
      return await toggl(`/me/time_entries?start_date=${start}&end_date=${end}`);
    } catch (e) {
      if (e instanceof TogglError && (e.status === 402 || e.status === 429)) throw e;
      state.backfill_mode = "reports"; // старые даты недоступны через /me — пробуем отчёты
    }
  }
  const out: any[] = [];
  let first_row_number = 1;
  for (let page = 0; page < 20 && !quotaLow(4); page++) {
    const rows = await toggl(`https://api.track.toggl.com/reports/api/v3/workspace/${state.workspace_id}/search/time_entries`, {
      method: "POST",
      body: JSON.stringify({ start_date: start, end_date: end, page_size: 50, first_row_number, order_by: "date", order_dir: "ASC" }),
    });
    if (!rows || !rows.length) break;
    for (const r of rows) {
      for (const t of r.time_entries || []) {
        out.push({ id: t.id, project_id: r.project_id, description: r.description, start: t.start, duration: t.seconds, at: t.at, workspace_id: state.workspace_id });
      }
    }
    const last = rows[rows.length - 1]?.row_number;
    if (!last || rows.length < 50) break;
    first_row_number = last + 1;
  }
  return out;
}

async function sync(force = false) {
  const state = await getSetting<State>("sync_state", {});
  const summary: Record<string, unknown> = {};
  if (force || !state.workspace_id || !state.meta_at || Date.now() - state.meta_at > 6 * 3600e3) {
    summary.meta = await syncMeta(state);
  }
  // свежие изменения
  const now = Math.floor(Date.now() / 1000);
  let fresh: any[];
  if (state.since) {
    fresh = await toggl(`/me/time_entries?since=${state.since}`);
  } else {
    const end = addDays(ymd(new Date()), 1), start = addDays(end, -89);
    fresh = await toggl(`/me/time_entries?start_date=${start}&end_date=${end}`);
    state.backfill_before = state.backfill_before || start;
  }
  summary.recent = await upsertEntries(fresh, state);
  state.since = now - 120;
  // история — понемногу, пока есть запас квоты
  let windows = 0;
  while (!state.backfill_done && !quotaLow(10) && windows < 3) {
    const end = state.backfill_before!;
    const start = addDays(end, -89);
    const list = await fetchRange(state, start, end);
    const r = await upsertEntries(list, state);
    summary.history = { ...(summary.history as object || {}), [start]: r.added };
    state.backfill_before = start;
    windows++;
    const floor = state.account_created || "2006-01-01";
    if (start <= floor) state.backfill_done = true;
  }
  // этапы без записей, комментариев и выплат больше не нужны
  await db.rpc("cleanup_empty_stages").then(() => {}, () => {});
  await setSetting("sync_state", state);
  summary.quota = quota;
  summary.history_from = state.backfill_done ? "вся история" : state.backfill_before;
  return summary;
}

// ---------- действия из CRM ----------
async function wid(): Promise<number> {
  const s = await getSetting<State>("sync_state", {});
  if (s.workspace_id) return s.workspace_id;
  await syncMeta(s);
  await setSetting("sync_state", s);
  return s.workspace_id!;
}

async function action(body: any) {
  const w = await wid();
  switch (body.action) {
    case "createClient": {
      const c = await toggl(`/workspaces/${w}/clients`, { method: "POST", body: JSON.stringify({ name: body.name, wid: w }) });
      const { data, error } = await db.from("clients").insert({ toggl_id: c.id, name: c.name, notes: body.notes || "" }).select().single();
      if (error) throw error;
      return data;
    }
    case "renameClient": {
      const { data: c } = await db.from("clients").select("toggl_id").eq("id", body.id).single();
      if (c?.toggl_id) await toggl(`/workspaces/${w}/clients/${c.toggl_id}`, { method: "PUT", body: JSON.stringify({ name: body.name }) });
      await db.from("clients").update({ name: body.name }).eq("id", body.id);
      return { ok: true };
    }
    case "createProject": {
      const c = body.client_id ? (await db.from("clients").select("toggl_id").eq("id", body.client_id).single()).data : null;
      const p = await toggl(`/workspaces/${w}/projects`, {
        method: "POST",
        body: JSON.stringify({ name: body.name, client_id: c?.toggl_id || null, active: true, is_private: true }),
      });
      const { data, error } = await db.from("projects").insert({
        toggl_id: p.id, name: p.name, client_id: body.client_id, default_rate: body.default_rate || 1800,
      }).select().single();
      if (error) throw error;
      return data;
    }
    case "renameProject": {
      const { data: p } = await db.from("projects").select("toggl_id").eq("id", body.id).single();
      if (p?.toggl_id) await toggl(`/workspaces/${w}/projects/${p.toggl_id}`, { method: "PUT", body: JSON.stringify({ name: body.name }) });
      await db.from("projects").update({ name: body.name }).eq("id", body.id);
      return { ok: true };
    }
    case "renameStage": {
      const name = String(body.name || "").trim();
      if (!name) throw new Error("Пустое название");
      const { data: st } = await db.from("stages").select("id,project_id,name").eq("id", body.stage_id).single();
      if (!st) throw new Error("Этап не найден");
      const { data: ents } = await db.from("entries").select("toggl_id").eq("stage_id", st.id);
      const ids = (ents || []).map((e) => e.toggl_id);
      for (let i = 0; i < ids.length; i += 100) {
        await toggl(`/workspaces/${w}/time_entries/${ids.slice(i, i + 100).join(",")}`, {
          method: "PATCH",
          body: JSON.stringify([{ op: "replace", path: "/description", value: name }]),
        });
      }
      await db.from("entries").update({ description: name }).eq("stage_id", st.id);
      const { data: target } = await db.from("stages").select("id").eq("project_id", st.project_id).eq("name", name).neq("id", st.id).maybeSingle();
      if (target) {
        await db.from("entries").update({ stage_id: target.id }).eq("stage_id", st.id);
        await db.from("comments").update({ stage_id: target.id }).eq("stage_id", st.id);
        await db.from("payment_allocations").update({ stage_id: target.id }).eq("stage_id", st.id);
        await db.from("stages").delete().eq("id", st.id);
        return { merged_into: target.id, entries: ids.length };
      }
      await db.from("stages").update({ name }).eq("id", st.id);
      return { renamed: st.id, entries: ids.length };
    }
    default:
      throw new Error("Неизвестное действие");
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
  let body: any = {};
  try { body = await req.json(); } catch { /* пусто */ }
  const action_ = body.action || "sync";

  // кто вызывает: расписание (секрет из таблицы settings) или владелец CRM
  const cronSecret = req.headers.get("x-cron-secret");
  let allowed = false;
  try {
    if (cronSecret) allowed = cronSecret === (await getSetting<string>("cron_secret", ""));
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
  if (!allowed) {
    const jwt = (req.headers.get("Authorization") || "").replace("Bearer ", "");
    const { data } = await db.auth.getUser(jwt);
    allowed = data?.user?.email === OWNER;
  }
  if (!allowed) return json({ error: "Нет доступа" }, 401);

  try {
    if (action_ === "sync") {
      const s = await sync(!!body.force);
      await log(true, "Синхронизация", s);
      return json(s);
    }
    const r = await action(body);
    await log(true, "Действие: " + action_, { request: { ...body }, result: r });
    return json(r);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await log(false, (action_ === "sync" ? "Синхронизация: " : "Действие " + action_ + ": ") + msg);
    return json({ error: msg, quota }, 500);
  }
});
