/**
 * FuelRadar Backend — versione senza dipendenze native
 * Usa Map in memoria + salvataggio su file JSON (niente SQLite/better-sqlite3)
 * Compatibile 100% con Render.com free tier
 */

import express from 'express';
import cors from 'cors';
import fetch from 'node-fetch';
import cron from 'node-cron';
import { parse } from 'csv-parse/sync';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json());

// ── STORAGE IN MEMORIA ────────────────────────────────────────────────────────
// Map: station_id -> { id, name, brand, address, city, province, lat, lng }
let stations = new Map();
// Map: station_id -> { benzina, diesel, gpl, metano, self_service }
let prices = new Map();
// Array di segnalazioni e recensioni (in memoria + file JSON)
let reports = [];
let reviews = [];
let lastUpdate = null;

const DATA_FILE = path.join(__dirname, 'data.json');

// Carica dati salvati da file se esistono
function loadFromFile() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      if (raw.stations) stations = new Map(raw.stations);
      if (raw.prices)   prices   = new Map(raw.prices);
      if (raw.reports)  reports  = raw.reports;
      if (raw.reviews)  reviews  = raw.reviews;
      if (raw.lastUpdate) lastUpdate = raw.lastUpdate;
      console.log(`📂 Caricati ${stations.size} stazioni da file`);
    }
  } catch (e) {
    console.error('Errore lettura file dati:', e.message);
  }
}

function saveToFile() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify({
      stations: [...stations.entries()],
      prices:   [...prices.entries()],
      reports,
      reviews,
      lastUpdate,
    }));
  } catch (e) {
    console.error('Errore salvataggio file:', e.message);
  }
}

// ── MASE CSV URLS ─────────────────────────────────────────────────────────────
const MASE_ANA  = 'https://www.prezzi.carburanti.mise.gov.it/transparenza/anagrafica_impianti_attivi.csv';
const MASE_PREZ = 'https://www.prezzi.carburanti.mise.gov.it/transparenza/prezzo_alle_8.csv';

const FUEL_MAP = {
  benzina: 'benzina', gasolio: 'diesel', diesel: 'diesel',
  gpl: 'gpl', metano: 'metano', hvo: 'hvo', gnc: 'metano', gnl: 'metano',
};
function normFuel(raw) {
  const r = (raw || '').toLowerCase();
  for (const [k, v] of Object.entries(FUEL_MAP)) if (r.includes(k)) return v;
  return null;
}

// ── REFRESH DATI MASE ─────────────────────────────────────────────────────────
async function refresh() {
  console.log('🔄 Download CSV MASE...');

  const headers = { 'User-Agent': 'FuelRadar/1.0 (info@fuelradar.it)' };

  const [anaTxt, prezTxt] = await Promise.all([
    fetch(MASE_ANA,  { headers, signal: AbortSignal.timeout(90000) }).then(r => { if (!r.ok) throw new Error(`MASE anagrafica HTTP ${r.status}`); return r.text(); }),
    fetch(MASE_PREZ, { headers, signal: AbortSignal.timeout(90000) }).then(r => { if (!r.ok) throw new Error(`MASE prezzi HTTP ${r.status}`);     return r.text(); }),
  ]);

  console.log(`📥 Anagrafica: ${(anaTxt.length/1024/1024).toFixed(1)}MB | Prezzi: ${(prezTxt.length/1024/1024).toFixed(1)}MB`);

  // Parse anagrafica
  const anaRows = parse(anaTxt, { delimiter: ';', columns: true, skip_empty_lines: true, trim: true, bom: true, relax_column_count: true });
  stations.clear();
  for (const r of anaRows) {
    const lat = parseFloat((r['Latitudine'] || r['latitudine'] || '').replace(',', '.'));
    const lng = parseFloat((r['Longitudine'] || r['longitudine'] || '').replace(',', '.'));
    if (isNaN(lat) || isNaN(lng)) continue;
    const id = (r['idImpianto'] || r['id_impianto'] || '').trim();
    if (!id) continue;
    stations.set(id, {
      id,
      name:     (r['Gestore']    || r['gestore']    || 'Distributore').trim(),
      brand:    (r['Bandiera']   || r['bandiera']   || '').trim().toLowerCase(),
      address:  (r['Indirizzo']  || r['indirizzo']  || '').trim(),
      city:     (r['Comune']     || r['comune']     || '').trim(),
      province: (r['Provincia']  || r['provincia']  || '').trim(),
      lat, lng,
    });
  }
  console.log(`✅ Stazioni: ${stations.size}`);

  // Parse prezzi
  const prezRows = parse(prezTxt, { delimiter: ';', columns: true, skip_empty_lines: true, trim: true, bom: true, relax_column_count: true });
  prices.clear();
  for (const r of prezRows) {
    const id = (r['idImpianto'] || r['id_impianto'] || '').trim();
    if (!id || !stations.has(id)) continue;
    const ft   = normFuel(r['descCarburante'] || r['desc_carburante'] || '');
    const p    = parseFloat((r['prezzo'] || r['Prezzo'] || '').replace(',', '.'));
    const self = (r['self'] || r['isSelf'] || '1').trim();
    if (!ft || isNaN(p) || p < 0.5 || p > 8) continue;
    const cur = prices.get(id) || {};
    if (!cur[ft]) {
      cur[ft] = p;
      cur.self_service = self === '1';
    }
    prices.set(id, cur);
  }
  console.log(`✅ Prezzi: ${prices.size} stazioni con almeno un prezzo`);

  lastUpdate = new Date().toISOString();
  saveToFile();
  return { stations: stations.size, prices: prices.size };
}

// ── HAVERSINE ─────────────────────────────────────────────────────────────────
function hav(a, b, c, d) {
  const R = 6371, da = (c-a)*Math.PI/180, db = (d-b)*Math.PI/180;
  const x = Math.sin(da/2)**2 + Math.cos(a*Math.PI/180) * Math.cos(c*Math.PI/180) * Math.sin(db/2)**2;
  return R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1-x));
}

// ── ROUTES ────────────────────────────────────────────────────────────────────

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    stations: stations.size,
    prices: prices.size,
    last_update: lastUpdate,
    uptime: Math.round(process.uptime()) + 's',
  });
});

// GET /api/stations?lat=45.46&lng=9.19&r=8&fuel=benzina&limit=60
app.get('/api/stations', (req, res) => {
  const lat   = parseFloat(req.query.lat);
  const lng   = parseFloat(req.query.lng);
  const r     = Math.min(parseFloat(req.query.r)   || 8,  50);
  const fuel  = req.query.fuel  || 'benzina';
  const limit = Math.min(parseInt(req.query.limit) || 60, 150);

  if (isNaN(lat) || isNaN(lng)) return res.status(400).json({ error: 'lat e lng sono obbligatori' });
  if (!stations.size)           return res.status(503).json({ error: 'Dati non ancora caricati, riprova tra un minuto' });

  const dLat = r / 111.32;
  const dLng = r / (111.32 * Math.cos(lat * Math.PI / 180));
  const latMin = lat - dLat, latMax = lat + dLat;
  const lngMin = lng - dLng, lngMax = lng + dLng;

  const result = [];
  for (const [id, s] of stations) {
    if (s.lat < latMin || s.lat > latMax || s.lng < lngMin || s.lng > lngMax) continue;
    const p = prices.get(id);
    if (!p || p[fuel] == null) continue;
    const dist = Math.round(hav(lat, lng, s.lat, s.lng) * 10) / 10;
    if (dist > r) continue;

    // Rating e segnalazioni
    const stReviews = reviews.filter(rv => rv.station_id === id);
    const stReports = reports.filter(rp => rp.station_id === id && Date.now() - new Date(rp.created_at) < 7*24*3600*1000);
    const avgRating = stReviews.length ? Math.round(stReviews.reduce((a,b) => a + b.rating, 0) / stReviews.length * 10) / 10 : 0;

    result.push({
      ...s,
      price:        p[fuel],
      benzina:      p.benzina  || null,
      diesel:       p.diesel   || null,
      gpl:          p.gpl      || null,
      metano:       p.metano   || null,
      self_service: p.self_service ? 1 : 0,
      dist,
      avg_rating:   avgRating,
      review_count: stReviews.length,
      report_count: stReports.length,
    });
  }

  // Ordina per prezzo, prendi i migliori `limit`
  result.sort((a, b) => a.price - b.price);
  const top = result.slice(0, limit);

  // Tag best/worst
  if (top.length > 1) {
    const mn = top[0].price, mx = top[top.length-1].price, rng = mx - mn;
    top.forEach(s => {
      const ratio = rng > 0 ? (s.price - mn) / rng : 0;
      s.tag = ratio < 0.25 ? 'best' : ratio > 0.75 ? 'worst' : 'mid';
    });
  }

  res.json({ count: top.length, fuel, center: { lat, lng }, stations: top });
});

// GET /api/stations/:id
app.get('/api/stations/:id', (req, res) => {
  const s = stations.get(req.params.id);
  if (!s) return res.status(404).json({ error: 'Stazione non trovata' });
  const p = prices.get(req.params.id) || {};
  const stReviews = reviews.filter(rv => rv.station_id === req.params.id).slice(0, 20);
  const stReports = reports.filter(rp => rp.station_id === req.params.id).slice(0, 5);
  res.json({ ...s, ...p, reviews: stReviews, reports: stReports });
});

// GET /api/stats
app.get('/api/stats', (req, res) => {
  const stats = {};
  for (const fuel of ['benzina', 'diesel', 'gpl', 'metano']) {
    const vals = [...prices.values()].map(p => p[fuel]).filter(v => v != null && v > 0);
    if (!vals.length) { stats[fuel] = null; continue; }
    const avg = vals.reduce((a,b) => a+b, 0) / vals.length;
    stats[fuel] = {
      avg:   Math.round(avg * 1000) / 1000,
      min:   Math.min(...vals),
      max:   Math.max(...vals),
      count: vals.length,
    };
  }
  res.json(stats);
});

// POST /api/reports
app.post('/api/reports', (req, res) => {
  const { station_id, fuel_type, reported_price, note } = req.body;
  if (!station_id || !fuel_type) return res.status(400).json({ error: 'Dati mancanti' });
  const report = { id: Date.now(), station_id, fuel_type, reported_price: parseFloat(reported_price) || 0, note: note || '', created_at: new Date().toISOString() };
  reports.push(report);
  if (reports.length > 1000) reports = reports.slice(-1000); // max 1000
  saveToFile();
  res.json({ ok: true, id: report.id });
});

// POST /api/reviews
app.post('/api/reviews', (req, res) => {
  const { station_id, rating, service_quality, comment } = req.body;
  if (!station_id || !rating) return res.status(400).json({ error: 'Dati mancanti' });
  const review = { id: Date.now(), station_id, rating: Math.min(5, Math.max(1, parseInt(rating))), service_quality: service_quality || '', comment: comment || '', created_at: new Date().toISOString() };
  reviews.push(review);
  if (reviews.length > 5000) reviews = reviews.slice(-5000);
  saveToFile();
  res.json({ ok: true, id: review.id });
});

// POST /api/refresh (aggiornamento manuale)
app.post('/api/refresh', async (req, res) => {
  const token = req.headers['x-token'];
  if (process.env.ADMIN_TOKEN && token !== process.env.ADMIN_TOKEN)
    return res.status(401).json({ error: 'Non autorizzato' });
  try {
    const result = await refresh();
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── CRON: ogni giorno alle 08:10 ─────────────────────────────────────────────
cron.schedule('10 8 * * *', () => {
  console.log('⏰ Cron refresh MASE...');
  refresh().catch(e => console.error('Cron error:', e.message));
}, { timezone: 'Europe/Rome' });

// ── AVVIO ─────────────────────────────────────────────────────────────────────
loadFromFile();

app.listen(PORT, async () => {
  console.log(`🚀 FuelRadar API → http://localhost:${PORT}`);
  if (stations.size === 0) {
    console.log('📦 Nessun dato in cache — scarico MASE...');
    try { await refresh(); }
    catch (e) { console.error('Init refresh error:', e.message); }
  } else {
    console.log(`📊 ${stations.size} stazioni già in cache (aggiornate: ${lastUpdate})`);
  }
});
