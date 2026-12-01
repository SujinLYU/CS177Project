import { spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
const root = resolve(import.meta.dirname, '..');
if (process.platform !== 'darwin') throw new Error('Build this full release matrix on macOS so Mac applications can be signed.');
function run(cmd, args) { const result = spawnSync(cmd, args, { cwd: root, stdio: 'inherit' }); if (result.status !== 0) throw new Error(`${cmd} failed`); }
await mkdir(resolve(root, 'dist/releases'), { recursive: true });
for (const [platform, arch, name] of [
  ['darwin','universal','macOS-Universal'], ['win32','x64','Windows-x64'],
  ['win32','arm64','Windows-ARM64'], ['linux','x64','Linux-x64'], ['linux','arm64','Linux-ARM64'],
]) {
  run(process.execPath, ['scripts/package-desktop.mjs', `--platform=${platform}`, `--arch=${arch}`]);
  const source = `dist/Pip-${platform}-${arch}${platform === 'darwin' ? '/Pip.app' : ''}`;
  if (platform === 'linux') run('tar', ['-czf', `dist/releases/Pip-${name}.tar.gz`, '-C', 'dist', `Pip-${platform}-${arch}`]);
  else run('ditto', ['-c','-k','--sequesterRsrc','--keepParent', source, `dist/releases/Pip-${name}.zip`]);
}
