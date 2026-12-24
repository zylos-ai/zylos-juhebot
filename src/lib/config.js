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
    throw error;
  }
}
