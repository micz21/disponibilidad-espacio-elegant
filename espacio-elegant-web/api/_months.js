/**
 * MESES HABILITADOS — dónde se guarda y cómo se lee la lista.
 * ---------------------------------------------------------------------------
 * La lista vive en una base Redis gratuita (Upstash), conectada desde la pestaña
 * Storage de Vercel. Vercel agrega solas las variables KV_REST_API_URL y
 * KV_REST_API_TOKEN (o UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN).
 *
 * Si la base no está configurada o no responde, la página pública NO se rompe:
 * usa la variable ENABLED_MONTHS (ej: 2027-01,2027-02) o, si tampoco existe, la
 * lista por defecto de acá abajo.
 */

const DEFAULT_ENABLED_MONTHS = ['2027-01', '2027-02'];
const KEY = 'enabled_months';

function redisConfig() {
  var url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  var token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  return { url: url.replace(/\/+$/, ''), token: token };
}

function redisConfigured() { return !!redisConfig(); }

// Ejecuta un comando de Redis por la API REST de Upstash (sin librerías extra).
async function redis(command) {
  var cfg = redisConfig();
  if (!cfg) throw new Error('La base de datos no está conectada (faltan las variables KV_REST_API_URL / KV_REST_API_TOKEN).');
  var ctl = new AbortController();
  var timer = setTimeout(function () { ctl.abort(); }, 3000);
  try {
    var resp = await fetch(cfg.url, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + cfg.token, 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
      signal: ctl.signal,
    });
    var data = await resp.json();
    if (!resp.ok || data.error) throw new Error('Redis respondió: ' + (data.error || resp.status));
    return data.result;
  } finally {
    clearTimeout(timer);
  }
}

function cleanMonths(list) {
  var seen = {};
  return list
    .map(function (m) { return String(m).trim(); })
    .filter(function (m) { return /^\d{4}-(0[1-9]|1[0-2])$/.test(m) && !seen[m] && (seen[m] = true); })
    .sort();
}

function fallbackMonths() {
  var raw = process.env.ENABLED_MONTHS;
  return cleanMonths(raw ? raw.split(',') : DEFAULT_ENABLED_MONTHS);
}

// Devuelve { months, source, error } — source: 'base' (guardado en Redis) o 'respaldo'.
async function getEnabledMonthsInfo() {
  if (!redisConfigured()) return { months: fallbackMonths(), source: 'respaldo', error: 'La base de datos no está conectada.' };
  try {
    var raw = await redis(['GET', KEY]);
    if (raw == null) return { months: fallbackMonths(), source: 'respaldo', error: null }; // todavía no se guardó nada
    var arr = JSON.parse(raw);
    if (!Array.isArray(arr)) throw new Error('Formato inválido');
    return { months: cleanMonths(arr), source: 'base', error: null };
  } catch (err) {
    return { months: fallbackMonths(), source: 'respaldo', error: err.message };
  }
}

async function getEnabledMonths() {
  return (await getEnabledMonthsInfo()).months;
}

async function setEnabledMonths(list) {
  await redis(['SET', KEY, JSON.stringify(cleanMonths(list))]);
}

module.exports = { getEnabledMonths, getEnabledMonthsInfo, setEnabledMonths, redis, redisConfigured, cleanMonths, DEFAULT_ENABLED_MONTHS };
