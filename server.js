const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const PORT = process.env.PORT || 3050;
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

[UPLOADS_DIR, DATA_DIR].forEach((dir) => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

function loadDB() {
  try {
    if (fs.existsSync(DB_FILE)) return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch (err) {
    console.error('Error leyendo db.json:', err);
  }
  return { media: [], devices: [] };
}

function saveDB(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2), 'utf8');
}

let db = loadDB();

function normalizeIp(rawIp) {
  if (!rawIp) return '127.0.0.1';
  let ip = String(rawIp).split(',')[0].trim();
  if (ip.startsWith('::ffff:')) ip = ip.replace('::ffff:', '');
  if (ip === '::1') ip = '127.0.0.1';
  return ip;
}

const storage = multer.diskStorage({
  destination: (_, __, cb) => cb(null, UPLOADS_DIR),
  filename: (_, file, cb) => {
    const cleanName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${Date.now()}-${cleanName}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 2 * 1024 * 1024 * 1024 }
});

app.use(express.json());
app.use('/uploads', express.static(UPLOADS_DIR, { maxAge: '1d', acceptRanges: true }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (_, res) => res.redirect('/admin'));
app.get('/admin', (_, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/tv', (_, res) => res.sendFile(path.join(__dirname, 'public', 'tv.html')));

const activeTvSockets = new Map();

function getOnlineStats() {
  const counts = {};
  for (const ip of activeTvSockets.values()) {
    counts[ip] = (counts[ip] || 0) + 1;
  }
  return counts;
}

function buildTvPayload(ip) {
  const device = db.devices.find((d) => d.ip === ip) || null;
  const mediaItem = device && device.mediaId
    ? db.media.find((m) => m.id === device.mediaId) || null
    : null;
  return { ip, device, mediaItem };
}

function notifyAll() {
  const onlineIps = getOnlineStats();
  io.to('admins').emit('admin_state', { media: db.media, devices: db.devices, onlineIps });
  for (const [socketId, ip] of activeTvSockets.entries()) {
    io.to(socketId).emit('tv_state', buildTvPayload(ip));
  }
}

app.get('/api/state', (_, res) => {
  res.json({ media: db.media, devices: db.devices, onlineIps: getOnlineStats() });
});

// Subir archivo físico desde la PC
app.post('/api/media', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No se recibio archivo' });
  const isVideo = req.file.mimetype.startsWith('video/');
  const isImage = req.file.mimetype.startsWith('image/');
  if (!isVideo && !isImage) {
    fs.unlink(req.file.path, () => {});
    return res.status(400).json({ error: 'Formato no permitido.' });
  }

  const defaultName = req.file.originalname.replace(/\.[^/.]+$/, '');
  const item = {
    id: `m_${Date.now()}`,
    name: String(req.body.title || '').trim() || defaultName,
    filename: req.file.filename,
    url: `/uploads/${req.file.filename}`,
    type: isVideo ? 'video' : 'image',
    size: req.file.size,
    isRemote: false,
    createdAt: new Date().toISOString()
  };

  db.media.unshift(item);
  saveDB(db);
  notifyAll();
  res.json(item);
});

// Agregar video o imagen por URL externa
app.post('/api/media/url', (req, res) => {
  const url = String(req.body.url || '').trim();
  const name = String(req.body.name || '').trim() || 'Contenido por URL';
  const type = req.body.type === 'image' ? 'image' : 'video';

  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    return res.status(400).json({ error: 'URL invalida' });
  }

  const item = {
    id: `m_${Date.now()}`,
    name,
    filename: null,
    url,
    type,
    size: 0,
    isRemote: true,
    createdAt: new Date().toISOString()
  };

  db.media.unshift(item);
  saveDB(db);
  notifyAll();
  res.json(item);
});

app.delete('/api/media/:id', (req, res) => {
  const idx = db.media.findIndex((m) => m.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Archivo no encontrado' });

  const [removed] = db.media.splice(idx, 1);
  if (removed.filename) {
    fs.unlink(path.join(UPLOADS_DIR, removed.filename), () => {});
  }
  db.devices.forEach((d) => { if (d.mediaId === removed.id) d.mediaId = null; });

  saveDB(db);
  notifyAll();
  res.json({ ok: true });
});

app.post('/api/devices', (req, res) => {
  const name = String(req.body.name || '').trim();
  const ip = normalizeIp(req.body.ip);
  if (!name || !ip) return res.status(400).json({ error: 'Nombre e IP requeridos' });

  const existing = db.devices.find((d) => d.ip === ip);
  if (existing) {
    existing.name = name;
  } else {
    db.devices.push({
      id: `tv_${Date.now()}`,
      name,
      ip,
      mediaId: req.body.mediaId || null,
      fitMode: 'cover'
    });
  }

  saveDB(db);
  notifyAll();
  res.json({ ok: true });
});

app.put('/api/devices/:id/assign', (req, res) => {
  const device = db.devices.find((d) => d.id === req.params.id);
  if (!device) return res.status(404).json({ error: 'TV no encontrada' });
  device.mediaId = req.body.mediaId || null;
  saveDB(db);
  notifyAll();
  res.json({ ok: true });
});

app.put('/api/devices/:id/fit', (req, res) => {
  const device = db.devices.find((d) => d.id === req.params.id);
  if (!device) return res.status(404).json({ error: 'TV no encontrada' });
  device.fitMode = req.body.fitMode === 'contain' ? 'contain' : 'cover';
  saveDB(db);
  notifyAll();
  res.json({ ok: true });
});

app.post('/api/devices/broadcast', (req, res) => {
  const mediaId = req.body.mediaId || null;
  db.devices.forEach((d) => { d.mediaId = mediaId; });
  saveDB(db);
  notifyAll();
  res.json({ ok: true });
});

app.delete('/api/devices/:id', (req, res) => {
  db.devices = db.devices.filter((d) => d.id !== req.params.id);
  saveDB(db);
  notifyAll();
  res.json({ ok: true });
});

io.on('connection', (socket) => {
  const role = socket.handshake.query.role || 'tv';
  if (role === 'admin') {
    socket.join('admins');
    socket.emit('admin_state', { media: db.media, devices: db.devices, onlineIps: getOnlineStats() });
    return;
  }

  const manualIp = socket.handshake.query.ip;
  const detectedIp = normalizeIp(
    manualIp || socket.handshake.headers['x-forwarded-for'] || socket.handshake.address
  );

  activeTvSockets.set(socket.id, detectedIp);
  socket.emit('tv_state', buildTvPayload(detectedIp));
  io.to('admins').emit('admin_state', { media: db.media, devices: db.devices, onlineIps: getOnlineStats() });

  socket.on('disconnect', () => {
    activeTvSockets.delete(socket.id);
    io.to('admins').emit('admin_state', { media: db.media, devices: db.devices, onlineIps: getOnlineStats() });
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`StreamLoop TV activo en puerto ${PORT}`);
});