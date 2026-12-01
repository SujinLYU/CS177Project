import { packager } from '@electron/packager';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { configForGooglePackage } from './google-owner-config.mjs';

const args = process.argv.slice(2);
const targetPlatform = args.find(v => v.startsWith('--platform='))?.split('=')[1] || process.platform;
const targetArch = args.find(v => v.startsWith('--arch='))?.split('=')[1] || process.arch;
if (args.some(v => !/^--(platform|arch)=/.test(v)) || !['darwin','win32','linux'].includes(targetPlatform) || !['x64','arm64','universal'].includes(targetArch) || (targetArch === 'universal' && targetPlatform !== 'darwin')) throw new Error('Use --platform=darwin|win32|linux --arch=x64|arm64|universal (universal is Mac only).');
if (targetPlatform === 'darwin' && process.platform !== 'darwin') throw new Error('Build and sign Mac packages on macOS.');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const googleConfig = await configForGooglePackage(root);
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const electronPkg = JSON.parse(await readFile(join(root, 'node_modules/electron/package.json'), 'utf8'));
const stage = await mkdtemp(join(tmpdir(), 'pip-desktop-package-'));
const buildStage = await mkdtemp(join(tmpdir(), 'pip-desktop-build-'));
try {
  // A positive allowlist prevents .env, personal recordings, test artifacts,
  // Git history and the local dependency tree from entering the distribution.
  for (const directory of ['desktop', 'extension/lib', 'extension/assets', 'extension/icons']) {
    await mkdir(join(stage, dirname(directory)), { recursive: true });
    await cp(join(root, directory), join(stage, directory), { recursive: true, filter: (source) => !source.split(/[\\/]/).some((part) => part.startsWith('.') || part === 'node_modules') });
  }
  await cp(join(root, 'server.mjs'), join(stage, 'server.mjs'));
  // A Desktop app registration is part of the installed client. It is separate
  // from each user's OAuth tokens, which never enter the distributable.
  await writeFile(join(stage, 'desktop/google-config.json'), `${JSON.stringify(googleConfig, null, 2)}\n`, { mode: 0o600 });
  await writeFile(join(stage, 'package.json'), JSON.stringify({ name: 'pip-desktop', productName: 'Pip', version: pkg.version, private: true, type: 'module', main: 'desktop/main.cjs' }, null, 2));
  const outputs = await packager({
    dir: stage,
    out: buildStage,
    tmpdir: join(buildStage, "work"),
    name: 'Pip',
    executableName: 'Pip',
    platform: targetPlatform,
    arch: targetArch,
    electronVersion: electronPkg.version,
    appBundleId: 'com.pip.meeting-companion',
    appCategoryType: 'public.app-category.productivity',
    overwrite: true,
    asar: true,
    prune: false,
    extendInfo: {
      NSMicrophoneUsageDescription: 'Pip records your microphone only when you start a meeting, so it can transcribe your words.',
      NSAudioCaptureUsageDescription: 'Pip captures meeting sound from your computer only when you choose microphone + system audio and start recording.',
      NSScreenCaptureUsageDescription: 'Pip requests a display source to capture meeting audio. Screen images are never saved or uploaded.',
    },
  });
  for (const output of outputs) {
    const destination = join(root, 'dist', `Pip-${targetPlatform}-${targetArch}`);
    if (targetPlatform === 'darwin') {
      const application = join(output, 'Pip.app');
      const signing = spawnSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', application], { encoding: 'utf8' });
      if (signing.status !== 0) throw new Error(`Local ad-hoc signing failed: ${signing.stderr}`);
    }
    // Replace generated artifacts only. Preserve unrelated files next to the app.
    await mkdir(destination, { recursive: true });
    for (const name of await readdir(output)) {
      if (name.startsWith('.')) continue;
      const target = join(destination, name);
      await rm(target, { recursive: true, force: true });
      await cp(join(output, name), target, { recursive: true, verbatimSymlinks: true });
    }
    if (targetPlatform === 'darwin') {
      const verification = spawnSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', join(destination, 'Pip.app')], { encoding: 'utf8' });
      if (verification.status !== 0) throw new Error(`Packaged app verification failed: ${verification.stderr}`);
    }
    console.log(`Pip desktop app: ${targetPlatform === 'darwin' ? join(destination, 'Pip.app') : destination}`);
  }
  console.log('AI credentials stay on the Pip backend. Sign in to Google in Setup & permissions after deploying the Google backend update.');
} finally { await Promise.all([rm(stage, { recursive: true, force: true }), rm(buildStage, { recursive: true, force: true })]); }
