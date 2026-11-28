import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function relativeInput(value) {
  if (typeof value !== 'string' || !value || path.posix.isAbsolute(value) ||
      path.win32.isAbsolute(value) || /[\\\0]/.test(value) ||
      value.split('/').some(part => part === '..' || part.toLowerCase() === '.git')) {
    throw new Error('Migration inputs must be relative paths inside the checkout.');
  }
  return path.posix.normalize(value).replace(/\/$/, '') || '.';
}

function localFiles(root) {
  return {
    root,
    entries(dir) {
      return new Map(fs.readdirSync(dir, { withFileTypes: true }).map(entry => [
        entry.name, { kind: entry.isDirectory() ? 'tree' : entry.isFile() ? 'blob' : 'other', ref: path.join(dir, entry.name) },
      ]));
    },
    copy(ref, destination) {
      fs.copyFileSync(ref, destination, fs.constants.COPYFILE_EXCL);
    },
  };
}

// Do not inherit PR-supplied config, replacement objects, hooks, executable
// search directories, or external protocols when reading the checkout.
function gitProcess(workspace, cwd, args, { env, stdout = 'pipe' } = {}) {
  const trustedPath = process.env.PATH.split(path.delimiter).filter(dir => {
    if (!path.isAbsolute(dir)) return false;
    try {
      const rel = path.relative(workspace, fs.realpathSync(dir));
      return path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep);
    } catch {
      return false;
    }
  }).join(path.delimiter);
  return spawnSync('git', ['--no-replace-objects', '--literal-pathspecs',
    '-c', 'safe.directory=' + cwd, '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env: { PATH: trustedPath, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', ...env },
    stdio: ['ignore', stdout, 'pipe'], maxBuffer: 32 * 1024 * 1024,
  });
}

function gitFiles(workspace, cwd, sha) {
  return {
    root: sha + '^{tree}',
    entries(tree) {
      const result = gitProcess(workspace, cwd, ['ls-tree', '-z', tree]);
      if (result.status !== 0) throw new Error('Could not read the exact pull request tree.');
      const entries = new Map();
      for (const record of result.stdout.toString().split('\0').filter(Boolean)) {
        const tab = record.indexOf('\t');
        const [mode, , ref] = record.slice(0, tab).split(' ');
        const kind = mode === '040000' ? 'tree' : ['100644', '100755'].includes(mode) ? 'blob' : 'other';
        entries.set(record.slice(tab + 1), { kind, ref });
      }
      return entries;
    },
    copy(ref, destination) {
      const fd = fs.openSync(destination, 'wx');
      try {
        if (gitProcess(workspace, cwd, ['cat-file', 'blob', ref], { stdout: fd }).status !== 0) {
          throw new Error('Could not read a migration or configuration blob from the pull request.');
        }
      } finally {
        fs.closeSync(fd);
      }
    },
  };
}

function copyInputs(source, project, migrations, stage) {
  const directories = new Map();
  const files = new Map();
  function entriesAt(dir, optional = false) {
    let ref = source.root;
    for (const part of dir === '.' ? [] : dir.split('/')) {
      if (!directories.has(ref)) directories.set(ref, source.entries(ref));
      const entry = directories.get(ref).get(part);
      if (!entry && optional) return null;
      if (entry?.kind !== 'tree') throw new Error('Expected a regular directory in the checkout: ' + dir);
      ref = entry.ref;
    }
    if (!directories.has(ref)) directories.set(ref, source.entries(ref));
    return directories.get(ref);
  }

  function copy(entry, file, destination) {
    if (entry.kind !== 'blob') throw new Error('Expected a regular file in the checkout: ' + file);
    const target = path.join(stage, destination);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    source.copy(entry.ref, target);
  }

  const dir = path.posix.join(project, migrations);
  for (const [name, entry] of entriesAt(dir)) {
    if (!name.endsWith('.sql')) continue;
    const destination = 'supabase/migrations/' + name;
    const file = path.posix.join(dir, name);
    copy(entry, file, destination);
    files.set(destination, file);
  }
  if (!files.size) throw new Error('No SQL migration files in ' + dir + '.');
  for (const config of ['rattlecheck.config.json', 'supabase/config.toml']) {
    const file = path.posix.join(project, config);
    const entry = entriesAt(path.posix.dirname(file), true)?.get(path.posix.basename(file));
    if (entry) copy(entry, file, config);
  }
  return files;
}

function fetchHead(workspace, bare, pr, repo, serverUrl, token) {
  const server = new URL(serverUrl);
  if (server.protocol !== 'https:' || server.username || server.password || server.search || server.hash ||
      [repo.owner, repo.repo].some(part => !/^[\w.-]+$/.test(part) || part === '.' || part === '..') ||
      !Number.isSafeInteger(pr.number) || pr.number < 1) throw new Error('Invalid pull request source.');
  const remote = server.href.replace(/\/$/, '') + '/' + repo.owner + '/' + repo.repo + '.git';
  if (gitProcess(workspace, bare, ['init', '--bare', '--quiet', '.']).status !== 0) {
    throw new Error('Could not create a temporary Git object store.');
  }
  const env = { GIT_ALLOW_PROTOCOL: 'https' };
  if (token) {
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'http.' + remote + '.extraheader';
    env.GIT_CONFIG_VALUE_0 = 'Authorization: Basic ' + Buffer.from('x-access-token:' + token).toString('base64');
  }
  const fetch = gitProcess(workspace, bare, ['-c', 'http.followRedirects=false', 'fetch', '--quiet',
    '--no-tags', '--no-recurse-submodules', '--depth=1', remote, 'refs/pull/' + pr.number + '/head'], { env });
  if (fetch.status !== 0) throw new Error('Could not fetch the pull request head. Check out the PR head SHA before running RattleCheck.');
  const fetched = gitProcess(workspace, bare, ['rev-parse', '--verify', 'FETCH_HEAD']);
  if (fetched.status !== 0 || fetched.stdout.toString().trim() !== pr.head.sha) {
    throw new Error('The pull request head changed. Rerun the check for the current revision.');
  }
}

export async function stageMigrations({ workspace, workingDirectory, migrationsPath, stage, pr, repo, serverUrl, token }) {
  const project = relativeInput(workingDirectory);
  const migrations = relativeInput(migrationsPath);
  const root = fs.realpathSync(workspace);
  fs.mkdirSync(stage, { recursive: true });
  if (!fs.lstatSync(stage).isDirectory() || fs.readdirSync(stage).length) throw new Error('Expected an empty staging directory.');
  if (!pr) return copyInputs(localFiles(root), project, migrations, stage);
  const sha = pr.head?.sha;
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('Missing or invalid pull request head SHA.');
  if (gitProcess(root, root, ['cat-file', '-e', sha + '^{tree}']).status === 0) {
    return copyInputs(gitFiles(root, root, sha), project, migrations, stage);
  }
  const bare = fs.mkdtempSync(path.join(path.dirname(stage), 'pr-objects-'));
  try {
    fetchHead(root, bare, pr, repo, serverUrl, token);
    return copyInputs(gitFiles(root, bare, sha), project, migrations, stage);
  } finally {
    fs.rmSync(bare, { recursive: true, force: true });
  }
}
