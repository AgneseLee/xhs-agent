import { spawnSync } from 'node:child_process';

export const scheduleLabel = 'local.xhs-agent';
export const scheduleDomain = process.platform === 'darwin' ? `gui/${process.getuid()}` : null;
export const scheduleTarget = `${scheduleDomain}/${scheduleLabel}`;

export function launcherStatus() {
  const label = scheduleLabel;
  if (!scheduleDomain) {
    return { label, loaded: null, state: 'unavailable', error: '定时任务需要 macOS 的 launchd' };
  }
  const result = spawnSync('launchctl', ['print', scheduleTarget], { encoding: 'utf8', timeout: 3_000 });
  if (result.status !== 0) {
    if (/Could not find service|Service not found/iu.test(result.stderr ?? '')) {
      return { label, loaded: false, state: 'not loaded' };
    }
    const error = result.error?.message ?? result.stderr?.trim();
    return { label, loaded: null, state: 'unavailable', error };
  }
  const lines = result.stdout.split('\n');
  const field = (name) => {
    const prefix = `\t${name} = `;
    return lines.find((line) => line.startsWith(prefix))?.slice(prefix.length).trim();
  };
  return {
    label, loaded: true, state: field('state'),
    installedPlist: field('path'), runInterval: field('run interval'), runs: field('runs'),
    lastExitCode: field('last exit code'), pid: field('pid'),
    stdoutPath: field('stdout path'), stderrPath: field('stderr path'),
  };
}
