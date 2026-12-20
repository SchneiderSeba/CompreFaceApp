import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const folderPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'TempImage');
const intervalMs = 5 * 60 * 1000;

export async function cleanTempFolder() {
  let removed = 0;
  let failures = 0;
  let entries;
  try {
    entries = await fs.readdir(folderPath, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn(JSON.stringify({ code: 'TEMP_CLEANUP_UNAVAILABLE' }));
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    try {
      const file = path.join(folderPath, entry.name);
      const stats = await fs.lstat(file);
      if (stats.isFile() && Date.now() - stats.mtimeMs > intervalMs) {
        await fs.unlink(file);
        removed++;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') failures++;
    }
  }
  if (removed || failures) console.info(JSON.stringify({ code: 'TEMP_CLEANUP_SUMMARY', removed, failures }));
}

setInterval(cleanTempFolder, intervalMs).unref();
