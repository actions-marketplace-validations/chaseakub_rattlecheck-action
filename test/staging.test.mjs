import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { stageMigrations } from '../staging.mjs';

function repoFixture(t) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'rattlecheck-stage-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'repo');
  fs.mkdirSync(workspace);
  const options = { workspace, stage: path.join(root, 'stage'), workingDirectory: 'apps/db', migrationsPath: 'release/sql' };
  const put = (file, body) => {
    const location = path.join(workspace, file);
    fs.mkdirSync(path.dirname(location), { recursive: true });
    fs.writeFileSync(location, body);
  };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=RattleCheck tests', '-c', 'user.email=tests@example.com',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: workspace, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
  return { options, put, git };
}

test('custom migration paths keep the project config and checkout-relative file locations', async t => {
  const { options, put } = repoFixture(t);
  put('apps/db/release/sql/001.sql', 'CREATE TABLE a(id int);');
  put('apps/db/release/sql/sub/002.sql', 'not a direct migration');
  put('apps/db/release/sql/README.md', 'docs');
  put('apps/db/supabase/migrations/fallback.sql', 'wrong directory');
  put('apps/db/rattlecheck.config.json', '{}');
  put('apps/db/supabase/config.toml', '[api]');
  const files = await stageMigrations(options);
  assert.deepEqual([...files], [['supabase/migrations/001.sql', 'apps/db/release/sql/001.sql']]);
  assert.deepEqual(fs.readdirSync(path.join(options.stage, 'supabase/migrations')), ['001.sql']);
  assert.equal(fs.readFileSync(path.join(options.stage, 'supabase/config.toml'), 'utf8'), '[api]');
  assert.equal(fs.readFileSync(path.join(options.stage, 'rattlecheck.config.json'), 'utf8'), '{}');
});

test('supports a repository with its migration directory at the root', async t => {
  const { options, put } = repoFixture(t);
  put('with space.sql', 'select 1;');
  const files = await stageMigrations({ ...options, workingDirectory: '.', migrationsPath: '.' });
  assert.deepEqual([...files], [['supabase/migrations/with space.sql', 'with space.sql']]);
});

test('rejects escaping inputs, symlinked files, directories and configuration', async t => {
  const { options, put } = repoFixture(t);
  const source = 'apps/db/release/sql/001.sql';
  put(source, 'select 1;');
  const root = options.workspace;
  const fresh = () => fs.rmSync(options.stage, { recursive: true, force: true });
  for (const migrationsPath of ['../escape', '/mnt/outside', 'C:\\temp', 'release/../sql', '.git/objects']) {
    await assert.rejects(stageMigrations({ ...options, migrationsPath }), /relative/);
  }
  fs.symlinkSync(path.join(root, 'apps/db/release/sql'), path.join(root, 'apps/db/alias'));
  await assert.rejects(stageMigrations({ ...options, migrationsPath: 'alias' }), /regular directory/);
  fresh();
  fs.symlinkSync(path.join(root, source), path.join(root, 'apps/db/release/sql/000.sql'));
  await assert.rejects(stageMigrations(options), /regular file/);
  fresh();
  fs.unlinkSync(path.join(root, 'apps/db/release/sql/000.sql'));
  fs.symlinkSync(path.join(root, source), path.join(root, 'apps/db/rattlecheck.config.json'));
  await assert.rejects(stageMigrations(options), /regular file/);
});

test('an empty selected directory cannot fall back to other SQL in the project', async t => {
  const { options, put } = repoFixture(t);
  put('apps/db/release/sql/empty.txt', '');
  put('apps/db/supabase/migrations/001.sql', 'select 1;');
  await assert.rejects(stageMigrations(options), /No SQL migration/);
});

test('a merge checkout stages the PR head blobs, without base-only or generated files', async t => {
  const { options, put, git } = repoFixture(t);
  const sql = 'apps/db/release/sql/001.sql';
  put(sql, 'select 1;');
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-qm', 'initial');
  git('switch', '-qc', 'proposal');
  put(sql, 'select 2;');
  put('apps/db/rattlecheck.config.json', '{"defaults":"clean"}');
  git('add', '.');
  git('commit', '-qm', 'proposal');
  const sha = git('rev-parse', 'HEAD');
  put(sql, 'generated after checkout');
  const atHead = { ...options, stage: path.join(path.dirname(options.stage), 'head-stage'), pr: { number: 1, head: { sha } } };
  await stageMigrations(atHead);
  assert.equal(fs.readFileSync(path.join(atHead.stage, 'supabase/migrations/001.sql'), 'utf8'), 'select 2;');
  git('restore', sql);
  git('switch', '-q', 'main');
  put('apps/db/release/sql/base-only.sql', 'select 3;');
  git('add', '.');
  git('commit', '-qm', 'base');
  git('merge', '-q', '--no-ff', '-m', 'test merge', 'proposal');
  put(sql, 'working tree only');
  assert.notEqual(git('rev-parse', 'HEAD'), sha);
  const files = await stageMigrations({ ...options, pr: { number: 1, head: { sha } } });
  assert.deepEqual([...files], [['supabase/migrations/001.sql', sql]]);
  assert.equal(fs.readFileSync(path.join(options.stage, 'supabase/migrations/001.sql'), 'utf8'), 'select 2;');
  assert.equal(fs.readFileSync(path.join(options.stage, 'rattlecheck.config.json'), 'utf8'), '{"defaults":"clean"}');
});
