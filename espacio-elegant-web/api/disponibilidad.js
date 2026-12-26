/**
 * ESPACIO ELEGANT — Disponibilidad en vivo (hosting propio, sin Apps Script)
 * ---------------------------------------------------------------------------
 * Lee Google Calendar directamente por su API usando una cuenta de servicio
 * (no requiere que nadie inicie sesión). Muestra una vista de semana,
 * mobile-first, sin banners de Google ni límites de iframe.
 *
 * VARIABLES DE ENTORNO NECESARIAS (se configuran en Vercel, no acá):
 *   GOOGLE_SERVICE_ACCOUNT_EMAIL  -> el "client_email" del JSON de la cuenta de servicio
 *   GOOGLE_PRIVATE_KEY            -> el "private_key" del JSON (tal cual, con los \n)
 *   CALENDAR_ID                   -> el ID real de tu calendario (NUNCA "primary" acá,
 *                                    porque la cuenta de servicio tiene su propio
 *                                    calendario "primary" que no es el tuyo)
 *
 * REGLAS DE BUFFER DE LIMPIEZA (iguales a como las veníamos usando):
 *   - Por defecto: cada turno bloquea 30 min extra DESPUÉS de terminar.
 *   - #bufferantes en el título/descripción del evento: además bloquea
 *     30 min ANTES de que empiece.
 *   - #sinbuffer en el título/descripción: no bloquea nada extra.
 */

const { JWT } = require('google-auth-library');
const LOGO_DATA_URI = require('./_logo.js');

// ---------------------- CONFIGURACIÓN DEL ESPACIO ----------------------
const START_HOUR = 8;
const END_HOUR = 23;
const SLOT_MINUTES = 30;
const BUFFER_MINUTES = 30;
const NO_BUFFER_TAG = '#sinbuffer';
const BUFFER_BEFORE_TAG = '#bufferantes';
const DAYS_PER_WEEK = 6; // lunes a sábado
// Meses que el público puede abrir (formato 'AAAA-MM'). Cualquier otro mes se muestra
// como "Próximamente". Se puede cambiar acá, o sin tocar el código con la variable de
// entorno ENABLED_MONTHS en Vercel (ej: 2027-01,2027-02). Más adelante esto se va a
// poder administrar desde un panel con usuario.
const DEFAULT_ENABLED_MONTHS = ['2027-01', '2027-02'];
const MONTHLY_TAG = '#mensual';
const MARK_RECURRING_AS_MONTHLY = false; // true = todo evento repetido semanalmente se marca como mensual
const TZ_OFFSET_HOURS = 3; // Argentina (Tucumán) = UTC-3, sin horario de verano
// -------------------------------------------------------------------------

const DIAS_CORTO = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
const MESES = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];

module.exports = async (req, res) => {
  try {
    const params = req.query || {};

    // "Hoy" en horario de Tucumán, como fecha civil (año/mes/día), sin horas.
    const nowUTC = new Date();
    const tucumanShifted = new Date(nowUTC.getTime() - TZ_OFFSET_HOURS * 3600000);
    const today = civilDate(tucumanShifted.getUTCFullYear(), tucumanShifted.getUTCMonth(), tucumanShifted.getUTCDate());

    const base = baseUrl(req);
    const enabled = getEnabledMonths();
    const monthKey = typeof params.month === 'string' ? params.month : '';

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store'); // siempre datos frescos, sin problemas de caché

    // Sin mes (o con un mes no habilitado): se muestra la lista de meses.
    if (enabled.indexOf(monthKey) === -1) {
      res.status(200).send(renderMonthsPage({ enabled, base, today }));
      return;
    }

    // Semanas navegables = las que tienen al menos un día (lun-sáb) del mes elegido.
    const mp = monthKey.split('-').map(Number);
    const monthYear = mp[0], monthIndex = mp[1] - 1;
    const range = monthWeekRange(monthYear, monthIndex);
    const minMonday = range.min, maxMonday = range.max;

    let monday = (typeof params.start === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(params.start))
      ? getMonday(parseCivilDate(params.start))
      : minMonday;
    if (monday.getTime() < minMonday.getTime()) monday = minMonday;
    if (monday.getTime() > maxMonday.getTime()) monday = maxMonday;

    const sunday = addDays(monday, DAYS_PER_WEEK - 1);
    const queryStartUTC = civilDateTimeToUTC(monday, 0, 0);
    const queryEndUTC = civilDateTimeToUTC(addDays(monday, DAYS_PER_WEEK), 0, 0);

    const events = await fetchCalendarEvents(queryStartUTC, queryEndUTC);
    const occupiedByDay = buildOccupiedByDay(events, monday, DAYS_PER_WEEK);

    const html = renderWeekPage({ monday, sunday, occupiedByDay, minMonday, maxMonday, todaysBaseUrl: base, monthKey, monthYear, monthIndex });

    res.status(200).send(html);
  } catch (err) {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.status(500).send('Ocurrió un error mostrando la disponibilidad: ' + err.message);
  }
};

// ==================== GOOGLE CALENDAR ====================
async function fetchCalendarEvents(timeMinUTC, timeMaxUTC) {
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const key = (process.env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  const calendarId = process.env.CALENDAR_ID;

  if (!email || !key || !calendarId) {
    throw new Error('Faltan variables de entorno (GOOGLE_SERVICE_ACCOUNT_EMAIL, GOOGLE_PRIVATE_KEY o CALENDAR_ID) en la configuración de Vercel.');
  }

  const client = new JWT({
    email: email,
    key: key,
    scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
  });
  const tokenResponse = await client.authorize();

  const url = new URL('https://www.googleapis.com/calendar/v3/calendars/' + encodeURIComponent(calendarId) + '/events');
  url.searchParams.set('timeMin', timeMinUTC.toISOString());
  url.searchParams.set('timeMax', timeMaxUTC.toISOString());
  url.searchParams.set('singleEvents', 'true');
  url.searchParams.set('orderBy', 'startTime');
  url.searchParams.set('maxResults', '2500');

  const resp = await fetch(url.toString(), {
    headers: { Authorization: 'Bearer ' + tokenResponse.access_token },
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error('La API de Calendar respondió ' + resp.status + ': ' + text.substring(0, 300));
  }

  const data = await resp.json();
  return data.items || [];
}

// ==================== MESES HABILITADOS ====================
function getEnabledMonths() {
  var raw = process.env.ENABLED_MONTHS;
  var list = raw ? raw.split(',') : DEFAULT_ENABLED_MONTHS;
  return list.map(function (m) { return String(m).trim(); }).filter(function (m) { return /^\d{4}-(0[1-9]|1[0-2])$/.test(m); });
}

// Primer y último lunes cuya semana (lun-sáb) toca algún día del mes dado.
function weekTouchesMonth(monday, year, monthIndex) {
  for (var d = 0; d < DAYS_PER_WEEK; d++) {
    var day = addDays(monday, d);
    if (day.getUTCFullYear() === year && day.getUTCMonth() === monthIndex) return true;
  }
  return false;
}

function monthWeekRange(year, monthIndex) {
  var min = getMonday(civilDate(year, monthIndex, 1));
  while (!weekTouchesMonth(min, year, monthIndex)) min = addDays(min, 7);
  var max = getMonday(civilDate(year, monthIndex + 1, 0));
  while (!weekTouchesMonth(max, year, monthIndex)) max = addDays(max, -7);
  return { min: min, max: max };
}

// ==================== FECHAS "CIVILES" (año/mes/día, sin horas) ====================
// Representamos cada día como medianoche UTC, y SIEMPRE leemos con getUTC*,
// para que el resultado no dependa de en qué zona horaria corre el servidor.
function civilDate(year, month, day) {
  return new Date(Date.UTC(year, month, day, 0, 0, 0, 0));
}

function parseCivilDate(isoDateStr) {
  var parts = isoDateStr.split('-').map(Number);
  return civilDate(parts[0], parts[1] - 1, parts[2]);
}

function addDays(civil, n) {
  return new Date(civil.getTime() + n * 86400000);
}

function getMonday(civil) {
  var day = civil.getUTCDay(); // 0 = domingo
  var diff = day === 0 ? -6 : 1 - day;
  return addDays(civil, diff);
}

function fmtCivil(civil) {
  var y = civil.getUTCFullYear();
  var m = String(civil.getUTCMonth() + 1).padStart(2, '0');
  var d = String(civil.getUTCDate()).padStart(2, '0');
  return y + '-' + m + '-' + d;
}

// Convierte un día civil + hora/minuto en horario de Tucumán a un instante UTC real,
// para poder compararlo con los horarios (que sí vienen con huso horario) del Calendar.
function civilDateTimeToUTC(civil, hour, minute) {
  return new Date(civil.getTime() + (hour * 60 + minute) * 60000 + TZ_OFFSET_HOURS * 3600000);
}

// ==================== LÓGICA DE OCUPACIÓN / BUFFER ====================
function buildOccupiedByDay(events, weekMonday, numDays) {
  var byDay = {};

  events.forEach(function (ev) {
    if (!ev.start || !ev.start.dateTime || !ev.end || !ev.end.dateTime) return; // ignora eventos de "todo el día"

    var evStart = new Date(ev.start.dateTime);
    var evEnd = new Date(ev.end.dateTime);
    var text = ((ev.summary || '') + ' ' + (ev.description || '')).toLowerCase();
    var noBuffer = text.indexOf(NO_BUFFER_TAG) !== -1;
    var bufferBefore = !noBuffer && text.indexOf(BUFFER_BEFORE_TAG) !== -1;

    var bufferedStart = bufferBefore ? new Date(evStart.getTime() - BUFFER_MINUTES * 60000) : evStart;
    var bufferedEnd = noBuffer ? evEnd : new Date(evEnd.getTime() + BUFFER_MINUTES * 60000);

    // A qué día de la semana (0-5) corresponde el INICIO del evento, en hora de Tucumán.
    // OJO: acá vamos de UTC -> hora local, así que se RESTA el offset (al revés que
    // civilDateTimeToUTC, que va de local -> UTC y por eso suma).
    var evStartTucuman = new Date(evStart.getTime() - TZ_OFFSET_HOURS * 3600000);
    var evStartCivil = civilDate(evStartTucuman.getUTCFullYear(), evStartTucuman.getUTCMonth(), evStartTucuman.getUTCDate());
    var dayIndex = Math.round((evStartCivil.getTime() - weekMonday.getTime()) / 86400000);

    if (dayIndex < 0 || dayIndex >= numDays) return;

    if (!byDay[dayIndex]) byDay[dayIndex] = [];
    var monthly = text.indexOf(MONTHLY_TAG) !== -1 || (MARK_RECURRING_AS_MONTHLY && !!ev.recurringEventId);
    byDay[dayIndex].push({ start: bufferedStart, end: bufferedEnd, eventStart: evStart, eventEnd: evEnd, monthly: monthly });
  });

  return byDay;
}

function isSlotOccupied(slotStartUTC, slotEndUTC, intervals) {
  for (var i = 0; i < intervals.length; i++) {
    if (slotStartUTC < intervals[i].end && slotEndUTC > intervals[i].start) return true;
  }
  return false;
}

// ¿Este casillero cae dentro de un alquiler mensual? (solo el evento en sí, sin el buffer de limpieza)
function hasMonthlyIn(slotStartUTC, slotEndUTC, intervals) {
  for (var i = 0; i < intervals.length; i++) {
    var iv = intervals[i];
    if (iv.monthly && slotStartUTC < iv.eventEnd && slotEndUTC > iv.eventStart) return true;
  }
  return false;
}

function buildSlotLabels() {
  var slots = [];
  for (var h = START_HOUR; h <= END_HOUR; h++) {
    slots.push({ h: h, m: 0, label: pad(h) + ':00' });
    if (h !== END_HOUR) slots.push({ h: h, m: 30, label: pad(h) + ':30' });
  }
  return slots;
}

function pad(n) { return (n < 10 ? '0' : '') + n; }

function baseUrl(req) {
  var proto = req.headers['x-forwarded-proto'] || 'https';
  var host = req.headers['x-forwarded-host'] || req.headers.host;
  return proto + '://' + host;
}

// ==================== HTML / ESTILOS (mobile-first) ====================
function pageHead() {
  return '' +
'<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8">' +
'<meta name="viewport" content="width=device-width, initial-scale=1">' +
'<meta name="color-scheme" content="light only">' +
'<title>Espacio Elegant — Disponibilidad</title>' +
'<style>' +
'  :root{color-scheme:light;--cream:#F7F2E9;--gold:#B08D57;--ink:#2A2420;--ocupado:#C96B5C;--disponible:#EDE7DA;--verde:#A9D79A;--border:#E3DAC7;}' +
'  *{box-sizing:border-box;-webkit-tap-highlight-color:transparent;}' +
'  html,body{margin:0;padding:0;background:var(--cream) !important;}' +
'  body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;color:var(--ink);padding:18px 10px 40px;max-width:480px;margin:0 auto;}' +
'  .brand{display:flex;align-items:center;justify-content:center;margin-bottom:2px;}' +
'  .brand-mark{height:64px;width:auto;object-fit:contain;display:block;}' +
'  .brand-name{letter-spacing:1.5px;font-size:12px;text-transform:uppercase;color:var(--gold);font-weight:600;}' +
'  h1{text-align:center;font-family:Georgia,"Times New Roman",serif;font-size:20px;margin:10px 0 0;font-weight:normal;letter-spacing:.5px;}' +
'  .sub{display:block;text-transform:uppercase;font-size:17px;font-weight:bold;letter-spacing:1.5px;margin-top:2px;color:var(--ink);}' +
'  .nav{display:flex;justify-content:space-between;gap:8px;margin:16px 0;}' +
'  .nav-btn{flex:1;text-align:center;text-decoration:none;color:var(--ink);background:var(--disponible);border:1px solid var(--border);padding:12px 8px;border-radius:10px;font-size:14px;font-weight:600;}' +
'  .nav-btn.disabled{opacity:.35;}' +
'  .legend{display:flex;justify-content:center;gap:18px;margin:14px 0 4px;font-size:12px;}' +
'  .legend span{display:inline-flex;align-items:center;gap:5px;}' +
'  .color-note{display:flex;justify-content:center;gap:16px;margin:10px 0 4px;font-size:13px;flex-wrap:wrap;}' +
'  .color-note span{display:inline-flex;align-items:center;gap:6px;}' +
'  .color-note b{font-weight:700;}' +
'  .swatch{width:13px;height:13px;border-radius:3px;display:inline-block;border:1px solid var(--border);}' +
'  .swatch.oc{background:var(--ocupado);}' +
'  .swatch.disp{background:var(--verde);}' +
'  .swatch.mens{background:var(--ocupado);position:relative;}' +
'  .swatch.mens:after{content:"";position:absolute;top:1px;right:1px;width:5px;height:5px;border-radius:50%;background:#fff;}' +
'  .table-wrap{border-radius:12px;border:1px solid var(--border);overflow:hidden;}' +
'  table{border-collapse:collapse;width:100%;table-layout:fixed;background:var(--cream);}' +
'  th{background:var(--cream);font-size:10px;text-transform:uppercase;letter-spacing:.3px;padding:6px 1px;border-bottom:2px solid var(--gold);text-align:center;line-height:1.3;}' +
'  th .dname{display:block;color:#7a7266;}' +
'  th .dnum{display:block;font-size:13px;font-weight:bold;color:var(--ink);}' +
'  td.hour{width:44px;}' +
'  td{border:1px solid #fff;height:18px;padding:0;position:relative;}' +
'  td.hour{font-size:11px;text-align:right;padding-right:5px;color:#5a5245;font-weight:600;white-space:nowrap;background:var(--cream);}' +
'  td.disponible{background:var(--verde);}' +
'  td.ocupado{background:var(--ocupado);}' +
'  .mensual{position:absolute;top:2px;right:2px;width:6px;height:6px;border-radius:50%;background:#fff;}' +
'  .footnote{text-align:center;font-size:11px;color:#8a8172;margin-top:14px;}' +
'  @media (min-width:480px){ td{height:22px;} th{font-size:12px;padding:9px 2px;} th .dnum{font-size:15px;} td.hour{font-size:13px;} }' +
'  .month-switch{text-align:center;margin:8px 0 0;font-size:13px;}' +
'  .month-switch a{color:var(--gold);font-weight:600;text-decoration:none;border-bottom:1px solid var(--gold);padding-bottom:1px;}' +
'  .lead{text-align:center;font-size:14px;color:#5a5245;margin:14px 0 0;}' +
'  .months{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:14px 0 6px;}' +
'  .year{grid-column:1/-1;text-align:center;font-family:Georgia,"Times New Roman",serif;font-size:16px;letter-spacing:1.5px;color:var(--gold);margin:6px 0 0;}' +
'  .month-btn{display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:68px;text-align:center;text-decoration:none;color:var(--ink);background:var(--disponible);border:1px solid var(--gold);border-radius:12px;font-size:15px;font-weight:700;padding:8px 4px;}' +
'  .month-btn small{display:block;font-size:10.5px;font-weight:600;margin-top:4px;color:#7a7266;letter-spacing:.3px;}' +
'  .month-btn.off{background:transparent;border:1px dashed #cfc5ae;color:#a79f90;font-weight:600;}' +
'  .month-btn.off small{color:#a79f90;}' +
'</style></head><body>';
}

function renderWeekPage(opts) {
  var monday = opts.monday, sunday = opts.sunday, occupiedByDay = opts.occupiedByDay;
  var minMonday = opts.minMonday, maxMonday = opts.maxMonday, base = opts.todaysBaseUrl;
  var monthKey = opts.monthKey;

  var slots = buildSlotLabels();

  var headerCells = '';
  for (var d = 0; d < DAYS_PER_WEEK; d++) {
    var dayDate = addDays(monday, d);
    headerCells += '<th><span class="dname">' + DIAS_CORTO[dayDate.getUTCDay()] + '</span><span class="dnum">' + dayDate.getUTCDate() + '</span></th>';
  }

  var rowsHtml = '';
  for (var s = 0; s < slots.length; s++) {
    var slot = slots[s];
    rowsHtml += '<tr><td class="hour">' + slot.label + '</td>';
    for (var d2 = 0; d2 < DAYS_PER_WEEK; d2++) {
      var dayDate2 = addDays(monday, d2);
      var slotStartUTC = civilDateTimeToUTC(dayDate2, slot.h, slot.m);
      var slotEndUTC = new Date(slotStartUTC.getTime() + SLOT_MINUTES * 60000);
      var intervals = occupiedByDay[d2] || [];
      var occupied = isSlotOccupied(slotStartUTC, slotEndUTC, intervals);
      var dot = occupied && hasMonthlyIn(slotStartUTC, slotEndUTC, intervals) ? '<span class="mensual"></span>' : '';
      rowsHtml += '<td class="' + (occupied ? 'ocupado' : 'disponible') + '">' + dot + '</td>';
    }
    rowsHtml += '</tr>';
  }

  var prevMonday = addDays(monday, -7);
  var nextMonday = addDays(monday, 7);
  var canPrev = prevMonday.getTime() >= minMonday.getTime();
  var canNext = nextMonday.getTime() <= maxMonday.getTime();

  var prevBtn = canPrev
    ? '<a class="nav-btn" href="' + base + '/?month=' + monthKey + '&start=' + fmtCivil(prevMonday) + '">&larr; Anterior</a>'
    : '<span class="nav-btn disabled">&larr; Anterior</span>';
  var nextBtn = canNext
    ? '<a class="nav-btn" href="' + base + '/?month=' + monthKey + '&start=' + fmtCivil(nextMonday) + '">Siguiente &rarr;</a>'
    : '<span class="nav-btn disabled">Siguiente &rarr;</span>';

  var rangeLabel = monday.getUTCDate() + ' – ' + sunday.getUTCDate() + ' ' + MESES[sunday.getUTCMonth()].substring(0, 3) + '.';
  var monthLabel = MESES[opts.monthIndex] + ' ' + opts.monthYear;

  return pageHead() +
'  <div class="brand"><img class="brand-mark" src="' + LOGO_DATA_URI + '" alt="Espacio Elegant" /></div>' +
'  <h1>Disponibilidad<span class="sub">' + rangeLabel + '</span></h1>' +
'  <div class="month-switch"><a href="' + base + '/">' + monthLabel + ' &middot; cambiar mes</a></div>' +
'  <div class="color-note"><span><span class="swatch oc"></span><b>Rojo</b> = Ocupado</span><span><span class="swatch disp"></span><b>Verde</b> = Disponible</span><span><span class="swatch mens"></span>Alquiler mensual</span></div>' +
'  <div class="nav">' + prevBtn + nextBtn + '</div>' +
'  <div class="table-wrap"><table><thead><tr><th></th>' + headerCells + '</tr></thead><tbody>' + rowsHtml + '</tbody></table></div>' +
'  <p class="footnote">*Disponibilidad sujeta a cambios. Consultar vigencia al momento de reserva. El alquiler es mínimo una hora.</p>' +
'</body></html>';
}

function renderMonthsPage(opts) {
  var enabled = opts.enabled, base = opts.base;
  var years = enabled.map(function (m) { return Number(m.split('-')[0]); });
  var minYear = years.length ? Math.min.apply(null, years) : opts.today.getUTCFullYear();
  var maxYear = years.length ? Math.max.apply(null, years) : minYear;

  var grid = '';
  for (var y = minYear; y <= maxYear; y++) {
    grid += '<div class="year">' + y + '</div>';
    for (var m = 0; m < 12; m++) {
      var key = y + '-' + pad(m + 1);
      if (enabled.indexOf(key) !== -1) {
        grid += '<a class="month-btn" href="' + base + '/?month=' + key + '">' + MESES[m] + '<small>Ver disponibilidad</small></a>';
      } else {
        grid += '<span class="month-btn off">' + MESES[m] + '<small>Próximamente</small></span>';
      }
    }
  }

  return pageHead() +
'  <div class="brand"><img class="brand-mark" src="' + LOGO_DATA_URI + '" alt="Espacio Elegant" /></div>' +
'  <h1>Disponibilidad<span class="sub">Elegí el mes</span></h1>' +
'  <div class="months">' + grid + '</div>' +
'  <p class="footnote">*Disponibilidad sujeta a cambios. Consultar vigencia al momento de reserva. El alquiler es mínimo una hora.</p>' +
'</body></html>';
}
