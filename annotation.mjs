import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';

function within(root, target) {
  const rel = path.relative(root, target);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

// The runner decodes these workflow-command escapes after parsing properties.
function commandData(text) {
  return String(text).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

function commandProperty(text) {
  return commandData(text).replaceAll(':', '%3A').replaceAll(',', '%2C');
}

export function fileAnnotation(workspace, project, finding) {
  const { file, line, severity, rule, title } = finding;
  if (!['critical', 'high'].includes(severity) || !Number.isSafeInteger(line) || line < 1) return;
  if (typeof file !== 'string' || !file.endsWith('.sql') || path.isAbsolute(file)) return;

  let target;
  try {
    // The CLI returns finding.file relative to the project, e.g.
    // supabase/migrations/001_directory.sql. The runner expects checkout-relative paths.
    target = realpathSync(path.resolve(project, file));
    if (!within(project, target) || !within(workspace, target) || !statSync(target).isFile()) return;
  } catch {
    return;
  }
  const relative = path.relative(workspace, target).split(path.sep).join('/');
  return '::error file=' + commandProperty(relative) + ',line=' + line +
    ',title=' + commandProperty('RattleCheck ' + rule) + '::' + commandData(title);
}
