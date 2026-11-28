const MARKER = '<!-- rattlecheck-pr-comment -->';
const TIERS = new Map([
  ['critical', 'high'], ['high', 'high'], ['warning', 'medium'],
  ['medium', 'medium'], ['info', 'low'], ['low', 'low'],
]);

export function parseReport(json) {
  const report = JSON.parse(json);
  const version = report?.tool?.version;
  const checked = report?.doors?.checked;
  if (report?.schema !== 'rattlecheck.report/v1' || typeof version !== 'string' ||
      !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version) ||
      !Number.isSafeInteger(checked) || checked < 0 ||
      typeof report.coverage?.ok !== 'boolean' || !Array.isArray(report.findings)) {
    throw new Error('Incomplete or unsupported RattleCheck JSON report.');
  }

  const summary = { high: 0, medium: 0, low: 0, total: report.findings.length };
  const findings = report.findings.map(finding => {
    const severity = TIERS.get(finding?.severity);
    if (!severity || typeof finding.rule !== 'string' || !finding.rule ||
        typeof finding.message !== 'string' || !finding.message ||
        typeof finding.todo !== 'string' || !finding.todo) {
      throw new Error('Unsupported severity or incomplete RattleCheck finding.');
    }
    summary[severity]++;
    return {
      ruleId: finding.rule,
      severity,
      file: typeof finding.file === 'string' ? finding.file : null,
      line: Number.isSafeInteger(finding.line) && finding.line > 0 ? finding.line : null,
      message: finding.message,
      suggestion: finding.todo,
    };
  });

  // A truncated or inconsistent report must not turn a failing scan green.
  const counts = report.counts;
  const counted = { high: 0, medium: 0, low: 0 };
  if (!counts || Array.isArray(counts) || typeof counts !== 'object' ||
      !['critical', 'high', 'warning'].every(key => Object.hasOwn(counts, key))) {
    throw new Error('Missing RattleCheck finding counts.');
  }
  for (const [key, count] of Object.entries(counts)) {
    const tier = TIERS.get(key);
    if (!tier || !Number.isSafeInteger(count) || count < 0) throw new Error('Invalid RattleCheck finding counts.');
    counted[tier] += count;
  }
  if (Object.keys(counted).some(key => counted[key] !== summary[key])) {
    throw new Error('RattleCheck counts disagree with its findings.');
  }

  // Only unacknowledged findings appear here. The CLI reports allowlisted
  // findings and configuration warnings separately from this collection.
  return { version, summary, findings, checked, coverageOK: report.coverage.ok,
    tables: report.coverage.tables, functions: report.coverage.functions,
    grade: report.grade?.letter };
}

export function meetsThreshold(summary, failOn) {
  switch (failOn) {
    case 'high': return summary.high > 0;
    case 'medium': return summary.high + summary.medium > 0;
    case 'low': return summary.total > 0;
    case 'none': return false;
    default: throw new Error('fail-on must be high, medium, low, or none.');
  }
}

// Encode GFM punctuation as text so SQL identifiers cannot inject a link,
// issue mention, HTML element, extra row, or another hidden comment marker.
function cell(value, limit = 400) {
  const clean = String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  const short = clean.length <= limit ? clean : clean.slice(0, limit - 1) + '…';
  return short.replace(/[&<>|\\`*_~\[\]()!@#:/\.]/g, char => '&#' + char.charCodeAt(0) + ';');
}

function location({ file, line }, { serverUrl, headRepo, headSha }) {
  if (!file) return 'Unavailable';
  const label = cell(file, 240) + (line ? ':' + line : '');
  if (!headRepo || !/^[\w.-]+\/[\w.-]+$/.test(headRepo) || !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(headSha) ||
      !serverUrl || file.split('/').some(segment => !segment || segment === '.' || segment === '..')) return label;
  const pathname = file.split('/').map(segment => encodeURIComponent(segment)
    .replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16))).join('/');
  return '[' + label + '](' + serverUrl.replace(/\/$/, '') + '/' + headRepo + '/blob/' +
    headSha + '/' + pathname + (line ? '#L' + line : '') + ')';
}

export function renderComment(report, head) {
  const { high, medium, low, total } = report.summary;
  const incomplete = !report.coverageOK || report.checked === 0;
  if (!total && !incomplete) {
    return MARKER + '\n\n## RattleCheck: all clear\n\nThe previous RattleCheck findings are resolved.';
  }

  const header = incomplete ? 'RattleCheck could not complete the migration review' :
    'RattleCheck found ' + total + (high === total ? ' high-severity' : '') + ' permission issue' + (total === 1 ? '' : 's');
  const parts = [MARKER, '', '## ' + header, ''];
  if (incomplete) parts.push('Coverage is incomplete. Check the workflow run before merging.', '');
  if (!total) return parts.join('\n').trimEnd();
  parts.push(high + ' high · ' + medium + ' medium · ' + low + ' low', '',
    '| Severity | File & Line | Issue | Suggested Fix |', '| --- | --- | --- | --- |');
  let size = Buffer.byteLength(parts.join('\n'));
  let shown = 0;
  for (const finding of report.findings) {
    const row = '| ' + finding.severity + ' | ' + location(finding, head) + ' | ' +
      cell(finding.ruleId, 80) + ' · ' + cell(finding.message) + ' | ' + cell(finding.suggestion) + ' |';
    size += Buffer.byteLength(row) + 1;
    if (shown === 100 || size > 60000) break;
    parts.push(row);
    shown++;
  }
  if (shown < total) parts.push('', 'Showing ' + shown + ' of ' + total + ' findings. Run RattleCheck locally for the complete report.');
  return parts.join('\n');
}

export async function stickyComment(octokit, target, body, hasFindings) {
  const issues = octokit.rest.issues;
  const comments = await octokit.paginate(issues.listComments, { ...target, per_page: 100 });
  const marked = comments.filter(c => c.body?.split(/\r?\n/).includes(MARKER));
  let existing = marked.find(c => c.user?.login === 'github-actions[bot]' && c.user?.type === 'Bot');

  // A workflow may supply a PAT instead of the default installation token.
  // A participant can also paste the marker, which must never select their comment.
  if (!existing && marked.length) {
    let login;
    try {
      const viewer = await octokit.rest.users.getAuthenticated();
      login = viewer.data.login;
    } catch (error) {
      // Installation tokens do not always have a user identity.
      if (error.status !== 403) throw error;
    }
    if (login) existing = marked.find(c => c.user?.login === login);
  }

  if (existing) {
    if (existing.body === body) return;
    const { owner, repo } = target;
    await issues.updateComment({ owner, repo, comment_id: existing.id, body });
  } else if (hasFindings) {
    await issues.createComment({ ...target, body });
  }
}
