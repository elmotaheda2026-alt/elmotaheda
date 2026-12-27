import dotenv from 'dotenv';
import path from 'path';
import os from 'os';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const currentDir =
  typeof __dirname !== 'undefined'
    ? __dirname
    : path.dirname(fileURLToPath(import.meta.url));

// Load .env relative to this source/dist root first, then fallback to cwd
dotenv.config({ path: path.resolve(currentDir, '../.env') });
dotenv.config();

/**
 * Returns the base directory for Al-Muttahida ERP settings in %PROGRAMDATA%
 * (fallback to %APPDATA% if PROGRAMDATA is not available).
 */
export function getConfigDir(): string {
  const programData = process.env.PROGRAMDATA || 'C:\\ProgramData';
  return path.join(programData, 'Al-Muttahida ERP');
}

/**
 * Returns the full path to config.json.
 */
export function getConfigFilePath(): string {
  return path.join(getConfigDir(), 'config.json');
}

/**
 * Reads and parses the saved configuration.
 * Checks %PROGRAMDATA% first, then falls back to %APPDATA% for backwards compatibility.
 */
export function getSavedConfig(): any {
  try {
    const primaryPath = getConfigFilePath();
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const userPath = path.join(appData, 'Al-Muttahida ERP', 'config.json');
    const hasPrimary = fs.existsSync(primaryPath);
    const hasUser = fs.existsSync(userPath);

    let chosenPath: string | null = null;
    if (hasPrimary && hasUser) {
      const pMtime = fs.statSync(primaryPath).mtimeMs;
      const uMtime = fs.statSync(userPath).mtimeMs;
      chosenPath = uMtime >= pMtime ? userPath : primaryPath;
    } else if (hasUser) {
      chosenPath = userPath;
    } else if (hasPrimary) {
      chosenPath = primaryPath;
    }

    if (chosenPath) {
      const raw = fs.readFileSync(chosenPath, 'utf8').replace(/^\uFEFF/, '');
      return JSON.parse(raw);
    }
  } catch (err) {
    // Ignore read errors
  }
  return null;
}

/**
 * Safely saves/merges configuration in %APPDATA% (always user-writable)
 * and best-effort mirrors to %PROGRAMDATA%\Al-Muttahida ERP\config.json.
 */
export function saveAppConfig(newConfig: Record<string, any>): void {
  const current = getSavedConfig() || {};
  const merged = { ...current, ...newConfig };
  const serialized = JSON.stringify(merged, null, 2);

  let savedAnywhere = false;
  try {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const userDir = path.join(appData, 'Al-Muttahida ERP');
    if (!fs.existsSync(userDir)) {
      fs.mkdirSync(userDir, { recursive: true });
    }
    fs.writeFileSync(path.join(userDir, 'config.json'), serialized, 'utf8');
    savedAnywhere = true;
  } catch (err) {
    console.warn('Could not save configuration to AppData:', err);
  }

  try {
    const dir = getConfigDir();
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(getConfigFilePath(), serialized, 'utf8');
    savedAnywhere = true;
  } catch (err) {
    console.warn('Could not save configuration to ProgramData:', err);
  }

  if (!savedAnywhere) {
    throw new Error('تعذر حفظ ملف الإعدادات في كلا المسارين (AppData و ProgramData).');
  }
}

const saved = getSavedConfig();

function resolveJwtSecret(): string {
  if (process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length >= 16) {
    return process.env.JWT_SECRET.trim();
  }
  if (saved?.jwtSecret && typeof saved.jwtSecret === 'string' && saved.jwtSecret.length >= 32) {
    return saved.jwtSecret;
  }
  const generated = crypto.randomBytes(64).toString('hex');
  saveAppConfig({ jwtSecret: generated });
  return generated;
}

function resolveDbPassword(): string {
  const fromEnv = process.env.DB_PASSWORD?.trim();
  if (fromEnv) return fromEnv;
  const fromSaved = typeof saved?.dbPassword === 'string' ? saved.dbPassword.trim() : '';
  if (fromSaved) return fromSaved;
  throw new Error(
    'Missing database password: set DB_PASSWORD in .env / environment variables or configure dbPassword in config.json.',
  );
}

const explicitDbPort = process.env.DB_PORT ? Number(process.env.DB_PORT) : null;

export const config = {
  port: Number(process.env.PORT || saved?.port || 4000),
  jwtSecret: resolveJwtSecret(),
  sql: {
    server:
      process.env.DB_HOST?.trim() ||
      saved?.lastSuccessfulServer ||
      (saved?.mode === 'client' ? (saved?.host || saved?.db?.host || '127.0.0.1') : '127.0.0.1'),
    port: Number(
      (explicitDbPort && Number.isFinite(explicitDbPort) ? explicitDbPort : null) ||
        (saved?.dbPort && Number(saved.dbPort) !== 4000 ? saved.dbPort : null) ||
        saved?.db?.port ||
        1433
    ),
    user: process.env.DB_USER?.trim() || saved?.dbUser || 'alm_app',
    password: resolveDbPassword(),
    database: process.env.DB_NAME?.trim() || saved?.database || saved?.db?.database || 'AlMuttahida_New',
    options: {
      encrypt: (process.env.DB_ENCRYPT || 'false').toLowerCase() === 'true',
      trustServerCertificate: (process.env.DB_TRUST_CERT || 'true').toLowerCase() === 'true',
      ...(saved?.instanceName ? { instanceName: saved.instanceName } : {}),
    },
    pool: {
      max: 50,
      min: 10,
      idleTimeoutMillis: 30000,
      acquireTimeoutMillis: 15000,
    },
    connectionTimeout: 15000,
    requestTimeout: 30000,
    connectionOptions: {
      keepAlive: true,
      keepAliveInitialDelay: 10000,
    },
  },
};
