import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const bundle = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const commentList = '/repos/smoke/base/issues/7/comments';
const commentItem = '/repos/smoke/base/issues/comments/123';

async function localGitHub(t) {
  const state = { comment: null, deny: false, requests: [] };
  const server = http.createServer(async (req, res) => {
    const route = new URL(req.url, 'http://localhost').pathname;
    state.requests.push(req.method + ' ' + route);
    const respond = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (req.method === 'GET' && route === commentList) return respond(200, state.comment ? [state.comment] : []);
    const create = req.method === 'POST' && route === commentList;
    const update = req.method === 'PATCH' && route === commentItem;
    if (!create && !update) return respond(404, { message: 'Unexpected smoke test route' });
    if (state.deny) return respond(403, { message: 'Resource not accessible by integration' });
    let input = '';
    for await (const chunk of req) input += chunk;
    state.comment = { id: 123, user: { login: 'github-actions[bot]', type: 'Bot' }, body: JSON.parse(input).body };
    respond(create ? 201 : 200, state.comment);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { state, url: 'http://127.0.0.1:' + server.address().port };
}

test('bundled PR review with the published npm scanner and local GitHub API', async t => {
  const { state, url } = await localGitHub(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rattlecheck-pr-smoke-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'checkout');
  const file = 'app/history/001_profiles.sql';
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  const env = { PATH: process.env.PATH, HOME: root, CI: 'true' };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Smoke test', '-c', 'user.email=smoke@example.org',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: repo, encoding: 'utf8', env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim();
  git('init', '-q');
  function commit(rlsEnabled) {
    const sql = ['create table public.profiles(id integer);', 'grant select on public.profiles to anon;'];
    if (rlsEnabled) sql.push('alter table public.profiles enable row level security;');
    fs.writeFileSync(path.join(repo, file), sql.join('\n'));
    git('add', '--', file);
    git('commit', '-qm', rlsEnabled ? 'Enable RLS' : 'Remove RLS');
    return git('rev-parse', 'HEAD');
  }

  async function scan(sha, failOn = 'high') {
    state.requests.length = 0;
    const eventFile = path.join(root, 'event.json');
    const output = path.join(root, 'step-output');
    fs.writeFileSync(eventFile, JSON.stringify({ pull_request: { number: 7, head: { sha, repo: { full_name: 'smoke/fork' } } } }));
    fs.writeFileSync(output, '');
    const runner = { ...env, RUNNER_TEMP: root, GITHUB_WORKSPACE: repo, GITHUB_REPOSITORY: 'smoke/base',
      GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: eventFile, GITHUB_OUTPUT: output,
      GITHUB_API_URL: url, GITHUB_GRAPHQL_URL: url + '/graphql', GITHUB_SERVER_URL: url,
      'INPUT_GITHUB-TOKEN': 'local-test-token', 'INPUT_WORKING-DIRECTORY': 'app',
      'INPUT_MIGRATIONS-PATH': 'history', 'INPUT_FAIL-ON': failOn };
    let status = 0, stdout;
    try {
      ({ stdout } = await run(process.execPath, [bundle], { cwd: repo, env: runner }));
    } catch (error) {
      if (error.code !== 1) throw error;
      status = error.code;
      stdout = error.stdout;
    }
    const fields = {};
    for (const match of fs.readFileSync(output, 'utf8').matchAll(/^([\w-]+)<<([^\n]+)\n([^\n]+)\n\2$/gm)) fields[match[1]] = match[3];
    return { status, stdout, fields };
  }

  const first = await scan(commit(true));
  assert.equal(first.status, 0, first.stdout);
  assert.deepEqual(first.fields, { 'total-findings': '0', 'high-count': '0', passed: 'true' });
  assert.deepEqual(state.requests, ['GET ' + commentList]);

  const unsafe = commit(false);
  const failed = await scan(unsafe);
  assert.equal(failed.status, 1, failed.stdout);
  assert.equal(failed.fields.passed, 'false');
  assert.ok(Number(failed.fields['high-count']) > 0);
  assert.deepEqual(state.requests, ['GET ' + commentList, 'POST ' + commentList]);
  assert.ok(state.comment.body.includes('<!-- rattlecheck-pr-comment -->'));
  assert.ok(state.comment.body.includes(url + '/smoke/fork/blob/' + unsafe + '/' + file + '#L1'));
  assert.match(failed.stdout, /::error [^\n]*file=app\/history\/001_profiles\.sql[^\n]*line=1/);

  const fixed = await scan(commit(true));
  assert.equal(fixed.status, 0, fixed.stdout);
  assert.deepEqual(fixed.fields, first.fields);
  assert.deepEqual(state.requests, ['GET ' + commentList, 'PATCH ' + commentItem]);
  assert.match(state.comment.body, /all clear/i);

  state.deny = true;
  const fork = commit(false);
  for (const [threshold, status] of [['high', 1], ['none', 0]]) {
    const result = await scan(fork, threshold);
    assert.equal(result.status, status, result.stdout);
    assert.equal(result.fields.passed, String(status === 0));
    assert.ok(Number(result.fields['high-count']) > 0);
    assert.deepEqual(state.requests, ['GET ' + commentList, 'PATCH ' + commentItem]);
    assert.match(result.stdout, /::warning[^\n]*403/);
  }
});
