import { getExecOutput } from '@actions/exec';
import { accessSync, constants, realpathSync } from 'node:fs';
import path from 'node:path';
import { parseReport } from './feedback.mjs';

function isOutside(root, directory) {
  const relative = path.relative(root, directory);
  return relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
}

function executable(name, directories) {
  for (const directory of directories) {
    const file = path.join(directory, name);
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch { /* Try the next runner directory. */ }
  }
  throw new Error('Runner executable missing: ' + name);
}

async function invoke(binary, args, options) {
  // @actions/exec tokenizes its first argument, even for an absolute path.
  return getExecOutput('"' + binary + '"', args, { ...options, silent: true, ignoreReturnCode: true });
}

export async function scanLatest(workspace, temp, stage) {
  const directories = (process.env.PATH || '').split(path.delimiter).filter(path.isAbsolute)
    .map(directory => { try { return realpathSync(directory); } catch { return null; } })
    .filter(directory => directory && isOutside(workspace, directory));
  const env = { HOME: temp, PATH: directories.join(path.delimiter), CI: 'true' };
  const options = { cwd: temp, env };
  const packed = await invoke(executable('npm', directories), ['pack', 'rattlecheck@latest', '--json',
    '--registry=https://registry.npmjs.org/', '--ignore-scripts', '--userconfig', path.join(temp, 'npmrc'),
    '--globalconfig', path.join(temp, 'global-npmrc'), '--cache', path.join(temp, 'cache')], options);
  if (packed.exitCode) throw new Error('Could not fetch rattlecheck@latest from the public npm registry.');
  const [pkg] = JSON.parse(packed.stdout);
  if (pkg?.name !== 'rattlecheck' || !/^rattlecheck-[\w.+-]+\.tgz$/.test(pkg.filename)) {
    throw new Error('Unexpected npm package metadata.');
  }
  const unpacked = await invoke(executable('tar', directories), ['-xzf', pkg.filename], options);
  if (unpacked.exitCode) throw new Error('Could not extract the published scanner.');
  const result = await invoke(process.execPath, [path.join(temp, 'package/bin/rattlecheck.js'), stage, '--json'], options);
  if (![0, 1, 3].includes(result.exitCode)) throw new Error('RattleCheck could not scan the migrations (exit ' + result.exitCode + ').');
  const report = parseReport(result.stdout);
  if (result.exitCode === 3) report.coverageOK = false;
  return report;
}
