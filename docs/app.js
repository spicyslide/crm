import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
import { SUPABASE_URL, SUPABASE_KEY, OWNER } from "./config.js";

const sb = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
const $ = (s, r = document) => r.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const num = (v) => { const n = parseFloat(String(v ?? "").replace(/\s/g, "").replace(",", ".")); return isFinite(n) ? n : 0; };
const nf = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 });
const money = (n) => nf.format(Math.round(n || 0)) + " ₽";
// неполная минута считается целой
const fmtH = (s) => { s = Math.ceil((s || 0) / 60) * 60; return Math.floor(s / 3600) + ":" + String(Math.floor((s % 3600) / 60)).padStart(2, "0"); };
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
const parseDay = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
const addDays = (s, n) => { const d = parseDay(s); d.setDate(d.getDate() + n); return ymd(d); };
const weekStart = (s) => { const d = parseDay(s); const w = (d.getDay() + 6) % 7; d.setDate(d.getDate() - w); return ymd(d); };
const MON = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
const MON1 = ["январь", "февраль", "март", "апрель", "май", "июнь", "июль", "август", "сентябрь", "октябрь", "ноябрь", "декабрь"];
const WD = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
const ruDay = (s) => { const d = parseDay(s); return d.getDate() + " " + MON[d.getMonth()]; };
const ruDate = (s) => { const d = parseDay(s); return pad(d.getDate()) + "." + pad(d.getMonth() + 1) + "." + d.getFullYear(); };
const ago = (iso) => { const m = Math.round((Date.now() - new Date(iso)) / 60000); if (m < 1) return "только что"; if (m < 60) return m + " мин назад"; const h = Math.round(m / 60); if (h < 24) return h + " ч назад"; return ruDay(ymd(new Date(iso))); };
const today = () => ymd(new Date());
const isoWeek = (s) => { const d = parseDay(s); d.setDate(d.getDate() + 3 - ((d.getDay() + 6) % 7)); const y = new Date(d.getFullYear(), 0, 4); return 1 + Math.round(((d - y) / 864e5 - 3 + ((y.getDay() + 6) % 7)) / 7); };

// ---------- данные ----------
const D = { clients: [], projects: [], stages: [], totals: [], days: [], payments: [], allocs: [], comments: [], log: [], state: {}, defaultRate: 1800 };
let I = {};
const ui = { open: new Set(), view: "stages", loaded: false };

async function all(table, select = "*", order) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    let q = sb.from(table).select(select).range(from, from + 999);
    if (order) q = q.order(order[0], { ascending: order[1] !== false });
    const { data, error } = await q;
    if (error) throw error;
    out.push(...data);
    if (data.length < 1000) break;
  }
  return out;
}

async function load() {
  const [clients, projects, stages, totals, days, payments, allocs, comments, log, settings] = await Promise.all([
    all("clients", "*", ["name"]), all("projects", "*", ["name"]), all("stages"), all("stage_totals"),
    all("stage_days", "stage_id,project_id,day,secs"), all("payments", "*", ["paid_on", false]), all("payment_allocations"),
    all("comments", "*", ["created_at"]),
    sb.from("sync_log").select("*").order("at", { ascending: false }).limit(30).then((r) => r.data || []),
    all("settings", "key,value"),
  ]);
  Object.assign(D, { clients, projects, stages, totals, days, payments, allocs, comments, log });
  const set = Object.fromEntries(settings.map((s) => [s.key, s.value]));
  D.state = set.sync_state || {};
  D.defaultRate = Number(set.default_rate) || 1800;
  D.paidUntil = set.paid_until || null;
  D.mailTo = set.mail_to ?? "elena.spasibko@tooltech.ru";
  D.mailCc = set.mail_cc ?? "mi@tooltech.ru";
  index();
  ui.loaded = true;
}

// ---------- резервная копия ----------
// Настройки — только по списку: в таблице settings лежит и cron_secret, в файл он попадать не должен.
const BACKUP_SETTINGS = ["default_rate", "paid_until", "mail_to", "mail_cc"];
async function backupData() {
  const names = ["clients", "projects", "stages", "entries", "comments", "payments", "payment_allocations"];
  // сортировка по ключу нужна, чтобы постраничная загрузка не теряла строки
  const rows = await Promise.all(names.map((t) => all(t, "*", [t === "entries" ? "toggl_id" : "id"])));
  const tables = Object.fromEntries(names.map((t, i) => [t, rows[i]]));
  // без входа база отвечает пустыми списками, а не ошибкой
  if (!tables.projects.length) throw new Error("база вернула пустой список проектов, войдите заново");
  const { data, error } = await sb.from("settings").select("key,value").in("key", BACKUP_SETTINGS);
  if (error) throw error;
  tables.settings = data;
  return { app: "Sapa", version: 1, created_at: new Date().toISOString(), counts: Object.fromEntries(Object.entries(tables).map(([t, r]) => [t, r.length])), tables };
}

function index() {
  I = { C: {}, P: {}, S: {}, T: {}, pStages: {}, cProjects: {}, sDays: {}, pDays: {}, sComments: {}, pay: {} };
  D.clients.forEach((c) => (I.C[c.id] = c));
  D.projects.forEach((p) => { I.P[p.id] = p; const k = p.client_id || 0; (I.cProjects[k] ||= []).push(p); });
  D.stages.forEach((s) => { I.S[s.id] = s; (I.pStages[s.project_id] ||= []).push(s); });
  D.totals.forEach((t) => (I.T[t.stage_id] = t));
  D.days.forEach((d) => { (I.sDays[d.stage_id] ||= []).push(d); (I.pDays[d.project_id] ||= []).push(d); });
  D.comments.forEach((c) => (I.sComments[c.stage_id] ||= []).push(c));
  D.payments.forEach((p) => (I.pay[p.id] = p));
}
const rateOf = (sid) => Number(I.T[sid]?.rate ?? D.defaultRate);
const dayMoney = (d) => (Number(d.secs) / 3600) * rateOf(d.stage_id);
const stageDue = (sid) => { const t = I.T[sid]; return t ? Number(t.cost_net) - Number(t.paid) - Number(t.prepaid || 0) : 0; };

function proj(pid) {
  const o = { secs: 0, cost: 0, net: 0, paid: 0, prepaid: 0, due: 0, days: new Set(), last: null, n: 0 };
  for (const s of I.pStages[pid] || []) {
    const t = I.T[s.id]; if (!t) continue;
    o.secs += Number(t.secs); o.cost += Number(t.cost); o.net += Number(t.cost_net);
    o.paid += Number(t.paid) + Number(t.prepaid || 0); o.prepaid += Number(t.prepaid || 0);
    if (s.paid_until && (!o.paidTo || s.paid_until < o.paidTo)) o.paidTo = s.paid_until;
    o.due += Math.max(0, stageDue(s.id)); o.n++;
    if (t.last_at && (!o.last || t.last_at > o.last)) o.last = t.last_at;
  }
  for (const d of I.pDays[pid] || []) o.days.add(d.day);
  return o;
}
const totalDue = () => D.stages.reduce((a, s) => a + Math.max(0, stageDue(s.id)), 0);
const clientName = (p) => (p.client_id ? I.C[p.client_id]?.name || "—" : "Без заказчика");

// ---------- служебное ----------
function toast(t, err) { const el = $("#toast"); el.textContent = t; el.className = err ? "err" : ""; el.style.display = "block"; clearTimeout(toast.t); toast.t = setTimeout(() => (el.style.display = "none"), err ? 6000 : 3000); }
async function fn(body) {
  const { data, error } = await sb.functions.invoke("toggl", { body });
  if (error) { let m = error.message; try { const j = await error.context.json(); m = j.error || m; } catch { /* */ } throw new Error(m); }
  return data;
}
async function run(task, okMsg) {
  try { const r = await task(); if (okMsg) toast(okMsg); await load(); render(); return r; }
  catch (e) { toast(e.message || String(e), true); }
}
function closeModal() { $("#modal").innerHTML = ""; }
function modal(html, onSubmit, cls = "") {
  $("#modal").innerHTML = `<div class="ov"><form class="${cls}" novalidate>${html}</form></div>`;
  const ov = $("#modal .ov"), f = $("#modal form");
  ov.addEventListener("mousedown", (e) => { if (e.target === ov) closeModal(); });
  f.addEventListener("click", (e) => { if (e.target.closest("[data-close]")) { e.preventDefault(); closeModal(); } });
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const b = f.querySelector("button[type=submit]"); if (b) { b.disabled = true; }
    try { if ((await onSubmit(new FormData(f), f)) !== false) closeModal(); }
    catch (err) { toast(err.message || String(err), true); }
    if (b) b.disabled = false;
  });
  setTimeout(() => f.querySelector("input,textarea,select")?.focus(), 30);
  return f;
}
const acts = (ok) => `<div class="acts"><button type="button" class="btn" data-close>Отмена</button><button type="submit" class="btn pri">${ok}</button></div>`;
function confirmDlg(text, ok, fnYes) { modal(`<h3>Точно?</h3><p style="margin:0">${esc(text)}</p>${acts(esc(ok))}`, async () => { await run(fnYes); }); }
async function copy(text) { try { await navigator.clipboard.writeText(text); toast("Скопировано"); } catch { modal(`<h3>Скопируйте текст</h3><textarea readonly style="min-height:280px">${esc(text)}</textarea><div class="acts"><button type="button" class="btn" data-close>Готово</button></div>`, () => {}); } }

// ---------- боковая панель ----------
function side(route) {
  const recent = [...D.totals].filter((t) => t.last_at).sort((a, b) => (a.last_at < b.last_at ? 1 : -1)).slice(0, 5);
  const clients = [...D.clients].sort((a, b) => a.name.localeCompare(b.name, "ru"));
  const noClient = (I.cProjects[0] || []).length;
  const last = D.log[0];
  const okLast = D.log.find((l) => l.ok && /Синхронизация/.test(l.message));
  const status = !last ? `<span class="dot wait"></span><b class="sm">Синхронизации ещё не было</b>` :
    last.ok ? `<span class="dot"></span><b class="sm">Toggl синхронизирован</b>` : `<span class="dot bad"></span><b class="sm">Ошибка синхронизации</b>`;
  return `<nav class="side">
  <div class="brandrow"><a class="brand" href="#/"><img src="logo-mark.svg" alt="" width="28" height="28">Sapa</a><span class="ext"><a class="toggl" href="https://track.toggl.com/timer" target="_blank" rel="noopener" title="Открыть Toggl Track">Toggl ↗</a><a class="toggl" href="https://drive.google.com/drive/u/1/my-drive" target="_blank" rel="noopener" title="Открыть Google Диск">Drive ↗</a></span></div>
  <div class="search"><input type="search" id="q" placeholder="Заказчик, проект, этап" aria-label="Поиск"><div class="sres" id="qres" hidden></div></div>
  <div class="navl"><a href="#/" class="${route.name === "home" ? "cur" : ""}">Сводка</a><a href="#/settings" class="${route.name === "settings" ? "cur" : ""}">Настройки и Toggl</a></div>
  <div class="navl"><div class="cap">ПОСЛЕДНИЕ ЭТАПЫ В РАБОТЕ</div>
   ${recent.map((t) => { const p = I.P[t.project_id] || {}; return `<a href="#/p/${p.id}" class="${route.name === "project" && route.id == p.id ? "cur" : ""}"><span class="two"><span>${esc(t.name)}</span><span>${esc(p.name)} · ${esc(clientName(p))}</span></span></a>`; }).join("") || '<span class="mu sm" style="padding:0 10px">Пока нет записей</span>'}
  </div>
  <div class="navl"><div class="cap">ЗАКАЗЧИКИ</div>
   ${clients.map((c) => `<a href="#/c/${c.id}" class="${route.name === "client" && route.id == c.id ? "cur" : ""}"><span>${esc(c.name)}</span><span class="mu sm">${(I.cProjects[c.id] || []).length}</span></a>`).join("")}
   ${noClient ? `<a href="#/c/0" class="${route.name === "client" && route.id == 0 ? "cur" : ""}"><span>Без заказчика</span><span class="mu sm">${noClient}</span></a>` : ""}
  </div>
  <div class="syncbox"><div class="row">${status}</div>
   <span class="mu sm">${okLast ? "Последняя: " + ago(okLast.at) : ""}${okLast ? " · " : ""}авто каждые 15 мин</span>
   <button class="btn sm" data-act="sync">Обновить сейчас</button></div>
 </nav>`;
}

// ---------- сводка ----------
function vHome(route) {
  const ws = route.week || weekStart(today());
  const wdays = [...Array(7)].map((_, i) => addDays(ws, i));
  const mid = parseDay(addDays(ws, 3)), mKey = mid.getFullYear() + "-" + pad(mid.getMonth() + 1);
  let wS = 0, wM = 0, mS = 0, mM = 0; const per = {}, perDay = {};
  for (const d of D.days) {
    const m = dayMoney(d), s = Number(d.secs);
    if (d.day.startsWith(mKey)) { mS += s; mM += m; }
    if (d.day >= ws && d.day <= wdays[6]) {
      wS += s; wM += m; (perDay[d.day] ||= { s: 0, m: 0 }); perDay[d.day].s += s; perDay[d.day].m += m;
      const p = (per[d.project_id] ||= { s: 0, m: 0, st: new Set() }); p.s += s; p.m += m; p.st.add(I.S[d.stage_id]?.name);
    }
  }
  const mx = Math.max(1, ...wdays.map((d) => perDay[d]?.s || 0));
  const rows = Object.entries(per).sort((a, b) => b[1].s - a[1].s);
  const due = totalDue(); const td = today();
  const wlabel = `${parseDay(ws).getDate()}${parseDay(ws).getMonth() !== parseDay(wdays[6]).getMonth() ? " " + MON[parseDay(ws).getMonth()] : ""} – ${ruDay(wdays[6])} ${parseDay(wdays[6]).getFullYear()}`;
  return `<div class="top"><h1>Сводка</h1><button class="btn pri" data-act="newProject">+ Проект</button></div>
  <div class="row">
   <a class="btn icon" href="#/w/${addDays(ws, -7)}" aria-label="Предыдущая неделя">‹</a>
   <div class="btn" style="cursor:default"><b>${wlabel}</b>&nbsp;<span class="mu">неделя ${isoWeek(ws)}</span></div>
   <a class="btn icon" href="#/w/${addDays(ws, 7)}" aria-label="Следующая неделя">›</a>
   ${ws !== weekStart(td) ? `<a class="btn link" href="#/">К текущей неделе</a>` : ""}
  </div>
  <div class="kpis">
   <div class="kpi"><span>Отработано за неделю</span><b>${fmtH(wS)}</b><div class="sub"><span class="mu">За ${MON1[mid.getMonth()]}</span><b>${fmtH(mS)}</b></div></div>
   <div class="kpi"><span>Заработано за неделю</span><b>${money(wM)}</b><div class="sub"><span class="mu">За ${MON1[mid.getMonth()]}</span><b>${money(mM)}</b></div></div>
   <div class="kpi hi"><span>К выплате</span><b>${money(due)}</b><div class="row kbtns"><button class="btn dark" data-act="pay" ${due > 0 ? "" : "disabled"}>Оплачено…</button><button class="btn" data-act="mail" ${due > 0 ? "" : "disabled"}>Письмо на оплату</button></div></div>
  </div>
  <section class="card"><h2 style="margin-bottom:12px">По дням</h2><div class="days">
   ${wdays.map((d, i) => { const v = perDay[d] || { s: 0, m: 0 }; return `<div class="${d === td ? "today" : ""}" style="display:flex;flex-direction:column;gap:4px"><div class="bar"><i style="height:${Math.max(1, (v.s / mx) * 100)}%"></i></div><b class="sm">${WD[i]} ${parseDay(d).getDate()}</b><span class="sm">${fmtH(v.s)}</span><span class="sm mu num" style="text-align:left">${v.s ? money(v.m) : "—"}</span></div>`; }).join("")}
  </div></section>
  <section class="card"><h2 style="margin-bottom:8px">По проектам за неделю</h2>
  ${rows.length ? `<div class="tw"><table style="min-width:620px"><thead><tr><th>Проект · заказчик</th><th>Этапы недели</th><th class="num">Время</th><th class="num">Заработано</th><th class="num">К выплате</th></tr></thead><tbody>
   ${rows.map(([pid, v]) => { const p = I.P[pid] || {}; return `<tr><td><a class="b" href="#/p/${pid}">${esc(p.name || "Без проекта")}</a><div class="mu sm">${esc(clientName(p))}</div></td><td class="sm">${esc([...v.st].filter(Boolean).join(", "))}</td><td class="num">${fmtH(v.s)}</td><td class="num">${money(v.m)}</td><td class="num b">${money(proj(pid).due)}</td></tr>`; }).join("")}
   <tr class="tot"><td>Итого</td><td></td><td class="num">${fmtH(wS)}</td><td class="num">${money(wM)}</td><td class="num">${money(rows.reduce((a, [pid]) => a + proj(pid).due, 0))}</td></tr>
  </tbody></table></div>` : `<p class="mu" style="margin:0">На этой неделе записей нет.</p>`}
  </section>`;
}

// ---------- заказчик ----------
function vClient(id) {
  const c = id == 0 ? { id: 0, name: "Без заказчика", notes: null } : I.C[id];
  if (!c) return `<div class="empty">Заказчик не найден. <a href="#/">К сводке</a></div>`;
  const ps = (I.cProjects[c.id] || []).map((p) => ({ p, a: proj(p.id) })).sort((x, y) => (y.a.last || "").localeCompare(x.a.last || ""));
  const due = ps.reduce((s, x) => s + x.a.due, 0);
  return `<div class="top"><div><div class="crumb"><a href="#/">Сводка</a> › Заказчик</div><h1>${esc(c.name)}</h1>${c.toggl_id ? '<span class="chip" style="margin-top:8px">↔ связан с Toggl</span>' : ""}</div>
   <div class="row">${c.id ? `<button class="btn" data-act="renameClient" data-id="${c.id}">Переименовать</button>` : ""}<button class="btn pri" data-act="newProject" data-id="${c.id}">+ Проект</button></div></div>
  <div class="kpi hi" style="align-self:flex-start;min-width:260px"><span>К выплате</span><b>${money(due)}</b></div>
  <section style="display:flex;flex-direction:column;gap:10px"><div class="row" style="justify-content:space-between"><h2>Проекты</h2><span class="mu sm">сначала с недавней активностью</span></div>
  <div class="plist">${ps.map(({ p, a }) => `<a class="prow" href="#/p/${p.id}"><div class="nm"><b style="font-size:17px">${esc(p.name)}</b><span class="mu sm">${a.n} ${plural(a.n, "этап", "этапа", "этапов")}${a.last ? " · последняя запись " + ruDay(ymd(new Date(a.last))) : ""}</span></div>
   <div class="v"><span class="mu sm">Время</span><b>${fmtH(a.secs)}</b></div><div class="v"><span class="mu sm">Стоимость</span><b class="num" style="text-align:left">${money(a.net)}</b></div><div class="v"><span class="mu sm">К выплате</span><b class="num" style="text-align:left">${money(a.due)}</b></div><span class="mu" aria-hidden="true" style="font-size:20px">›</span></a>`).join("") || '<div class="empty">Проектов пока нет</div>'}</div></section>
  ${c.id ? `<section class="card" style="display:flex;flex-direction:column;gap:10px"><div class="row" style="justify-content:space-between"><h2>Заметки о заказчике</h2><span class="mu sm">только в CRM</span></div>
   <textarea id="cnotes" data-id="${c.id}" aria-label="Заметки о заказчике" placeholder="Как выставлять счета, с кем согласовывать…" style="min-height:96px">${esc(c.notes)}</textarea></section>` : ""}`;
}
const plural = (n, a, b, c) => { const m = n % 10, h = n % 100; return m === 1 && h !== 11 ? a : m >= 2 && m <= 4 && (h < 12 || h > 14) ? b : c; };

// ---------- проект ----------
function vProject(id) {
  const p = I.P[id]; if (!p) return `<div class="empty">Проект не найден. <a href="#/">К сводке</a></div>`;
  const a = proj(p.id);
  const sts = (I.pStages[p.id] || []).map((s) => ({ s, t: I.T[s.id] || {} })).sort((x, y) => (x.t.first_day || "9").localeCompare(y.t.first_day || "9"));
  const disc = Number(p.discount_pct) || 0;
  const pays = {};
  for (const al of D.allocs) { const s = I.S[al.stage_id]; if (s?.project_id === p.id) { (pays[al.payment_id] ||= 0); pays[al.payment_id] += Number(al.amount); } }
  const payRows = Object.entries(pays).map(([pid, amt]) => ({ pay: I.pay[pid], amt })).filter((x) => x.pay).sort((x, y) => (x.pay.paid_on < y.pay.paid_on ? 1 : -1));
  let table;
  if (ui.view === "days") {
    const byDay = {};
    for (const d of I.pDays[p.id] || []) { const o = (byDay[d.day] ||= { s: 0, m: 0, st: new Set() }); o.s += Number(d.secs); o.m += dayMoney(d); o.st.add(I.S[d.stage_id]?.name); }
    const ks = Object.keys(byDay).sort().reverse();
    table = `<div class="tw"><table style="min-width:560px"><thead><tr><th>Дата</th><th>Этапы</th><th class="num">Время</th><th class="num">Стоимость</th></tr></thead><tbody>
     ${ks.map((k) => `<tr><td style="white-space:nowrap">${ruDate(k)}</td><td>${esc([...byDay[k].st].join(", "))}</td><td class="num">${fmtH(byDay[k].s)}</td><td class="num">${money(byDay[k].m)}</td></tr>`).join("")}
     <tr class="tot"><td>Итого</td><td>${ks.length} ${plural(ks.length, "день", "дня", "дней")}</td><td class="num">${fmtH(a.secs)}</td><td class="num">${money(a.cost)}</td></tr></tbody></table></div>`;
  } else {
    table = `<div class="tw"><table style="min-width:700px"><thead><tr><th>Этап</th><th>Ставка, ₽/ч</th><th class="num">Дней</th><th class="num">Время</th><th class="num">Стоимость</th><th class="num">Комментарии</th><th></th></tr></thead><tbody>
     ${sts.map(({ s, t }) => { const op = ui.open.has(s.id); const nc = (I.sComments[s.id] || []).length; return `<tr class="${op ? "open" : ""}"><td><b>${esc(s.name)}</b></td>
      <td><input class="rate ${s.rate != null ? "own" : ""}" data-rate="${s.id}" inputmode="decimal" value="${nf.format(rateOf(s.id))}" aria-label="Ставка этапа ${esc(s.name)}" title="${s.rate != null ? "Своя ставка этапа. Очистите поле, чтобы вернуть ставку проекта" : "Ставка проекта"}"></td>
      <td class="num">${t.days || 0}</td><td class="num">${fmtH(t.secs)}</td><td class="num b">${money(t.cost)}</td><td class="num mu">${nc || "—"}</td>
      <td style="text-align:center"><button class="btn link" data-act="toggle" data-id="${s.id}" aria-expanded="${op}" aria-label="Подробнее">${op ? "▴" : "▾"}</button></td></tr>
      ${op ? `<tr><td colspan="7" style="padding:0;border:0">${stageDetail(s)}</td></tr>` : ""}`; }).join("")}
     <tr class="tot"><td>Итого</td><td></td><td class="num">${a.days.size}</td><td class="num">${fmtH(a.secs)}</td><td class="num">${money(a.cost)}</td><td></td><td></td></tr></tbody></table></div>`;
  }
  return `<div class="top"><div><div class="crumb"><a href="#/">Сводка</a> › <a href="#/c/${p.client_id || 0}">${esc(clientName(p))}</a></div><h1>${esc(p.name)}</h1>${p.toggl_id ? '<span class="chip" style="margin-top:8px">↔ проект в Toggl</span>' : ""}</div>
   <div class="row"><button class="btn" data-act="editProject" data-id="${p.id}">Изменить</button><button class="btn" data-act="copyEst" data-id="${p.id}">Скопировать смету</button></div></div>
  <div class="strip">
   <div><span>Рабочих дней</span><b>${a.days.size}</b><span>дни с записями</span></div>
   <div><span>Общее время</span><b>${fmtH(a.secs)}</b><span>из Toggl</span></div>
   <div><span>Стоимость</span><b>${money(a.cost)}</b><span>по ставкам этапов</span></div>
   <div><span>Скидка</span><b>${disc}%</b><span>− ${money(a.cost - a.net)}</span></div>
   <div><span>Выплаты</span><b>${money(a.paid)}</b><span>${a.prepaid ? (a.paidTo ? "в т.ч. оплачено ранее" : "в т.ч. оплачено до " + ruDate(D.paidUntil)) : payRows.length + " " + plural(payRows.length, "выплата", "выплаты", "выплат")}</span></div>
   <div class="hi"><span>К выплате</span><b>${money(a.due)}</b><span>стоимость − скидка − выплаты</span></div>
  </div>
  <section class="card"><div class="row" style="justify-content:space-between;margin-bottom:10px"><div><h2>Этапы</h2><span class="mu sm">Этап = описание записи в Toggl. Новые описания появляются здесь сами.</span></div>
   <div class="seg"><button class="${ui.view !== "days" ? "on" : ""}" data-act="view" data-id="stages">По этапам</button><button class="${ui.view === "days" ? "on" : ""}" data-act="view" data-id="days">По дням</button></div></div>
   ${sts.length ? table : '<p class="mu" style="margin:0">Записей по проекту пока нет. Запустите таймер в Toggl с этим проектом — этапы появятся после синхронизации.</p>'}
  </section>
  <div class="row" style="align-items:flex-start;gap:20px">
   <section class="card pays" style="flex:1 1 420px"><div class="row" style="justify-content:space-between;margin-bottom:6px"><h2>Выплаты</h2><button class="btn sm" data-act="pay" data-id="${p.id}" ${a.due > 0 ? "" : "disabled"}>+ Выплата</button></div>
    ${a.prepaid ? `<div class="pr"><span>${a.paidTo ? "ранее" : "до " + ruDate(D.paidUntil)}</span><span class="mu">Оплачено ранее — до начала учёта в CRM</span><b class="num">${money(a.prepaid)}</b><span></span></div>` : ""}
    ${payRows.map(({ pay, amt }) => `<div class="pr"><span>${ruDate(pay.paid_on)}</span><span>${esc(pay.note || "—")}${Number(pay.amount) !== amt ? ` <span class="mu sm">(из ${money(pay.amount)})</span>` : ""}</span><b class="num">${money(amt)}</b><button class="btn link danger" data-act="delPay" data-id="${pay.id}" aria-label="Удалить выплату">✕</button></div>`).join("") || (a.prepaid ? "" : '<p class="mu" style="margin:0">Выплат ещё не было.</p>')}
    ${payRows.length || a.prepaid ? `<div class="pr"><span class="mu">Итого</span><span></span><b class="num">${money(a.paid)}</b><span></span></div>` : ""}
   </section>
   <section class="card calc" style="flex:1 1 320px"><h2>Расчёт</h2>
    <div><span>Стоимость по этапам</span><span class="num">${money(a.cost)}</span></div>
    <label>Скидка на проект<span class="row"><input class="rate" style="width:72px" id="disc" data-id="${p.id}" inputmode="decimal" value="${disc}" aria-label="Скидка в процентах">%</span></label>
    <div><span>Выплачено</span><span class="num">− ${money(a.paid)}</span></div>
    <div class="fin"><b>К выплате</b><b class="num" style="font-size:20px">${money(a.due)}</b></div>
   </section>
  </div>`;
}

function stageDetail(s) {
  const days = [...(I.sDays[s.id] || [])].sort((a, b) => (a.day < b.day ? 1 : -1));
  const cms = I.sComments[s.id] || [];
  return `<div class="detail"><div><div class="row" style="justify-content:space-between"><b>${esc(s.name)} · по дням</b><button class="btn sm" data-act="renameStage" data-id="${s.id}">Переименовать этап</button></div>
   ${days.map((d) => `<div class="dl"><span>${ruDay(d.day)} ${parseDay(d.day).getFullYear() !== new Date().getFullYear() ? parseDay(d.day).getFullYear() : ""}</span><span class="num">${fmtH(d.secs)}</span><span class="num">${money(dayMoney(d))}</span></div>`).join("")}
   <span class="mu sm">Время приходит из Toggl и правится там же</span></div>
  <div><b>Комментарии · только в CRM</b>
   ${cms.map((c) => `<div class="cm"><div class="h"><span>${ruDay(ymd(new Date(c.created_at)))}, ${pad(new Date(c.created_at).getHours())}:${pad(new Date(c.created_at).getMinutes())}</span><button data-act="delComment" data-id="${c.id}" aria-label="Удалить комментарий">✕</button></div>${esc(c.body)}</div>`).join("")}
   <label class="fl">Новый комментарий<textarea id="cm-${s.id}" placeholder="Правки, договорённости, ссылки…"></textarea></label>
   <button class="btn sm" style="align-self:flex-start" data-act="addComment" data-id="${s.id}">Добавить</button></div></div>`;
}

// ---------- настройки ----------
function vSettings() {
  const st = D.state || {};
  return `<div class="top"><div><div class="crumb"><a href="#/">Сводка</a></div><h1>Настройки и Toggl</h1></div><button class="btn" data-act="logout">Выйти</button></div>
  <div class="kpis">
   <div class="kpi"><span>Рабочее пространство Toggl</span><b style="font-size:20px">${st.workspace_id ? "#" + st.workspace_id : "не подключено"}</b></div>
   <div class="kpi"><span>История загружена</span><b style="font-size:20px">${st.backfill_done ? "полностью" : st.backfill_before ? "с " + ruDate(st.backfill_before) : "ещё нет"}</b><span class="mu sm">${st.backfill_done ? "" : "догружается понемногу: у бесплатного Toggl лимит 30 запросов в час"}</span></div>
  </div>
  <section class="card" style="display:flex;flex-direction:column;gap:12px;max-width:560px">
   <h2>Ставка по умолчанию</h2><p class="mu" style="margin:0">Её получают новые проекты из Toggl. Новый этап получает ставку своего проекта.</p>
   <div class="row"><input class="f" id="defrate" inputmode="decimal" value="${nf.format(D.defaultRate)}" style="width:160px" aria-label="Ставка по умолчанию"><span>₽/ч</span><button class="btn" data-act="saveRate">Сохранить</button></div>
  </section>
  <section class="card" style="display:flex;flex-direction:column;gap:12px;max-width:560px">
   <h2>Письмо на оплату</h2><p class="mu" style="margin:0">Адреса для кнопки «Письмо на оплату» на сводке. Несколько адресов — через запятую.</p>
   <label class="fl">Кому<input class="f" id="mailto" type="text" value="${esc(D.mailTo)}"></label>
   <label class="fl">Копия<input class="f" id="mailcc" type="text" value="${esc(D.mailCc)}"></label>
   <div class="row"><button class="btn" data-act="saveMail">Сохранить</button></div>
  </section>
  <section class="card" style="max-width:560px">
   <form id="pwf" method="post" action="#" style="display:flex;flex-direction:column;gap:12px">
   <h2>Пароль для входа</h2><p class="mu" style="margin:0">Задайте или смените пароль — тогда входить можно по почте и паролю, без ссылки из письма. Браузер предложит его сохранить.</p>
   <input type="email" name="email" value="${esc(OWNER)}" autocomplete="username" readonly hidden>
   <label class="fl">Новый пароль<input class="f" type="password" id="pw1" autocomplete="new-password" minlength="8" required></label>
   <label class="fl">Ещё раз<input class="f" type="password" id="pw2" autocomplete="new-password" minlength="8" required></label>
   <div class="row"><button class="btn" type="submit">Сохранить пароль</button></div>
   </form>
  </section>
  <section class="card" style="display:flex;flex-direction:column;gap:12px;max-width:560px">
   <h2>Резервная копия</h2><p class="mu" style="margin:0">Файл со всеми данными: заказчики, проекты, этапы, ставки, скидки, выплаты, комментарии, заметки и время. Храните его в надёжном месте, например на Google Диске.</p>
   <div class="row"><button class="btn" data-act="backup">Скачать копию</button></div>
  </section>
  <section class="card"><div class="row" style="justify-content:space-between;margin-bottom:8px"><h2>Журнал синхронизации</h2><button class="btn sm" data-act="sync">Синхронизировать сейчас</button></div>
   <div class="tw"><table class="log"><tbody>${D.log.map((l) => `<tr><td style="white-space:nowrap" class="mu">${ruDay(ymd(new Date(l.at)))}, ${pad(new Date(l.at).getHours())}:${pad(new Date(l.at).getMinutes())}</td><td><span class="dot ${l.ok ? "" : "bad"}"></span> ${esc(l.message)}</td><td class="mu sm">${esc(summary(l.details))}</td></tr>`).join("") || '<tr><td class="mu">Пока пусто</td></tr>'}</tbody></table></div>
  </section>`;
}
function summary(d) {
  if (!d) return "";
  const p = [];
  if (d.recent) p.push(`новых/изменённых записей: ${d.recent.added}${d.recent.removed ? `, удалено: ${d.recent.removed}` : ""}`);
  if (d.history) p.push("история: " + Object.values(d.history).reduce((a, b) => a + b, 0) + " записей");
  if (d.quota != null) p.push("осталось запросов: " + d.quota);
  return p.join(" · ");
}

// ---------- диалоги ----------
function clientOptions(sel) {
  return [...D.clients].sort((a, b) => a.name.localeCompare(b.name, "ru")).map((c) => `<option value="${c.id}" ${c.id == sel ? "selected" : ""}>${esc(c.name)}</option>`).join("") + `<option value="0" ${sel == 0 ? "selected" : ""}>Без заказчика</option>`;
}
function dlgNewProject(cid) {
  const f = modal(`<h3>Новый проект</h3>
   <label class="fl">Заказчик<select class="f" name="client">${clientOptions(cid ?? D.clients[0]?.id ?? 0)}<option value="new">+ Новый заказчик…</option></select></label>
   <label class="fl" id="ncl" hidden>Название нового заказчика<input class="f" name="cname"></label>
   <label class="fl">Название проекта<input class="f" name="name" required placeholder="Например: Каталог 2027"></label>
   <label class="fl">Ставка для новых этапов, ₽/ч<input class="f" name="rate" inputmode="decimal" value="${nf.format(D.defaultRate)}"></label>
   <p class="mu sm" style="margin:0">Проект появится в Toggl у выбранного заказчика.</p>${acts("Создать")}`,
  async (fd) => {
    const name = String(fd.get("name")).trim(); if (!name) { toast("Введите название проекта", true); return false; }
    let client = fd.get("client");
    if (client === "new") {
      const cname = String(fd.get("cname")).trim(); if (!cname) { toast("Введите название заказчика", true); return false; }
      client = (await fn({ action: "createClient", name: cname })).id;
    }
    const p = await fn({ action: "createProject", name, client_id: Number(client) || null, default_rate: num(fd.get("rate")) || D.defaultRate });
    await load(); location.hash = "#/p/" + p.id; render(); toast("Проект создан и добавлен в Toggl");
  });
  f.elements.client.addEventListener("change", () => { $("#ncl").hidden = f.elements.client.value !== "new"; });
}
function dlgRename(title, value, note, onOk) {
  modal(`<h3>${esc(title)}</h3><label class="fl">Название<input class="f" name="name" value="${esc(value)}"></label>${note ? `<p class="mu sm" style="margin:0">${note}</p>` : ""}${acts("Сохранить")}`,
    async (fd) => { const v = String(fd.get("name")).trim(); if (!v) return false; if (v === value) return; await run(() => onOk(v), "Сохранено"); });
}
function dlgEditProject(p) {
  modal(`<h3>Проект</h3><label class="fl">Название<input class="f" name="name" value="${esc(p.name)}"></label>
   <label class="fl">Ставка для новых этапов, ₽/ч<input class="f" name="rate" inputmode="decimal" value="${nf.format(p.default_rate)}"></label>
   <p class="mu sm" style="margin:0">Этапы без своей ставки тоже считаются по этой ставке. Новое название уйдёт в Toggl.</p>${acts("Сохранить")}`,
  async (fd) => {
    const name = String(fd.get("name")).trim(), rate = num(fd.get("rate"));
    await run(async () => {
      if (name && name !== p.name) await fn({ action: "renameProject", id: p.id, name });
      if (rate > 0 && rate !== Number(p.default_rate)) { const { error } = await sb.from("projects").update({ default_rate: rate }).eq("id", p.id); if (error) throw error; }
    }, "Сохранено");
  });
}

function dlgPay(onlyProject) {
  const groups = dueGroups(onlyProject);
  const allDue = groups.reduce((a, g) => a + g.due, 0);
  const f = modal(`<div class="row" style="justify-content:space-between"><h3>Отметить оплату</h3><button type="button" class="btn link" data-close aria-label="Закрыть" style="font-size:20px">×</button></div>
   <div style="display:grid;grid-template-columns:minmax(0,1fr) 170px;gap:12px">
    <label class="fl">Получено всего, ₽<input class="f big" name="total" inputmode="decimal" value="${nf.format(Math.round(allDue))}"></label>
    <label class="fl">Дата<input class="f" type="date" name="date" value="${today()}"></label></div>
   <label class="fl">Комментарий<input class="f" name="note" placeholder="Предоплата, финальный расчёт…"></label>
   <p class="mu sm" id="phint" style="margin:-4px 0 0">Не указали суммы по этапам — деньги зачтутся по неоплаченным этапам, начиная с самых старых.</p>
   <div class="row" style="justify-content:space-between"><b>Ожидают оплаты</b><span class="mu sm">свою сумму можно указать по любому этапу</span></div>
   ${groups.map((g) => `<div class="pp"><div class="ph"><div style="display:flex;flex-direction:column"><b>${esc(g.p.name)}</b><span class="mu sm">${esc(clientName(g.p))} · к выплате ${money(g.due)}</span></div><button type="button" class="btn sm" data-fillp="${g.p.id}">Весь проект</button></div>
    ${g.st.map((x) => `<div class="ps"><div style="display:flex;flex-direction:column"><span>${esc(x.s.name)}</span><span class="mu sm">к выплате ${money(x.due)}</span></div><input data-st="${x.s.id}" data-p="${g.p.id}" data-due="${Math.round(x.due)}" inputmode="decimal" placeholder="0" aria-label="Получено за этап"><button type="button" class="btn sm" data-fills="${x.s.id}">всё</button></div>`).join("")}</div>`).join("") || '<p class="mu">Нет неоплаченных этапов.</p>'}
   <div class="left"><span>Останется к выплате</span><b id="pleft">${money(0)}</b></div>${acts("Оплачено")}`,
  async (fd) => {
    const amount = num(fd.get("total"));
    if (amount <= 0) { toast("Введите сумму", true); return false; }
    if (amount > allDue + 1) { toast("Сумма больше, чем к выплате (" + money(allDue) + ")", true); return false; }
    let alloc = inputs().filter((i) => num(i.value) > 0).map((i) => ({ stage_id: Number(i.dataset.st), amount: num(i.value) }));
    if (!alloc.length) { // по старшинству
      let left = amount; alloc = [];
      for (const g of groups) for (const x of g.st) { if (left <= 0) break; const take = Math.min(left, x.due); alloc.push({ stage_id: x.s.id, amount: Math.round(take * 100) / 100 }); left -= take; }
    }
    await run(async () => { const { error } = await sb.rpc("record_payment", { p_paid_on: fd.get("date"), p_amount: amount, p_note: String(fd.get("note") || ""), p_alloc: alloc }); if (error) throw error; }, "Оплата записана");
  }, "wide");
  const inputs = () => [...f.querySelectorAll("input[data-st]")];
  const upd = () => {
    const vals = inputs().map((i) => num(i.value)), any = vals.some((v) => v > 0), sum = vals.reduce((a, b) => a + b, 0);
    if (any) f.elements.total.value = nf.format(sum);
    $("#phint").textContent = any ? "Сумма собрана из этапов ниже." : "Не указали суммы по этапам — деньги зачтутся по неоплаченным этапам, начиная с самых старых.";
    $("#pleft").textContent = money(Math.max(0, allDue - num(f.elements.total.value)));
  };
  f.addEventListener("input", (e) => { if (e.target.name === "total") { inputs().forEach((i) => (i.value = "")); } upd(); });
  f.addEventListener("click", (e) => {
    const s = e.target.closest("[data-fills]"), p = e.target.closest("[data-fillp]");
    if (s) { const i = f.querySelector(`input[data-st="${s.dataset.fills}"]`); i.value = nf.format(i.dataset.due); upd(); }
    if (p) { f.querySelectorAll(`input[data-p="${p.dataset.fillp}"]`).forEach((i) => (i.value = nf.format(i.dataset.due))); upd(); }
  });
  upd();
}

// Неоплаченное по проектам и этапам (как в «Оплачено…»), сначала самые старые
function dueGroups(onlyProject) {
  const groups = [];
  for (const p of D.projects) {
    if (onlyProject && p.id !== onlyProject) continue;
    const st = (I.pStages[p.id] || []).map((s) => ({ s, t: I.T[s.id], due: stageDue(s.id) })).filter((x) => x.due > 0.5).sort((a, b) => (a.t.first_day || "").localeCompare(b.t.first_day || ""));
    if (st.length) groups.push({ p, st, due: st.reduce((a, x) => a + x.due, 0), first: st[0].t.first_day || "" });
  }
  return groups.sort((a, b) => a.first.localeCompare(b.first));
}

// Письмо на оплату: месяц — отработанный (в первые 5 дней месяца — прошлый)
function mailText() {
  const groups = dueGroups();
  const total = groups.reduce((a, g) => a + Math.round(g.due), 0);
  const lines = ["Добрый день!", "", "Прошу согласовать выплату.", "", "К ближайшей выплате:", ""];
  for (const g of groups) {
    const head = g.p.client_id ? `${clientName(g.p)} (${g.p.name})` : g.p.name;
    lines.push(`${head} — ${money(g.due)}:`);
    g.st.forEach((x, i) => lines.push("    " + x.s.name + (i === g.st.length - 1 ? "." : ";")));
    lines.push("");
  }
  lines.push(`Итого: ${money(total)}`);
  return lines.join("\n");
}
function mailSubject() {
  const d = new Date(); if (d.getDate() <= 5) d.setMonth(d.getMonth() - 1, 1);
  const m = MON1[d.getMonth()];
  return `ЗП ${m[0].toUpperCase() + m.slice(1)} '${String(d.getFullYear()).slice(2)}`;
}
function dlgMail() {
  const f = modal(`<div class="row" style="justify-content:space-between"><h3>Письмо на оплату</h3><button type="button" class="btn link" data-close aria-label="Закрыть" style="font-size:20px">×</button></div>
   <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
    <label class="fl">Кому<input class="f" name="to" value="${esc(D.mailTo)}"></label>
    <label class="fl">Копия<input class="f" name="cc" value="${esc(D.mailCc)}"></label></div>
   <label class="fl">Тема<input class="f" name="subj" value="${esc(mailSubject())}"></label>
   <label class="fl">Текст<textarea name="body" style="min-height:340px;font-size:15px">${esc(mailText())}</textarea></label>
   <p class="mu sm" style="margin:-4px 0 0">Подпись добавит почтовая программа. Текст можно поправить перед отправкой.</p>
   <div class="acts"><button type="button" class="btn" data-mcopy>Скопировать текст</button><button type="submit" class="btn pri">Открыть в почте</button></div>`,
  (fd) => {
    const q = [["cc", fd.get("cc")], ["subject", fd.get("subj")], ["body", String(fd.get("body")).replace(/\r?\n/g, "\r\n")]]
      .filter(([, v]) => String(v || "").trim()).map(([k, v]) => k + "=" + encodeURIComponent(k === "body" ? String(v) : String(v).trim())).join("&");
    location.href = "mailto:" + String(fd.get("to")).split(/[,;\s]+/).filter(Boolean).join(",") + "?" + q;
    return false;
  }, "wide");
  f.addEventListener("click", (e) => { if (e.target.closest("[data-mcopy]")) copy(f.elements.body.value); });
}

// ---------- действия ----------
const A = {
  sync: async (_, b) => { if (b) { b.disabled = true; b.textContent = "Синхронизирую…"; } await run(async () => { const r = await fn({ action: "sync", force: true }); toast("Готово: " + (summary(r) || "без изменений")); }); },
  newProject: (id) => dlgNewProject(id === undefined ? undefined : Number(id)),
  renameClient: (id) => { const c = I.C[id]; dlgRename("Переименовать заказчика", c.name, "Новое название уйдёт в Toggl.", (v) => fn({ action: "renameClient", id: c.id, name: v })); },
  editProject: (id) => dlgEditProject(I.P[id]),
  renameStage: (id) => { const s = I.S[id];
    dlgRename("Переименовать этап", s.name, "Описание изменится у всех записей этого этапа в Toggl. Если в проекте уже есть этап с таким названием, они объединятся.", (v) => fn({ action: "renameStage", stage_id: s.id, name: v })); },
  toggle: (id) => { id = Number(id); ui.open.has(id) ? ui.open.delete(id) : ui.open.add(id); render(); },
  view: (v) => { ui.view = v; render(); },
  pay: (id) => dlgPay(id ? Number(id) : null),
  mail: () => dlgMail(),
  saveMail: () => run(async () => { const { error } = await sb.from("settings").upsert([{ key: "mail_to", value: $("#mailto").value.trim() }, { key: "mail_cc", value: $("#mailcc").value.trim() }]); if (error) throw error; }, "Сохранено"),
  delPay: (id) => { const p = I.pay[id]; confirmDlg(`Удалить выплату ${money(p.amount)} от ${ruDate(p.paid_on)}? Она удалится целиком, со всех этапов.`, "Удалить", async () => { const { error } = await sb.from("payments").delete().eq("id", id); if (error) throw error; }); },
  addComment: (id) => { const t = $("#cm-" + id); const v = t.value.trim(); if (!v) return; run(async () => { const { error } = await sb.from("comments").insert({ stage_id: Number(id), body: v }); if (error) throw error; }); },
  delComment: (id) => confirmDlg("Удалить комментарий?", "Удалить", async () => { const { error } = await sb.from("comments").delete().eq("id", id); if (error) throw error; }),
  copyEst: (id) => {
    const p = I.P[id], a = proj(p.id), sts = (I.pStages[p.id] || []).map((s) => ({ s, t: I.T[s.id] || {} })).sort((x, y) => (x.t.first_day || "").localeCompare(y.t.first_day || ""));
    copy(`${p.name} — ${clientName(p)}\n\n` + sts.map(({ s, t }, i) => `${i + 1}. ${s.name} — ${fmtH(t.secs)} ч × ${nf.format(t.rate)} ₽ = ${money(t.cost)}`).join("\n") +
      `\n\nИтого: ${fmtH(a.secs)} ч — ${money(a.cost)}` + (Number(p.discount_pct) ? `\nСкидка ${p.discount_pct}%: −${money(a.cost - a.net)}\nК оплате: ${money(a.net)}` : "") +
      (a.paid ? `\nВыплачено: ${money(a.paid)}\nК выплате: ${money(a.due)}` : ""));
  },
  saveRate: () => { const v = num($("#defrate").value); if (v <= 0) return toast("Введите ставку", true); run(async () => { const { error } = await sb.from("settings").upsert({ key: "default_rate", value: v }); if (error) throw error; }, "Сохранено"); },
  backup: async () => {
    try {
      const data = await backupData();
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
      const a = Object.assign(document.createElement("a"), { href: url, download: `sapa-backup-${today()}.json` });
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      const n = data.counts;
      toast(`Копия готова: проектов ${n.projects}, этапов ${n.stages}, выплат ${n.payments}, комментариев ${n.comments}`);
    } catch (e) { toast("Копия не создана: " + (e.message || e), true); }
  },
  logout: async () => { await sb.auth.signOut(); location.hash = ""; boot(); },
};

// ---------- маршруты и отрисовка ----------
function route() {
  const h = location.hash.replace(/^#\/?/, "");
  const [a, b] = h.split("/");
  if (a === "c") return { name: "client", id: Number(b) };
  if (a === "p") return { name: "project", id: Number(b) };
  if (a === "settings") return { name: "settings" };
  if (a === "w" && /^\d{4}-\d\d-\d\d$/.test(b || "")) return { name: "home", week: weekStart(b) };
  return { name: "home" };
}
function render() {
  if (!ui.loaded) return;
  const r = route();
  const focus = document.activeElement?.id, keep = {};
  document.querySelectorAll("textarea[id^=cm-]").forEach((t) => (keep[t.id] = t.value));
  const body = r.name === "client" ? vClient(r.id) : r.name === "project" ? vProject(r.id) : r.name === "settings" ? vSettings() : vHome(r);
  $("#app").innerHTML = `<div class="mbar"><a class="brand" href="#/"><img src="logo-mark.svg" alt="" width="28" height="28">Sapa</a><button class="btn icon" data-act="menu" aria-label="Меню">≡</button></div><div class="shell">${side(r)}<main>${body}</main></div>`;
  for (const [k, v] of Object.entries(keep)) { const t = document.getElementById(k); if (t) t.value = v; }
  if (focus && focus.startsWith("cm-")) document.getElementById(focus)?.focus();
}

document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]"); if (!b || b.closest("#modal")) return;
  if (b.dataset.act === "menu") { document.body.classList.toggle("nav"); return; }
  const f = A[b.dataset.act]; if (f) { e.preventDefault(); f(b.dataset.id, b); }
});
document.addEventListener("click", (e) => { if (e.target.closest("nav.side a")) document.body.classList.remove("nav"); if (!e.target.closest(".search")) { const r = $("#qres"); if (r) r.hidden = true; } });
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeModal();
  if (e.key === "Enter" && e.target.matches("input.rate")) e.target.blur();
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && e.target.id?.startsWith("cm-")) A.addComment(e.target.id.slice(3));
});
document.addEventListener("change", (e) => {
  const t = e.target;
  if (t.dataset.rate) {
    const sid = Number(t.dataset.rate), s = I.S[sid], v = t.value.trim() === "" ? null : num(t.value);
    const projRate = Number(I.P[s.project_id]?.default_rate);
    const newRate = v === null || v === projRate ? null : v;
    if (newRate === s.rate || (newRate === null && s.rate === null)) { t.value = nf.format(rateOf(sid)); return; }
    run(async () => { const { error } = await sb.from("stages").update({ rate: newRate }).eq("id", sid); if (error) throw error; }, "Ставка сохранена");
  }
  if (t.id === "disc") { const v = Math.min(100, Math.max(0, num(t.value))); run(async () => { const { error } = await sb.from("projects").update({ discount_pct: v }).eq("id", Number(t.dataset.id)); if (error) throw error; }, "Скидка сохранена"); }
  if (t.id === "cnotes") run(async () => { const { error } = await sb.from("clients").update({ notes: t.value }).eq("id", Number(t.dataset.id)); if (error) throw error; }, "Заметки сохранены");
});
document.addEventListener("submit", async (e) => {
  if (e.target.id !== "pwf") return;
  e.preventDefault();
  const a = $("#pw1").value, b = $("#pw2").value;
  if (a.length < 8) return toast("Пароль — не короче 8 символов", true);
  if (a !== b) return toast("Пароли не совпадают", true);
  const btn = e.target.querySelector("[type=submit]"); btn.disabled = true;
  const { error } = await sb.auth.updateUser({ password: a });
  btn.disabled = false;
  if (error) return toast("Не удалось сохранить пароль: " + error.message, true);
  $("#pw1").value = $("#pw2").value = "";
  toast("Пароль сохранён");
});
document.addEventListener("input", (e) => {
  if (e.target.id !== "q") return;
  const q = e.target.value.trim().toLowerCase(), box = $("#qres");
  if (q.length < 2) { box.hidden = true; return; }
  const res = [
    ...D.clients.filter((c) => c.name.toLowerCase().includes(q)).map((c) => `<a href="#/c/${c.id}"><b>${esc(c.name)}</b><span class="mu sm">заказчик</span></a>`),
    ...D.projects.filter((p) => p.name.toLowerCase().includes(q)).map((p) => `<a href="#/p/${p.id}"><b>${esc(p.name)}</b><span class="mu sm">проект · ${esc(clientName(p))}</span></a>`),
    ...D.stages.filter((s) => s.name.toLowerCase().includes(q)).map((s) => `<a href="#/p/${s.project_id}" data-open="${s.id}"><b>${esc(s.name)}</b><span class="mu sm">этап · ${esc(I.P[s.project_id]?.name)}</span></a>`),
  ].slice(0, 20);
  box.innerHTML = res.join("") || '<a><span class="mu">Ничего не найдено</span></a>';
  box.hidden = false;
});
document.addEventListener("click", (e) => { const a = e.target.closest("[data-open]"); if (a) { ui.open.add(Number(a.dataset.open)); ui.view = "stages"; } });
window.addEventListener("hashchange", () => { render(); window.scrollTo(0, 0); });

// ---------- вход ----------
function vLogin(msg, err) {
  // Настоящая форма с autocomplete=username/current-password — тогда Safari, Chrome и менеджеры паролей предлагают сохранить и подставить пароль.
  $("#app").innerHTML = `<div class="login"><a class="brand" href="#/"><img src="logo-mark.svg" alt="" width="28" height="28">Sapa</a><h1>Вход</h1>
   <form id="lf" class="card" method="post" action="#" style="display:flex;flex-direction:column;gap:12px">
    <label class="fl">Почта<input class="f" type="email" name="email" id="lf-email" value="${esc(OWNER)}" autocomplete="username" autocapitalize="off" spellcheck="false" required></label>
    <label class="fl">Пароль<input class="f" type="password" name="password" id="lf-pass" autocomplete="current-password" required></label>
    <button class="btn pri" type="submit">Войти</button>
    ${msg ? `<p class="mu" style="margin:0${err ? ";color:var(--bad)" : ""}">${esc(msg)}</p>` : ""}
    <button class="btn link" type="button" id="lf-link" style="align-self:flex-start;padding:0">Нет пароля? Прислать ссылку для входа на почту</button>
   </form></div>`;
  const f = $("#lf");
  if (!msg) $("#lf-pass").focus();
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = f.querySelector("[type=submit]"); btn.disabled = true; btn.textContent = "Входим…";
    const { error } = await sb.auth.signInWithPassword({ email: $("#lf-email").value.trim(), password: $("#lf-pass").value });
    if (error) return vLogin(/invalid/i.test(error.message) ? "Неверная почта или пароль. Если пароль ещё не задан — войдите по ссылке и задайте его в Настройках." : "Ошибка: " + error.message, true);
    boot();
  });
  $("#lf-link").addEventListener("click", async () => {
    const email = $("#lf-email").value.trim();
    const { error } = await sb.auth.signInWithOtp({ email, options: { shouldCreateUser: false, emailRedirectTo: location.origin + location.pathname } });
    vLogin(error ? "Ошибка: " + error.message : "Готово — откройте письмо и перейдите по ссылке. Потом задайте пароль в «Настройки и Toggl».", !!error);
  });
}
let booting = false;
async function boot() {
  if (booting) return; booting = true;
  const slow = setTimeout(() => { if (!ui.loaded) $("#app").innerHTML = `<div class="login"><h1>Загрузка идёт дольше обычного</h1><p class="mu">Проверьте интернет и обновите страницу.</p><button class="btn pri" onclick="location.reload()">Обновить</button></div>`; }, 20000);
  try { await bootInner(); } finally { booting = false; clearTimeout(slow); }
}
async function bootInner() {
  const { data } = await sb.auth.getSession();
  const user = data.session?.user;
  if (!user) return vLogin();
  if (user.email !== OWNER) { $("#app").innerHTML = `<div class="login"><h1>Нет доступа</h1><p>Вы вошли как ${esc(user.email)}.</p><button class="btn" id="lo">Выйти</button></div>`; $("#lo").onclick = A.logout; return; }
  try { await load(); render(); } catch (e) { $("#app").innerHTML = `<div class="login"><h1>Не удалось загрузить данные</h1><p class="mu">${esc(e.message)}</p></div>`; }
}
// Внутри обработчика нельзя ждать других вызовов supabase — иначе вход «зависает». Поэтому откладываем.
sb.auth.onAuthStateChange((ev) => { if (ev === "SIGNED_IN" && !ui.loaded) setTimeout(boot, 0); });
setInterval(() => { if (ui.loaded && !$("#modal").innerHTML && document.visibilityState === "visible" && !document.activeElement?.matches("input,textarea")) load().then(render).catch(() => {}); }, 5 * 60e3);
boot();
