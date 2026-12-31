// api/notion.js
//
// Sits between the dashboard and Notion. Holds the token server-side so it never
// reaches the browser, and works around Notion's refusal to accept browser requests.
//
// Environment variables (set these in Vercel → Settings → Environment Variables):
//   NOTION_TOKEN        your ntn_... integration secret          (required)
//   NOTION_CALENDAR_DB  Calendar database id, from its URL        (required)
//   NOTION_TASKS_DB     Tasks database id, from its URL           (required)
//   NOTION_MEALPLAN_DB  Meal Plan database id, from its URL       (optional)
//   NOTION_RECIPES_DB   Meals & Recipes database id, from its URL (optional)
//   NOTION_PERMANENT_DB Permanent Schedule database id            (optional)
//   DASHBOARD_PASSWORD  if set, the dashboard asks for it         (optional)
//
// Database ids are the jumble in the page URL before the "?". Not secret.
// Meals & Recipes supplies the options in the meal picker. Only pages typed
// MP Breakfast, MP Lunch or MP Dinner can fill a slot; Sides and everything else
// are sent along but ignored by the dashboard.

import { createHash, timingSafeEqual } from 'node:crypto';

const NOTION = 'https://api.notion.com/v1';
const VERSION = '2025-09-03';

// Daily repeats that should stay out of "Coming up". Type = Routine is the real
// signal; these names are a safety net for rows not yet retyped.
const ROUTINE_NAMES = ['morning routine', 'wind-down time', 'wind down time'];

const dsCache = {};

function token() {
  const t = process.env.NOTION_TOKEN;
  if (!t) throw new Error('NOTION_TOKEN is not set in Vercel. Add it under Settings → Environment Variables, then redeploy.');
  return t;
}

async function notion(path, options = {}) {
  const res = await fetch(NOTION + path, {
    ...options,
    headers: {
      Authorization: `Bearer ${token()}`,
      'Notion-Version': VERSION,
      'Content-Type': 'application/json',
    },
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok) {
    const e = new Error(json.message || `Notion returned ${res.status}`);
    e.status = res.status;
    e.notion = json;
    throw e;
  }
  return json;
}

// A database id from a URL isn't the id the query endpoint wants. Look up the
// data source that sits under it, and remember it for the life of the instance.
async function dataSource(databaseId, label) {
  if (!databaseId) throw new Error(`${label} is not set in Vercel. Add it under Settings → Environment Variables, then redeploy.`);
  const clean = databaseId.replace(/-/g, '');
  if (dsCache[clean]) return dsCache[clean];
  let db;
  try {
    db = await notion(`/databases/${clean}`);
  } catch (e) {
    if (e.status === 404) {
      throw new Error(`Can't reach the database in ${label}. Either the id is wrong, or the database hasn't been shared with your integration (open it → ••• → Connections → add your integration).`);
    }
    throw e;
  }
  const list = db.data_sources || [];
  if (!list.length) throw new Error(`The database in ${label} has no data source. This is unusual — check the id.`);
  dsCache[clean] = list[0].id;
  return dsCache[clean];
}

async function queryAll(dsId, filter, sorts) {
  const out = [];
  let cursor;
  do {
    const body = { page_size: 100 };
    if (filter) body.filter = filter;
    if (sorts) body.sorts = sorts;
    if (cursor) body.start_cursor = cursor;
    const page = await notion(`/data_sources/${dsId}/query`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    out.push(...(page.results || []));
    cursor = page.has_more ? page.next_cursor : null;
  } while (cursor);
  return out;
}

/* ---------- reading properties out of Notion's shapes ---------- */

const title = (p) => (p && p.title && p.title.map((t) => t.plain_text).join('')) || '';
const select = (p) => (p && p.select && p.select.name) || null;
const check = (p) => !!(p && p.checkbox);
const text = (p) => (p && p.rich_text && p.rich_text.map((t) => t.plain_text).join('')) || '';
const relIds = (p) => ((p && p.relation) || []).map((r) => r.id);
const dateStart = (p) => (p && p.date && p.date.start) || null;
const dateEnd = (p) => (p && p.date && p.date.end) || null;

// Raw ISO strings go to the browser untouched. The page converts them with the
// device's own clock, so a 9:30pm wind-down lands on the right evening rather
// than tomorrow morning in UTC.
function mapEvent(page) {
  const p = page.properties || {};
  const name = title(p.Name);
  const type = select(p.Type);
  const isRoutine = type === 'Routine' || ROUTINE_NAMES.includes(name.trim().toLowerCase());
  return {
    id: page.id,
    name,
    type,
    area: select(p.Area),
    location: text(p.Location),
    start: dateStart(p.Date),
    end: dateEnd(p.Date),
    routine: isRoutine,
  };
}

function mapTask(page) {
  const p = page.properties || {};
  return {
    id: page.id,
    name: title(p.Name),
    date: dateStart(p.Date),          // plain YYYY-MM-DD, no time
    kind: select(p.Kind) || 'Task',
    done: check(p.Done),
  };
}

function mapMeal(page) {
  const p = page.properties || {};
  return {
    id: page.id,
    name: title(p.Name),
    date: dateStart(p.Date),
    slot: select(p.Slot),
    recipe: relIds(p.Recipe),
  };
}

// The slot lives in the Type property of Meals & Recipes ("MP Breakfast",
// "MP Lunch", "MP Dinner", "Side"). Older setup guides called it "Time of Day"
// or "Slot", so those are still accepted as fallbacks. The value is passed
// through as written — the dashboard is what decides that only the MP ones can
// fill a meal slot.
const SLOT_WORDS = ['breakfast', 'lunch', 'dinner'];

function looksLikeSlot(name) {
  if (!name) return false;
  const t = String(name).trim().replace(/^MP[\s._-]*/i, '').toLowerCase();
  return SLOT_WORDS.includes(t);
}

// Type is a select in most workspaces, but read it as a status or a
// multi-select too, so a renamed or retyped property doesn't silently empty the
// picker. Out of a multi-select, only a value that reads like a slot is taken —
// otherwise a method tag would be mistaken for one.
function slotFromProp(p) {
  if (!p) return null;
  if (p.select && p.select.name) return p.select.name;
  if (p.status && p.status.name) return p.status.name;
  if (Array.isArray(p.multi_select)) {
    const hit = p.multi_select.filter((o) => looksLikeSlot(o.name))[0];
    if (hit) return hit.name;
  }
  return null;
}

function mapRecipe(page) {
  const p = page.properties || {};
  return {
    id: page.id,
    name: title(p.Name),
    slot:
      slotFromProp(p.Type) ||
      slotFromProp(p['Time of Day']) ||
      slotFromProp(p.Slot) ||
      slotFromProp(p.Meal) ||
      null,
  };
}

/* ---------- permanent schedule ---------- */

// Times are typed by hand in Notion, so accept the usual ways of writing them:
// "9:30 am", "9:30AM", "9am", "21:30". Returns "HH:MM", or null if unreadable.
function parseTime(s) {
  const m = String(s || '').trim().toLowerCase().match(/^(\d{1,2})(?::(\d{2}))?\s*(?:([ap])\.?\s*m\.?)?$/);
  if (!m) return null;
  let h = +m[1];
  const mi = +(m[2] || 0);
  if (m[3]) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (m[3] === 'p' ? 12 : 0);
  } else if (!m[2]) return null;
  if (h > 23 || mi > 59) return null;
  return String(h).padStart(2, '0') + ':' + String(mi).padStart(2, '0');
}

function writeTime(hhmm) {
  const t = parseTime(hhmm);
  if (!t) return '';
  const [h, m] = t.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
}

// "2027-01-18", "1/18/2027", "1/18" or "Jan 18". A date with no year comes back
// as "MM-DD" and matches that day in any year.
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
function parseSkips(s) {
  const p2 = (n) => String(n).padStart(2, '0');
  return String(s || '').split(/[,;\n]+/).map((x) => {
    const t = x.trim().toLowerCase();
    let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (m) return `${m[1]}-${p2(m[2])}-${p2(m[3])}`;
    m = t.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?$/);
    if (m) return (m[3] ? (m[3].length === 2 ? '20' + m[3] : m[3]) + '-' : '') + `${p2(m[1])}-${p2(m[2])}`;
    m = t.match(/^([a-z]{3})[a-z]*\.?\s+(\d{1,2})$/);
    if (m && MONTHS.includes(m[1])) return `${p2(MONTHS.indexOf(m[1]) + 1)}-${p2(m[2])}`;
    return null;
  }).filter(Boolean);
}

function mapPermanent(page) {
  const p = page.properties || {};
  return {
    id: page.id,
    name: title(p.Name),
    days: ((p.Days && p.Days.multi_select) || []).map((d) => d.name.slice(0, 3)),
    start: parseTime(text(p['Start Time'])),
    end: parseTime(text(p['End Time'])),
    type: select(p.Type),
    from: (dateStart(p['First Day']) || '').slice(0, 10) || null,
    until: (dateStart(p['Last Day']) || '').slice(0, 10) || null,
    skips: parseSkips(text(p['Skip Dates'])),
    location: text(p.Location),
  };
}

/* ---------- reads ---------- */

async function readAll(query) {
  // Pad the window generously — the browser does the timezone conversion, so an
  // event can land a day either side of where its raw timestamp suggests.
  const from = query.from || isoDaysFromNow(-30);
  const to = query.to || isoDaysFromNow(120);

  const calDs = await dataSource(process.env.NOTION_CALENDAR_DB, 'NOTION_CALENDAR_DB');
  const taskDs = await dataSource(process.env.NOTION_TASKS_DB, 'NOTION_TASKS_DB');

  const eventsRaw = await queryAll(
    calDs,
    { and: [
      { property: 'Date', date: { on_or_after: from } },
      { property: 'Date', date: { on_or_before: to } },
    ] },
    [{ property: 'Date', direction: 'ascending' }]
  );

  // Every task, including undated ones and old rows the dashboard needs for
  // rollover and the unfinished list.
  const tasksRaw = await queryAll(taskDs, null, null);

  let mealsRaw = [];
  if (process.env.NOTION_MEALPLAN_DB) {
    const mealDs = await dataSource(process.env.NOTION_MEALPLAN_DB, 'NOTION_MEALPLAN_DB');
    // Two days back was enough when the dashboard only ever showed one day.
    // The 14-day plan grid can page backwards, and a window that starts at
    // today-2 renders those past days blank rather than showing what was
    // actually eaten. 60 days back is roughly four pages of history.
    mealsRaw = await queryAll(
      mealDs,
      { property: 'Date', date: { on_or_after: isoDaysFromNow(-60) } },
      [{ property: 'Date', direction: 'ascending' }]
    );
  }

  // The picker offers everything you know how to make, not just what's planned.
  let recipesRaw = [];
  if (process.env.NOTION_RECIPES_DB) {
    const recDs = await dataSource(process.env.NOTION_RECIPES_DB, 'NOTION_RECIPES_DB');
    recipesRaw = await queryAll(recDs, null, null);
  }

  // A problem here shouldn't take the rest of the dashboard down with it, so the
  // error is passed along for the page to show instead of being thrown.
  let permRaw = [];
  let permanentError = null;
  if (process.env.NOTION_PERMANENT_DB) {
    try {
      const permDs = await dataSource(process.env.NOTION_PERMANENT_DB, 'NOTION_PERMANENT_DB');
      permRaw = await queryAll(permDs, null, null);
    } catch (e) {
      permanentError = e.message || 'Could not read Permanent Schedule.';
    }
  }

  return {
    permanent: permRaw.map(mapPermanent).filter((x) => x.name),
    permanentEnabled: !!process.env.NOTION_PERMANENT_DB && !permanentError,
    permanentError,
    events: eventsRaw.map(mapEvent).filter((e) => e.start),
    tasks: tasksRaw.map(mapTask),
    meals: mealsRaw.map(mapMeal).filter((m) => m.date && m.slot),
    recipes: recipesRaw.map(mapRecipe).filter((r) => r.name),
    mealsEnabled: !!process.env.NOTION_MEALPLAN_DB,
  };
}

function isoDaysFromNow(n) {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return d.toISOString().slice(0, 10);
}

/* ---------- writes ---------- */

function dateProp(value) {
  return value ? { date: { start: value } } : { date: null };
}

async function createTask(body) {
  const ds = await dataSource(process.env.NOTION_TASKS_DB, 'NOTION_TASKS_DB');
  const name = (body.name || '').trim();
  if (!name) throw new Error('A task needs a name.');
  const page = await notion('/pages', {
    method: 'POST',
    body: JSON.stringify({
      parent: { type: 'data_source_id', data_source_id: ds },
      properties: {
        Name: { title: [{ text: { content: name } }] },
        Date: dateProp(body.date || null),
        Kind: { select: { name: body.kind === 'Errand' ? 'Errand' : 'Task' } },
        Done: { checkbox: !!body.done },
      },
    }),
  });
  return { task: mapTask(page) };
}

async function updateTask(body) {
  if (!body.id) throw new Error('Missing the id of the task to update.');
  const props = {};
  if (typeof body.done === 'boolean') props.Done = { checkbox: body.done };
  if ('date' in body) props.Date = dateProp(body.date || null);
  if (typeof body.name === 'string' && body.name.trim()) {
    props.Name = { title: [{ text: { content: body.name.trim() } }] };
  }
  if (body.kind) props.Kind = { select: { name: body.kind === 'Errand' ? 'Errand' : 'Task' } };
  if (!Object.keys(props).length) throw new Error('Nothing to update.');
  const page = await notion(`/pages/${body.id.replace(/-/g, '')}`, {
    method: 'PATCH',
    body: JSON.stringify({ properties: props }),
  });
  return { task: mapTask(page) };
}

async function deleteTask(body) {
  if (!body.id) throw new Error('Missing the id of the task to remove.');
  // Archiving, not destroying — it goes to Notion's trash and can be restored.
  const page = await notion(`/pages/${body.id.replace(/-/g, '')}`, {
    method: 'PATCH',
    body: JSON.stringify({ archived: true }),
  });
  return { id: page.id };
}

// Change what's planned for one slot on one day. Updates the row if it exists,
// creates it if the slot was empty. The chosen meal is linked back to its entry
// in the recipe library so calories and protein still roll up.
async function setMeal(body) {
  if (!process.env.NOTION_MEALPLAN_DB) throw new Error('NOTION_MEALPLAN_DB is not set, so meals can\'t be changed.');
  const ds = await dataSource(process.env.NOTION_MEALPLAN_DB, 'NOTION_MEALPLAN_DB');
  const name = (body.name || '').trim();
  if (!name) throw new Error('Pick a meal.');
  if (!body.slot) throw new Error('Missing the slot.');

  const props = {
    Name: { title: [{ text: { content: name } }] },
  };
  // The relation is always written, never left alone. Skipping it when there's
  // no recipe is what used to leave last week's spaghetti still linked to a row
  // now reading "Dining hall", quietly inflating the rollups.
  if (body.recipeId) {
    props.Recipe = { relation: [{ id: body.recipeId.replace(/-/g, '') }] };
  } else if (Array.isArray(body.recipe)) {
    props.Recipe = { relation: body.recipe.map((id) => ({ id: id.replace(/-/g, '') })) };
  } else {
    props.Recipe = { relation: [] };
  }

  if (body.id) {
    const page = await notion(`/pages/${body.id.replace(/-/g, '')}`, {
      method: 'PATCH',
      body: JSON.stringify({ properties: props }),
    });
    return { meal: mapMeal(page) };
  }

  if (!body.date) throw new Error('Missing the date.');
  props.Date = dateProp(body.date);
  props.Slot = { select: { name: body.slot } };
  const page = await notion('/pages', {
    method: 'POST',
    body: JSON.stringify({
      parent: { type: 'data_source_id', data_source_id: ds },
      properties: props,
    }),
  });
  return { meal: mapMeal(page) };
}

// Empty one slot on one day. The row is archived rather than blanked: a Meal
// Plan full of nameless rows is worse than no row at all, and archived pages sit
// in Notion's trash for 30 days if you clear the wrong night by mistake.
async function clearMeal(body) {
  if (!process.env.NOTION_MEALPLAN_DB) throw new Error('NOTION_MEALPLAN_DB is not set, so meals can\'t be changed.');
  if (!body.id) throw new Error('Missing the id of the meal to clear.');
  const page = await notion(`/pages/${body.id.replace(/-/g, '')}`, {
    method: 'PATCH',
    body: JSON.stringify({ archived: true }),
  });
  return { id: page.id, cleared: true };
}

/* ---------- schedule writes ---------- */

const rich = (s) => ({ rich_text: s ? [{ text: { content: String(s) } }] : [] });
const pageId = (id) => String(id).replace(/-/g, '');

async function savePage(id, ds, properties) {
  return id
    ? notion(`/pages/${pageId(id)}`, { method: 'PATCH', body: JSON.stringify({ properties }) })
    : notion('/pages', {
        method: 'POST',
        body: JSON.stringify({ parent: { type: 'data_source_id', data_source_id: ds }, properties }),
      });
}

// One-time things, saved to Calendar. start and end arrive as full timestamps
// from the browser, which knows the person's timezone; the server doesn't.
async function saveEvent(body) {
  const name = (body.name || '').trim();
  if (!name) throw new Error('It needs a name.');
  if (!body.start) throw new Error('It needs a date and start time.');
  const ds = body.id ? null : await dataSource(process.env.NOTION_CALENDAR_DB, 'NOTION_CALENDAR_DB');
  const page = await savePage(body.id, ds, {
    Name: { title: [{ text: { content: name } }] },
    Date: { date: { start: body.start, end: body.end || null } },
    Type: { select: body.type ? { name: body.type } : null },
    Location: rich(body.location),
  });
  return { event: mapEvent(page) };
}

async function savePermanent(body) {
  const name = (body.name || '').trim();
  if (!name) throw new Error('It needs a name.');
  if (!Array.isArray(body.days) || !body.days.length) throw new Error('Pick at least one day.');
  if (!parseTime(body.start) || !parseTime(body.end)) throw new Error('It needs a start and end time.');
  const ds = body.id ? null : await dataSource(process.env.NOTION_PERMANENT_DB, 'NOTION_PERMANENT_DB');
  const page = await savePage(body.id, ds, {
    Name: { title: [{ text: { content: name } }] },
    Days: { multi_select: body.days.map((d) => ({ name: d })) },
    'Start Time': rich(writeTime(body.start)),
    'End Time': rich(writeTime(body.end)),
    Type: { select: body.type ? { name: body.type } : null },
    'First Day': dateProp(body.from || null),
    'Last Day': dateProp(body.until || null),
    Location: rich(body.location),
  });
  return { permanent: mapPermanent(page) };
}

// Take one day off something permanent. Reads the row first so skip dates typed
// in Notion since the page loaded aren't overwritten.
async function skipPermanent(body) {
  if (!body.id || !/^\d{4}-\d{2}-\d{2}$/.test(body.date || '')) throw new Error('Missing which day to skip.');
  const cur = await notion(`/pages/${pageId(body.id)}`);
  const old = text((cur.properties || {})['Skip Dates']).trim().replace(/,$/, '');
  const page = await savePage(body.id, null, { 'Skip Dates': rich(old ? `${old}, ${body.date}` : body.date) });
  return { permanent: mapPermanent(page) };
}

// Goes to Notion's trash, so it can be restored.
async function deleteBlock(body) {
  if (!body.id) throw new Error('Missing the id of what to delete.');
  const page = await notion(`/pages/${pageId(body.id)}`, { method: 'PATCH', body: JSON.stringify({ archived: true }) });
  return { id: page.id };
}

/* ---------- password ---------- */

// Off unless DASHBOARD_PASSWORD is set in Vercel.
function passwordOk(req) {
  const want = process.env.DASHBOARD_PASSWORD;
  if (!want) return true;
  let got = '';
  try { got = decodeURIComponent(req.headers['x-dashboard-password'] || ''); } catch { return false; }
  const hash = (s) => createHash('sha256').update(s).digest();
  return timingSafeEqual(hash(got), hash(want));
}

/* ---------- entry point ---------- */

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (!passwordOk(req)) {
      return res.status(401).json({ error: 'password', message: 'Wrong or missing password.' });
    }
    if (req.method === 'GET') {
      const data = await readAll(req.query || {});
      return res.status(200).json(data);
    }

    if (req.method === 'POST') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      switch (body.action) {
        case 'createTask': return res.status(200).json(await createTask(body));
        case 'updateTask': return res.status(200).json(await updateTask(body));
        case 'deleteTask': return res.status(200).json(await deleteTask(body));
        case 'setMeal':    return res.status(200).json(await setMeal(body));
        case 'clearMeal':  return res.status(200).json(await clearMeal(body));
        case 'saveEvent':     return res.status(200).json(await saveEvent(body));
        case 'savePermanent': return res.status(200).json(await savePermanent(body));
        case 'skipPermanent': return res.status(200).json(await skipPermanent(body));
        case 'deleteBlock':   return res.status(200).json(await deleteBlock(body));
        default:
          return res.status(400).json({ error: 'Unknown action: ' + body.action });
      }
    }

    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
    return res.status(status).json({
      error: 'notion',
      message: err.message || 'Something went wrong talking to Notion.',
    });
  }
}
