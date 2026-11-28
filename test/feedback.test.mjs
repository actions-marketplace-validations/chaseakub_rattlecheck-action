import assert from 'node:assert/strict';
import test from 'node:test';
import { meetsThreshold, parseReport, renderComment, stickyComment } from '../feedback.mjs';

const marker = '<!-- rattlecheck-pr-comment -->';
const head = { serverUrl: 'https://github.com', headRepo: 'contributor/project', headSha: 'abcd'.repeat(10) };

function finding(severity) {
  return { rule: 'RC006', severity, file: 'apps/db/001 profiles.sql', line: 14,
    message: 'Anonymous SELECT includes email.', todo: 'Limit SELECT to public columns.' };
}

function raw(findings) {
  const counts = { critical: 0, high: 0, warning: 0 };
  for (const f of findings) counts[f.severity] = (counts[f.severity] || 0) + 1;
  return { schema: 'rattlecheck.report/v1', tool: { version: '0.3.3' }, doors: { checked: 2 },
    coverage: { ok: true }, findings, counts, allowed: [finding('critical')] };
}

function parse(findings) {
  return parseReport(JSON.stringify(raw(findings)));
}

test('maps actual finding severities and keeps allowed findings out of the gate', () => {
  const report = parse(['critical', 'high', 'warning', 'medium', 'info', 'low'].map(finding));
  assert.equal(report.version, '0.3.3');
  assert.deepEqual(report.summary, { high: 2, medium: 2, low: 2, total: 6 });
  assert.deepEqual(report.findings[2], { ruleId: 'RC006', severity: 'medium',
    file: 'apps/db/001 profiles.sql', line: 14, message: 'Anonymous SELECT includes email.',
    suggestion: 'Limit SELECT to public columns.' });
  assert.equal(report.checked, 2);
  assert.equal(report.coverageOK, true);
  const withoutLocation = parse([{ ...finding('high'), file: null, line: null }]);
  assert.equal(withoutLocation.findings[0].line, null);
  assert.equal(withoutLocation.findings[0].file, null);
});

test('rejects malformed, unsupported, incomplete, or inconsistent reports', () => {
  const base = raw([]);
  assert.throws(() => parseReport('scanner output:\n{}'), SyntaxError);
  for (const changes of [{ schema: 'other' }, { doors: {} }, { coverage: { ok: 'false' } },
    { findings: {} }, { counts: { critical: 0, high: 1, warning: 0 } }, { counts: null }]) {
    assert.throws(() => parseReport(JSON.stringify({ ...base, ...changes })));
  }
  assert.throws(() => parse([finding('mystery')]), /severity/);
  assert.throws(() => parse([{ ...finding('high'), todo: null }]), /finding/);
});

test('the fail-on setting includes the selected severity and all higher levels', () => {
  const thresholds = ['high', 'medium', 'low', 'none'];
  for (const [severities, expected] of [
    [[], [false, false, false, false]], [['low'], [false, false, true, false]],
    [['warning'], [false, true, true, false]], [['critical'], [true, true, true, false]],
    [['high', 'medium', 'low'], [true, true, true, false]],
  ]) {
    const report = parse(severities.map(finding));
    assert.deepEqual(thresholds.map(t => meetsThreshold(report.summary, t)), expected);
  }
  assert.throws(() => meetsThreshold(parse([]).summary, 'off'), /fail-on/);
});

test('links findings to the specific fork head and prints an actionable table', () => {
  const body = renderComment(parse([finding('critical')]), head);
  assert.ok(body.startsWith(marker));
  assert.match(body, /1 high-severity permission issue/);
  assert.ok(body.includes('| Severity | File & Line | Issue | Suggested Fix |'));
  assert.ok(body.includes('https://github.com/contributor/project/blob/' + head.headSha + '/apps/db/001%20profiles.sql#L14'));
  assert.match(body, /Limit SELECT to public columns/);
  assert.ok(!body.includes('undefined'));
});

test('incomplete coverage never renders an all-clear message', () => {
  const clean = parse([]);
  assert.match(renderComment(clean, head), /all clear[\s\S]*previous RattleCheck findings are resolved/i);
  for (const overrides of [{ checked: 0 }, { coverageOK: false }]) {
    const body = renderComment({ ...clean, ...overrides }, head);
    assert.match(body, /incomplete/i);
    assert.doesNotMatch(body, /all clear|resolved/i);
  }
});

test('checkout-controlled text stays inside its cell and oversized reports show a count', () => {
  const f = { ...finding('high'), message: 'a|b\n@all [hi](https://example.org) <img src=x> ' + marker,
    file: 'apps/db/a](x).sql' };
  const body = renderComment(parse(Array(150).fill(f)), head);
  assert.equal(body.split(marker).length, 2);
  assert.doesNotMatch(body, /@all|\[hi\]\(|<img|a\|b/);
  assert.ok(body.includes('a%5D%28x%29.sql#L14'));
  assert.match(body, /Showing \d+ of 150/);
  assert.ok(Buffer.byteLength(body) <= 65536);
});

const target = { owner: 'org', repo: 'project', issue_number: 12 };
const actionsBot = { type: 'Bot', login: 'github-actions[bot]' };

function mockOctokit(pages, login = null) {
  const writes = [];
  const listComments = () => { throw new Error('use pagination to find comments'); };
  return { writes, octokit: {
    paginate: async (endpoint, params) => {
      assert.equal(endpoint, listComments);
      assert.deepEqual(params, { ...target, per_page: 100 });
      return pages.flat();
    },
    rest: {
      issues: { listComments,
        createComment: async params => writes.push(['create', params]),
        updateComment: async params => writes.push(['update', params]) },
      users: { getAuthenticated: async () => {
        if (!login) throw Object.assign(new Error('Resource not accessible by integration'), { status: 403 });
        return { data: { login } };
      } },
    },
  } };
}

test('creates only on findings, then updates its own existing comment to all-clear', async () => {
  const empty = mockOctokit([[]]);
  const flagged = renderComment(parse([finding('high')]), head);
  const clean = renderComment(parse([]), head);
  await stickyComment(empty.octokit, target, clean, false);
  assert.deepEqual(empty.writes, []);
  await stickyComment(empty.octokit, target, flagged, true);
  assert.deepEqual(empty.writes, [['create', { ...target, body: flagged }]]);
  const existing = mockOctokit([[{ id: 91, body: flagged, user: { login: 'reviewer', type: 'User' } }],
    [{ id: 201, body: flagged, user: actionsBot }]]);
  await stickyComment(existing.octokit, target, flagged, true);
  await stickyComment(existing.octokit, target, clean, false);
  assert.deepEqual(existing.writes, [['update', { owner: 'org', repo: 'project', comment_id: 201, body: clean }]]);
});

test('ignores a copied marker and can update the authenticated PAT owner', async () => {
  const prior = { id: 19, body: marker + '\nold', user: { type: 'User', login: 'checks-user' } };
  const copied = mockOctokit([[prior]]);
  const body = marker + '\nnew';
  await stickyComment(copied.octokit, target, body, true);
  assert.deepEqual(copied.writes, [['create', { ...target, body }]]);
  const own = mockOctokit([[prior]], 'checks-user');
  await stickyComment(own.octokit, target, body, true);
  assert.deepEqual(own.writes, [['update', { owner: 'org', repo: 'project', comment_id: 19, body }]]);
});
