import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const zylosDir = process.env.ZYLOS_DIR || path.join(os.homedir(), 'zylos');
export const DATA_DIR = path.join(zylosDir, 'components', 'juhebot');
export const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
export const DEFAULT_CONFIG = {
  enabled: true,
  requireSignature: true,
  journalRetentionDays: 7,
};

export function readConfig(file = CONFIG_PATH) {
  try {
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
      throw new Error('Config must contain a JSON object');
    }
    return { ...DEFAULT_CONFIG, ...stored };
  } catch (error) {
    if (error.code === 'ENOENT') return { ...DEFAULT_CONFIG };
    if (error instanceof SyntaxError) throw new Error('Juhebot config.json is not valid JSON');
    throw error;
  }
}

export function resolvePublicBaseUrl(config, coreFile = path.join(zylosDir, '.zylos', 'config.json')) {
  let candidate = config.publicBaseUrl;
  if (candidate == null) {
    try {
      const core = JSON.parse(fs.readFileSync(coreFile, 'utf8'));
      candidate = core.public_url;
      if (candidate == null && typeof core.domain === 'string' &&
          /^[a-z0-9.-]+$/i.test(core.domain)) {
        const protocol = core.port == null ? core.protocol ?? 'https' : 'http';
        candidate = protocol + '://' + core.domain;
      }
    } catch {
      return undefined;
    }
  }
  if (typeof candidate !== 'string' || !/^https:\/\/[^/\s?#\\]+\/?$/i.test(candidate)) return undefined;
  const url = URL.canParse(candidate) ? new URL(candidate) : null;
  if (url && !url.username && !url.password) return url.origin;
}
