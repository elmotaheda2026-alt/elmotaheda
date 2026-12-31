import { Router } from 'express';
import os from 'os';
import { config, getSavedConfig, saveAppConfig } from '../config.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { sendRouteError } from '../utils.js';

function isLoopbackRequest(req: any): boolean {
  const ip = String(req.ip || req.socket?.remoteAddress || '');
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function sanitizeConfigForResponse(cfg: any): any {
  if (!cfg || typeof cfg !== 'object') return cfg;
  const { jwtSecret: _j, dbPassword: _p, password: _pw, ...safe } = cfg;
  if (safe.db && typeof safe.db === 'object') {
    const { password: _dbPw, ...safeDb } = safe.db;
    safe.db = safeDb;
  }
  return safe;
}

const router = Router();

function getNetworkAddresses(): { primary: string; all: string[] } {
  const interfaces = os.networkInterfaces();
  const addresses: string[] = [];
  let best = '';

  for (const name of Object.keys(interfaces)) {
    const isVirtual = /vEthernet|VirtualBox|VMware|Loopback|Hyper-V|WSL|Tailscale|ZeroTier|Docker/i.test(name);
    const netList = interfaces[name] || [];
    for (const net of netList) {
      if (net.family === 'IPv4' && !net.internal) {
        addresses.push(net.address);
        const isLan = /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(net.address);
        if (!isVirtual && isLan && (!best || /vEthernet|VirtualBox|VMware|Loopback|Hyper-V|WSL|Tailscale|ZeroTier|Docker/i.test(best))) {
          best = net.address;
        } else if (!best) {
          best = net.address;
        }
      }
    }
  }

  return {
    primary: best || '127.0.0.1',
    all: addresses.length ? addresses : ['127.0.0.1'],
  };
}

function readConfig(): any {
  return getSavedConfig();
}

function writeConfig(data: any): void {
  saveAppConfig(data);
}

// GET /network-info (or /system/network-info, /api/system/network-info)
router.get('/network-info', (req, res) => {
  try {
    const net = getNetworkAddresses();
    const saved = readConfig();
    const isServer = saved?.mode !== 'client';
    const isLoopback = isLoopbackRequest(req);

    res.json({
      ok: true,
      mode: isLoopback ? (isServer ? 'server' : 'client') : 'client',
      serverMode: isServer ? 'server' : 'client',
      isLoopback,
      localIp: net.primary,
      allIps: net.all,
      hostname: os.hostname(),
      backendPort: config.port,
      frontendUrl: `http://${net.primary}:${config.port}`,
      apiUrl: `http://${net.primary}:${config.port}`,
      ...(isLoopback
        ? {
            dbConfig: sanitizeConfigForResponse(saved) || {
              mode: 'server',
              db: {
                host: '127.0.0.1',
                port: config.sql.port,
                database: config.sql.database,
              },
            },
          }
        : {}),
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'تعذر معالجة طلب إعدادات النظام.');
  }
});

// GET /db-config (Protected: requires authenticated settings:manage permission)
router.get('/db-config', requireAuth, requirePermission('settings:manage'), (_req, res) => {
  try {
    const saved = readConfig();
    res.json({ ok: true, config: sanitizeConfigForResponse(saved) });
  } catch (err: any) {
    return sendRouteError(res, err, 'تعذر معالجة طلب إعدادات النظام.');
  }
});

// POST /db-config (Protected: strictly loopback-only so remote clients can never overwrite the main server's config)
router.post('/db-config', (req, res, next) => {
  if (!isLoopbackRequest(req)) {
    return res.status(403).json({
      ok: false,
      error: 'تعديل إعدادات اتصال السيرفر مسموح فقط من الجهاز المحلي نفسه وليس عبر الشبكة.',
    });
  }
  const current = readConfig();
  if (!current?.mode) {
    return next();
  }
  return requireAuth(req as any, res, () => requirePermission('settings:manage')(req as any, res, next));
}, (req, res) => {
  try {
    const { host, port, database, mode } = req.body;
    const isServerMode = mode === 'server';
    const resolvedHost = isServerMode ? '127.0.0.1' : (host || '127.0.0.1');
    const current = readConfig() || {};
    const resolvedDbPort = Number(port) || Number(current.db?.port || current.dbPort || 1433);
    const resolvedApiPort = Number(current.port) && Number(current.port) !== 1433 ? Number(current.port) : 4000;
    const updated = {
      ...current,
      mode: isServerMode ? 'server' : 'client',
      host: resolvedHost,
      port: resolvedApiPort,
      dbPort: resolvedDbPort,
      database: database || current.database || 'AlMuttahida_New',
      db: {
        host: resolvedHost,
        port: resolvedDbPort,
        database: database || current.database || 'AlMuttahida_New',
      },
      updatedAt: new Date().toISOString(),
    };
    writeConfig(updated);
    res.json({ ok: true, message: 'Configuration saved successfully', config: sanitizeConfigForResponse(updated) });
  } catch (err: any) {
    return sendRouteError(res, err, 'تعذر معالجة طلب إعدادات النظام.');
  }
});

export default router;
