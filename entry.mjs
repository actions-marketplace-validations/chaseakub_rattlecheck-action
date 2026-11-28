import * as core from '@actions/core';
import * as github from '@actions/github';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { meetsThreshold, renderComment, stickyComment } from './feedback.mjs';
import { stageMigrations } from './staging.mjs';
import { scanLatest } from './scanner.mjs';

async function run() {
  const failOn = core.getInput('fail-on') || 'high';
  if (!['high', 'medium', 'low', 'none'].includes(failOn)) {
    throw new Error('fail-on must be high, medium, low, or none.');
  }
  const comment = core.getInput('comment-on-pr') === '' || core.getBooleanInput('comment-on-pr');
  const token = core.getInput('github-token');
  const workspace = realpathSync(process.env.GITHUB_WORKSPACE);
  const temp = mkdtempSync(path.join(process.env.RUNNER_TEMP || tmpdir(), 'rattlecheck-'));
  try {
    const context = github.context;
    const pr = context.eventName === 'pull_request' ? context.payload.pull_request : null;
    if (context.eventName === 'pull_request' && !pr) throw new Error('Missing pull request event payload.');
    const stage = path.join(temp, 'project');
    const sources = await stageMigrations({
      workspace, stage, pr, repo: pr && context.repo, serverUrl: context.serverUrl, token,
      workingDirectory: core.getInput('working-directory') || '.',
      migrationsPath: core.getInput('migrations-path') || 'supabase/migrations',
    });
    const report = await scanLatest(workspace, temp, stage);
    for (const finding of report.findings) {
      const file = sources.get(finding.file);
      finding.file = file || null;
      const location = { title: 'RattleCheck ' + finding.ruleId };
      if (file && finding.line) Object.assign(location, { file, startLine: finding.line });
      if (finding.severity === 'high') core.error(finding.message, location);
      else core.warning(finding.message, location);
    }
    const { summary } = report;
    const complete = report.coverageOK && report.checked > 0;
    const passed = complete && !meetsThreshold(summary, failOn);
    core.setOutput('total-findings', summary.total);
    core.setOutput('high-count', summary.high);
    core.setOutput('passed', String(passed));
    const source = { serverUrl: context.serverUrl, headRepo: pr?.head.repo?.full_name, headSha: pr?.head.sha };
    const body = renderComment(report, source);
    const status = 'RattleCheck ' + report.version + ' checked ' + report.checked +
      (report.checked === 1 ? ' object. ' : ' objects. ') +
      summary.high + ' high, ' + summary.medium + ' medium, ' + summary.low + ' low.';
    core.info(status);
    if (process.env.GITHUB_STEP_SUMMARY) {
      const details = !complete || summary.total ? body : '## RattleCheck\n\nNo permission findings.';
      const coverage = [report.tables, report.functions].every(n => Number.isSafeInteger(n) && n >= 0) ?
        ' Tables: ' + report.tables + '. Functions: ' + report.functions + '.' : '';
      const grade = ['A', 'B', 'C', 'D', 'F', 'N/A'].includes(report.grade) ? ' Grade: ' + report.grade + '.' : '';
      await core.summary.addRaw(details + '\n\n' + status + coverage + grade + '\n').write();
    }
    if (pr && comment) {
      if (!token) core.warning('The PR comment was skipped because no GitHub token was supplied.');
      else {
        try {
          await stickyComment(github.getOctokit(token),
            { ...context.repo, issue_number: pr.number }, body, summary.total > 0);
        } catch (error) {
          if (error.status === 403) core.warning('GitHub denied PR comment access (403). Fork tokens can be read-only. The scan verdict is available in this run.');
          else core.warning('GitHub could not update the PR comment' + (error.status ? ' (HTTP ' + error.status + ')' : '') + '. The scan verdict is available in this run.');
        }
      }
    }
    if (!complete) core.setFailed('Incomplete coverage. Check the migration directory and reviewable SQL objects.');
    else if (!passed) core.setFailed('RattleCheck found permissions at or above the ' + failOn + ' threshold.');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

run().catch(error => {
  core.setOutput('passed', 'false');
  core.setFailed(error.message);
});
