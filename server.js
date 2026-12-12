import express from 'express';
import QRCode from 'qrcode';
import { createClient } from '@supabase/supabase-js';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
// URL pública que vai dentro do QR (ex.: https://qr.seudominio.com)
const BASE_URL = (
  process.env.BASE_URL ||
  (process.env.VERCEL_PROJECT_PRODUCTION_URL && `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`) ||
  `http://localhost:${PORT}`
).replace(/\/$/, '');
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;

for (const name of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'ADMIN_TOKEN']) {
  if (!process.env[name]) throw new Error(`Variável de ambiente ${name} não definida`);
}

const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});
const TABLE = 'qr_links';

// ---------- helpers ----------
const SLUG_RE = /^[a-zA-Z0-9_-]{3,40}$/;
const newSlug = () => randomBytes(5).toString('base64url').slice(0, 6);

function validUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

const shortUrl = (slug) => `${BASE_URL}/r/${slug}`;
const view = (row) => ({
  slug: row.slug,
  url: row.url,
  name: row.name,
  clicks: row.clicks,
  createdAt: row.created_at,
  lastAccess: row.last_access,
  shortUrl: shortUrl(row.slug),
  qrPng: `${BASE_URL}/api/links/${row.slug}/qr.png`,
  qrSvg: `${BASE_URL}/api/links/${row.slug}/qr.svg`,
});

function fail(error) {
  console.error(error);
  return Object.assign(new Error('Erro no banco de dados'), { status: 500 });
}

async function exists(slug) {
  const { count, error } = await db.from(TABLE).select('slug', { count: 'exact', head: true }).eq('slug', slug);
  if (error) throw fail(error);
  return count > 0;
}

// ---------- auth do painel ----------
const sha = (s) => createHash('sha256').update(s).digest();

function requireAdmin(req, res, next) {
  const token = (req.get('authorization') || '').replace(/^Bearer /, '');
  if (!timingSafeEqual(sha(token), sha(ADMIN_TOKEN))) return res.status(401).json({ error: 'Senha inválida' });
  next();
}

// ---------- app ----------
const app = express();
app.use(express.json());
app.use(express.static(join(__dirname, 'public')));
// Na Vercel o public/ é servido pela CDN só em /index.html; a raiz cai aqui
app.get('/', (req, res) => res.redirect('/index.html'));

// Redirecionamento (é isso que o QR code abre)
app.get('/r/:slug', async (req, res) => {
  const { data: url, error } = await db.rpc('qr_hit', { p_slug: req.params.slug });
  if (error) throw fail(error);
  if (!url) return res.status(404).send('QR code não encontrado');
  res.set('Cache-Control', 'no-store');
  res.redirect(302, url);
});

// Imagem do QR code: ?size=400&dark=000000&light=ffffff
function qrOptions(query) {
  const hex = (v, d) => (/^[0-9a-fA-F]{6}$/.test(v || '') ? `#${v}` : d);
  return {
    width: Math.min(Math.max(Number(query.size) || 400, 100), 2000),
    margin: 2,
    errorCorrectionLevel: 'M',
    color: { dark: hex(query.dark, '#000000'), light: hex(query.light, '#ffffff') },
  };
}

app.get('/api/links/:slug/qr.png', async (req, res) => {
  if (!(await exists(req.params.slug))) return res.status(404).end();
  const buf = await QRCode.toBuffer(shortUrl(req.params.slug), qrOptions(req.query));
  res.type('png');
  if (req.query.download) res.attachment(`qrcode-${req.params.slug}.png`);
  res.send(buf);
});

app.get('/api/links/:slug/qr.svg', async (req, res) => {
  if (!(await exists(req.params.slug))) return res.status(404).end();
  const svg = await QRCode.toString(shortUrl(req.params.slug), { ...qrOptions(req.query), type: 'svg' });
  res.type('svg');
  if (req.query.download) res.attachment(`qrcode-${req.params.slug}.svg`);
  res.send(svg);
});

// Daqui pra baixo, só com a senha do painel
app.use('/api/links', requireAdmin);

// Listar
app.get('/api/links', async (req, res) => {
  const { data, error } = await db.from(TABLE).select('*').order('created_at', { ascending: false });
  if (error) throw fail(error);
  res.json(data.map(view));
});

// Criar
app.post('/api/links', async (req, res) => {
  const { url, slug: customSlug, name } = req.body || {};
  if (!validUrl(url)) return res.status(400).json({ error: 'URL inválida (use http:// ou https://)' });

  const custom = customSlug?.trim();
  if (custom && !SLUG_RE.test(custom)) {
    return res.status(400).json({ error: 'Slug deve ter 3-40 caracteres: letras, números, - ou _' });
  }

  // slug aleatório: tenta de novo se colidir
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = { slug: custom || newSlug(), url, name: name?.trim() || '' };
    const { data, error } = await db.from(TABLE).insert(row).select().single();
    if (!error) return res.status(201).json(view(data));
    if (error.code !== '23505') throw fail(error);
    if (custom) return res.status(409).json({ error: 'Esse slug já existe' });
  }
  throw fail(new Error('Não foi possível gerar um slug único'));
});

// Detalhes
app.get('/api/links/:slug', async (req, res) => {
  const { data, error } = await db.from(TABLE).select('*').eq('slug', req.params.slug).maybeSingle();
  if (error) throw fail(error);
  if (!data) return res.status(404).json({ error: 'Não encontrado' });
  res.json(view(data));
});

// Trocar o destino (o QR impresso continua valendo)
app.patch('/api/links/:slug', async (req, res) => {
  const { url, name } = req.body || {};
  const changes = {};
  if (url !== undefined) {
    if (!validUrl(url)) return res.status(400).json({ error: 'URL inválida' });
    changes.url = url;
  }
  if (name !== undefined) changes.name = String(name).trim();

  const { data, error } = await db.from(TABLE).update(changes).eq('slug', req.params.slug).select().maybeSingle();
  if (error) throw fail(error);
  if (!data) return res.status(404).json({ error: 'Não encontrado' });
  res.json(view(data));
});

// Apagar
app.delete('/api/links/:slug', async (req, res) => {
  const { data, error } = await db.from(TABLE).delete().eq('slug', req.params.slug).select('slug');
  if (error) throw fail(error);
  if (!data.length) return res.status(404).json({ error: 'Não encontrado' });
  res.status(204).end();
});

app.use((err, req, res, next) => {
  if (!err.status) console.error(err);
  res.status(err.status || 500).json({ error: err.status ? err.message : 'Erro interno' });
});

// Na Vercel o app é exportado; localmente sobe o servidor
if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`QR service rodando em http://localhost:${PORT}`);
    console.log(`QR codes vão apontar para ${BASE_URL}/r/<slug>`);
  });
}

export default app;
