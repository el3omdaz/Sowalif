// Build argv directly: folder paths never pass through a command shell.
export function dockerRunArgs({ workspace, sessions, reference, readOnlyWorkspace = false, image, name, runLimits = {}, git }) {
  for (const path of [workspace, sessions, ...(reference ? [reference] : [])]) {
    if (typeof path !== 'string' || !path || /[,\r\n\0]/.test(path)) throw new Error('مسار مجلد التنفيذ غير صالح.');
  }
  const memory = runLimits.memoryMb ?? 3072, cpus = runLimits.cpus ?? 2;
  if (!Number.isInteger(memory) || memory < 512 || memory > 32768 || !Number.isInteger(cpus) || cpus < 1 || cpus > 16) throw new Error('موارد التنفيذ غير صالحة.');
  const gitArgs = [];
  if (git) {
    const path = String(git.worktreeRelative || '').replaceAll('\\', '/');
    if (typeof git.commonDirectory !== 'string' || /[,\r\n\0]/.test(git.commonDirectory) || !/^worktrees\/[^/]+$/.test(path) || path.includes('..')) throw new Error('بيانات نسخة Git غير صالحة.');
    gitArgs.push('--mount', `type=bind,source=${git.commonDirectory},target=/sowalif-git`, '--env', `GIT_DIR=/sowalif-git/${path}`, '--env', 'GIT_COMMON_DIR=/sowalif-git');
  }
  return ['run', '--rm', '-i', '--name', name, '--init', '--read-only',
    '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=256', `--memory=${memory}m`, `--cpus=${cpus}`,
    '--tmpfs', '/tmp:rw,nosuid,size=256m', '--tmpfs', '/home/node:rw,nosuid,uid=1000,gid=1000,size=256m',
    '--mount', `type=bind,source=${workspace},target=/workspace${readOnlyWorkspace ? ',readonly' : ''}`,
    '--mount', `type=bind,source=${sessions},target=/sessions`,
    ...(reference ? ['--mount', `type=bind,source=${reference},target=/reference,readonly`] : []), ...gitArgs, image];
}
