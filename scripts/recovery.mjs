import { makeBackup, restoreBackup } from '../src/recovery.js';

const [action, source, dest] = process.argv.slice(2);
if (!['backup', 'restore'].includes(action) || !source || !dest)
  throw new Error('Usage: node scripts/recovery.mjs backup|restore SOURCE NEW_DIRECTORY');
const result = (action === 'backup' ? makeBackup : restoreBackup)(source, dest);
console.log(JSON.stringify(result));
