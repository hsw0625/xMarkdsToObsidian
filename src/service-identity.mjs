import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const projectRoot = resolve(fileURLToPath(new URL('../', import.meta.url)));
export const serviceLabel = 'com.xmarks-to-obsidian.' +
  createHash('sha256').update(projectRoot).digest('hex').slice(0, 8);

export async function isManagedService() {
  if (process.platform !== 'darwin' || process.ppid !== 1) return false;
  for (const domain of ['system', `gui/${process.getuid()}`]) {
    try {
      const { stdout } = await exec('/bin/launchctl', ['print', `${domain}/${serviceLabel}`], { timeout:3000 });
      if (Number(stdout.match(/^\s*pid = (\d+)$/m)?.[1]) === process.pid) return true;
    } catch {
      // The job can belong to the other domain or be running in a terminal.
    }
  }
  return false;
}
