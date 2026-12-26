/**
 * PANEL DE ADMINISTRACIÓN — habilitar / deshabilitar meses.
 * Se entra por https://TU-SITIO.vercel.app/admin
 *
 * VARIABLE DE ENTORNO NECESARIA (en Vercel):
 *   ADMIN_PASSWORD  -> tu contraseña del panel (poné una larga, 12+ caracteres)
 *
 * Seguridad: la contraseña nunca está en el código; la sesión es una cookie firmada
 * (HttpOnly, Secure, SameSite=Strict) que dura 7 días; después de 5 intentos
 * fallidos desde una misma IP se bloquea el ingreso por 15 minutos; la página no
 * se indexa en Google ni puede mostrarse dentro de un iframe.
 */

const crypto = require('crypto');
const { getEnabledMonthsInfo, setEnabledMonths, redis, redisConfigured } = require('./_months.js');
const LOGO_DATA_URI = require('./_logo.js');

const COOKIE = 'ee_admin';
const SESSION_MS = 7 * 24 * 3600 * 1000;
const MAX_FAILS = 5;
const LOCK_SECONDS = 15 * 60;
const MESES = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
const TZ_OFFSET_HOURS = 3;

// ---------- sesión ----------
function sign(exp) {
  return crypto.createHmac('sha256', 'ee-session:' + process.env.ADMIN_PASSWORD).update(String(exp)).digest('hex');
}
function makeToken() {
  var exp = Date.now() + SESSION_MS;
  return exp + '.' + sign(exp);
}
function safeEqual(a, b) {
  var ha = crypto.createHash('sha256').update(String(a)).digest();
  var hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function validToken(t) {
  if (!t) return false;
  var parts = String(t).split('.');
  if (parts.length !== 2 || !/^\d+$/.test(parts[0])) return false;
  if (Number(parts[0]) < Date.now()) return false;
  return safeEqual(sign(parts[0]), parts[1]);
}
function getCookie(req, name) {
  var header = req.headers.cookie || '';
  var found = header.split(';').map(function (c) { return c.trim(); }).filter(function (c) { return c.indexOf(name + '=') === 0; })[0];
  return found ? decodeURIComponent(found.substring(name.length + 1)) : '';
}
function cookieStr(value, maxAge) {
  return COOKIE + '=' + encodeURIComponent(value) + '; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=' + maxAge;
}

// ---------- utilidades ----------
function esc(s) {
  return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
}
function clientIp(req) {
  return String((req.headers['x-forwarded-for'] || '').split(',')[0] || (req.socket && req.socket.remoteAddress) || 'desconocida').trim();
}
function readBody(req) {
  var b = req.body;
  if (b && typeof b === 'object' && !Buffer.isBuffer(b)) return b;
  var out = {};
  new URLSearchParams(typeof b === 'string' ? b : '').forEach(function (v, k) { out[k] = v; });
  return out;
}
function sameOrigin(req) {
  var origin = req.headers.origin;
  if (!origin) return true; // los navegadores siempre mandan Origin en POST; sin él no hay riesgo CSRF clásico
  try {
    return new URL(origin).host === (req.headers['x-forwarded-host'] || req.headers.host);
  } catch (e) { return false; }
}
function redirect(res, to, extraHeaders) {
  if (extraHeaders) Object.keys(extraHeaders).forEach(function (k) { res.setHeader(k, extraHeaders[k]); });
  res.statusCode = 303;
  res.setHeader('Location', to);
  res.end();
}

// ---------- handler ----------
module.exports = async (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('X-Frame-Options', 'DENY');

  try {
    if (!process.env.ADMIN_PASSWORD) {
      res.status(500).send(page('<p class="msg err">Falta la variable <b>ADMIN_PASSWORD</b> en la configuración de Vercel.</p>'));
      return;
    }

    var authed = validToken(getCookie(req, COOKIE));

    if (req.method === 'POST') {
      if (!sameOrigin(req)) { res.status(403).send(page('<p class="msg err">Solicitud no permitida.</p>')); return; }
      var body = readBody(req);

      if (body.action === 'login') {
        var ip = clientIp(req);
        var failKey = 'admin_fail:' + ip;
        var fails = 0;
        if (redisConfigured()) {
          try { fails = Number(await redis(['GET', failKey])) || 0; } catch (e) { fails = 0; }
        }
        if (fails >= MAX_FAILS) {
          res.status(429).send(loginPage('Demasiados intentos. Probá de nuevo en 15 minutos.'));
          return;
        }
        if (safeEqual(body.password || '', process.env.ADMIN_PASSWORD)) {
          if (redisConfigured()) { try { await redis(['DEL', failKey]); } catch (e) {} }
          redirect(res, '/admin', { 'Set-Cookie': cookieStr(makeToken(), SESSION_MS / 1000) });
          return;
        }
        if (redisConfigured()) {
          try { await redis(['INCR', failKey]); await redis(['EXPIRE', failKey, LOCK_SECONDS]); } catch (e) {}
        }
        res.status(401).send(loginPage('Contraseña incorrecta.'));
        return;
      }

      if (!authed) { res.status(401).send(loginPage('Tu sesión venció. Ingresá de nuevo.')); return; }

      if (body.action === 'logout') {
        redirect(res, '/admin', { 'Set-Cookie': cookieStr('', 0) });
        return;
      }

      if (body.action === 'toggle') {
        var month = String(body.month || '');
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) { res.status(400).send(page('<p class="msg err">Mes inválido.</p>')); return; }
        var info = await getEnabledMonthsInfo();
        var set = info.months.filter(function (m) { return m !== month; });
        if (body.enabled === '1') set.push(month);
        await setEnabledMonths(set);
        redirect(res, '/admin');
        return;
      }

      res.status(400).send(page('<p class="msg err">Acción desconocida.</p>'));
      return;
    }

    if (!authed) { res.status(200).send(loginPage('')); return; }
    res.status(200).send(await panelPage());
  } catch (err) {
    res.status(500).send(page('<p class="msg err">Ocurrió un error: ' + esc(err.message) + '</p>'));
  }
};

// ---------- vistas ----------
function page(inner) {
  return '<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8">' +
'<meta name="viewport" content="width=device-width, initial-scale=1">' +
'<meta name="color-scheme" content="light only"><meta name="robots" content="noindex,nofollow">' +
'<title>Espacio Elegant — Panel</title><style>' +
'  :root{color-scheme:light;--cream:#F7F2E9;--gold:#B08D57;--ink:#2A2420;--ocupado:#C96B5C;--disponible:#EDE7DA;--verde:#A9D79A;--border:#E3DAC7;}' +
'  *{box-sizing:border-box;-webkit-tap-highlight-color:transparent;}' +
'  html,body{margin:0;padding:0;background:var(--cream) !important;}' +
'  body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;color:var(--ink);padding:18px 12px 40px;max-width:480px;margin:0 auto;}' +
'  .brand{display:flex;justify-content:center;}.brand-mark{height:64px;width:auto;display:block;}' +
'  h1{text-align:center;font-family:Georgia,"Times New Roman",serif;font-size:20px;margin:10px 0 0;font-weight:normal;letter-spacing:.5px;}' +
'  .sub{display:block;text-transform:uppercase;font-size:15px;font-weight:bold;letter-spacing:1.5px;margin-top:2px;}' +
'  .msg{text-align:center;font-size:13px;margin:14px 0;padding:10px;border-radius:10px;background:var(--disponible);border:1px solid var(--border);}' +
'  .msg.err{background:#f6dcd7;border-color:var(--ocupado);}' +
'  .msg.ok{background:#e4f1dd;border-color:var(--verde);}' +
'  .year{text-align:center;font-family:Georgia,serif;font-size:16px;letter-spacing:1.5px;color:var(--gold);margin:18px 0 6px;}' +
'  .row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 10px;margin-bottom:8px;background:var(--disponible);border:1px solid var(--border);border-radius:10px;}' +
'  .row.on{border-color:var(--gold);}' +
'  .mname{font-weight:700;font-size:15px;}.mstate{font-size:12px;color:#7a7266;display:block;margin-top:1px;}' +
'  .row.on .mstate{color:#3f7a33;font-weight:600;}' +
'  button,.link{font:inherit;cursor:pointer;border-radius:8px;padding:9px 12px;font-size:13px;font-weight:700;border:1px solid var(--gold);background:var(--cream);color:var(--ink);text-decoration:none;display:inline-block;}' +
'  button.primary{background:var(--gold);color:#fff;}' +
'  button:disabled{opacity:.4;cursor:not-allowed;}' +
'  form{margin:0;}input[type=password]{width:100%;font:inherit;padding:12px;border:1px solid var(--border);border-radius:10px;background:#fff;margin:6px 0 10px;}' +
'  .top{display:flex;justify-content:space-between;gap:8px;margin:16px 0 0;}' +
'  label{font-size:13px;font-weight:600;}' +
'</style></head><body>' +
'<div class="brand"><img class="brand-mark" src="' + LOGO_DATA_URI + '" alt="Espacio Elegant" /></div>' + inner + '</body></html>';
}

function loginPage(message) {
  return page(
'<h1>Panel<span class="sub">Ingresar</span></h1>' +
(message ? '<p class="msg err">' + esc(message) + '</p>' : '') +
'<form method="POST" action="/admin"><input type="hidden" name="action" value="login">' +
'<label for="pw">Contraseña</label><input id="pw" type="password" name="password" autocomplete="current-password" required autofocus>' +
'<button class="primary" style="width:100%">Entrar</button></form>');
}

async function panelPage() {
  var info = await getEnabledMonthsInfo();
  var enabled = info.months;
  var now = new Date(Date.now() - TZ_OFFSET_HOURS * 3600000);
  var curYear = now.getUTCFullYear();
  var years = enabled.map(function (m) { return Number(m.slice(0, 4)); });
  var minYear = Math.min.apply(null, years.concat([curYear]));
  var maxYear = Math.max.apply(null, years.concat([curYear + 1]));
  var dbOk = redisConfigured() && !info.error;

  var rows = '';
  for (var y = minYear; y <= maxYear; y++) {
    rows += '<div class="year">' + y + '</div>';
    for (var m = 0; m < 12; m++) {
      var key = y + '-' + String(m + 1).padStart(2, '0');
      var on = enabled.indexOf(key) !== -1;
      rows += '<div class="row' + (on ? ' on' : '') + '"><div><span class="mname">' + MESES[m] + '</span><span class="mstate">' + (on ? 'Visible para el público' : 'Próximamente') + '</span></div>' +
        '<form method="POST" action="/admin"><input type="hidden" name="action" value="toggle"><input type="hidden" name="month" value="' + key + '"><input type="hidden" name="enabled" value="' + (on ? '0' : '1') + '">' +
        '<button' + (on ? '' : ' class="primary"') + (dbOk ? '' : ' disabled') + '>' + (on ? 'Deshabilitar' : 'Habilitar') + '</button></form></div>';
    }
  }

  var notice = dbOk ? '' : '<p class="msg err">La base de datos no está respondiendo, así que por ahora no se pueden guardar cambios. ' +
    (info.error ? esc(info.error) : '') + ' Mientras tanto la página pública usa la lista de respaldo.</p>';

  return page(
'<h1>Panel<span class="sub">Meses visibles</span></h1>' + notice +
'<div class="top"><a class="link" href="/">Ver página pública</a><form method="POST" action="/admin"><input type="hidden" name="action" value="logout"><button>Salir</button></form></div>' +
rows);
}
