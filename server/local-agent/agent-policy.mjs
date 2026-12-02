import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export const DEPLOYMENT_GUIDANCE = 'Deploy or publish only when the user explicitly requests it, using an existing configured target authorized by the user. Inspect the project type and existing deployment configuration first: static HTML or a frontend build may use configured GitHub Pages; a backend or full-stack app needs a configured runtime such as Railway. GitHub Pages cannot run a backend. Build and verify the deployable files before publishing. Use existing authorized CLI authentication without printing secrets, copying credentials into project files, or inventing public URLs. Do not create paid resources or change unrelated account settings. If the target or authentication is unavailable, prepare the deliverable and explain the remaining setup; never claim a deployment succeeded without checking the result.';

const fileTools = new Set(['Read', 'Write', 'Edit', 'Glob', 'Grep']);
const readTools = new Set(['Read', 'Glob', 'Grep']);
const inside = (root, path) => { const part = relative(root, path); return part === '' || (!part.startsWith('..' + sep) && part !== '..' && !isAbsolute(part)); };

async function confinedPath(root, value) {
  if (typeof value !== 'string' || value.includes('\0')) return false;
  const path = resolve(root, value);
  if (!inside(root, path)) return false;
  let existing = path;
  for (;;) {
    try { return inside(await realpath(root), await realpath(existing)); }
    catch (error) {
      if (error.code !== 'ENOENT') return false;
      const parent = dirname(existing);
      if (parent === existing || !inside(root, parent)) return false;
      existing = parent;
    }
  }
}

// Each run receives the user's local project preference explicitly.
// Docker isolation and file path checks remain active; model output cannot enable it.
export function taskApproval(approve, autoApprove = false) {
  return autoApprove === true ? async () => true : approve;
}

// These are project tools. Commands keep the app's existing approval flow.
export async function claudeToolPermission(tool, args, approve, workspace = '/workspace', readOnlyRoots = [], readOnlyWorkspace = false, browserEnabled = false, enabledAgents = []) {
  if (tool === 'Agent') {
    const name = args?.subagent_type;
    return ['reviewer', 'test-reviewer'].includes(name) && Array.isArray(enabledAgents) && enabledAgents.includes(name)
      ? { behavior: 'allow', updatedInput: args } : { behavior: 'deny', message: 'Only the configured read-only reviewers are enabled.' };
  }
  if (/^mcp__sowalif_browser__browser_(?:open|snapshot|click|fill|screenshot|logs)$/.test(tool)) {
    return browserEnabled && !readOnlyWorkspace ? { behavior: 'allow', updatedInput: args } : { behavior: 'deny', message: 'Browser testing is not enabled in this task.' };
  }
  if (fileTools.has(tool)) {
    const search = tool === 'Glob' || tool === 'Grep';
    const path = search ? args.path ?? workspace : args.file_path;
    const references = Array.isArray(readOnlyRoots) ? readOnlyRoots.filter(root => typeof root === 'string' && isAbsolute(root)) : [];
    let inReference = false;
    // Relative tool paths are interpreted against the active target workspace.
    const absolutePath = typeof path === 'string' && !path.includes('\0') ? resolve(workspace, path) : path;
    for (const root of references) {
      if (await confinedPath(resolve(root), absolutePath)) { inReference = true; break; }
    }
    const inWorkspace = await confinedPath(resolve(workspace), absolutePath);
    if (!inWorkspace && !inReference) return { behavior: 'deny', message: 'Use a path inside the project workspace or its read-only comparison reference.' };
    if (!readTools.has(tool) && (inReference || readOnlyWorkspace)) {
      return { behavior: 'deny', message: inReference ? 'The comparison reference is read-only.' : 'Comparison analysis is read-only. Select changes before applying them to the target.' };
    }
    if (tool === 'Glob' && (String(args.pattern || '').split(/[\\/]/).includes('..') || isAbsolute(args.pattern || ''))) {
      return { behavior: 'deny', message: 'Use a glob relative to the project workspace.' };
    }
    return { behavior: 'allow', updatedInput: args };
  }
  if (tool !== 'Bash') return { behavior: 'deny', message: 'This tool is not enabled in Nawa AI.' };
  const allowed = await approve(tool, { command: String(args.command || '').slice(0, 12000), description: String(args.description || '') });
  return allowed ? { behavior: 'allow', updatedInput: args } : { behavior: 'deny', message: 'The user declined this command.' };
}
