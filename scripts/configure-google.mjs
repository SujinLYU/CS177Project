import { writeFile, rename, rm } from 'node:fs/promises';
import { readGoogleDesktopDownload, validClientId } from './google-owner-config.mjs';
const args = process.argv.slice(2);
try {
  if (args.length !== 2 || !['--client-id', '--client-file'].includes(args[0])) throw new Error('Use: npm run google:configure -- --client-file /path/to/downloaded-desktop-client.json');
  let clientId;
  if (args[0] === '--client-file') {
    const config = await readGoogleDesktopDownload(args[1]);
    clientId = config.clientId;
    const temporary = new URL(`../desktop/.google-client-${process.pid}.tmp`, import.meta.url);
    try {
      await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      await rename(temporary, new URL('../desktop/.google-client.json', import.meta.url));
    } finally { await rm(temporary, { force: true }); }
  } else {
    clientId = args[1].trim();
    if (!validClientId(clientId)) throw new Error('Enter a valid public Google Desktop app client ID.');
  }
  await writeFile(new URL('../desktop/google-config.json', import.meta.url), `${JSON.stringify({ clientId }, null, 2)}\n`, 'utf8');
  console.log(args[0] === '--client-file'
    ? 'Imported Google Desktop app registration. Local owner configuration is excluded from Git; no user tokens were imported. Rebuild Pip before sharing it.'
    : 'Saved the public Google Desktop app client ID. Import its Desktop app JSON before packaging.');
} catch (error) {
  console.error(error?.code === 'ENOENT' ? 'The selected Google configuration file was not found.' : error.message);
  process.exitCode = 1;
}
