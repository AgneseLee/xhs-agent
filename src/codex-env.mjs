import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export async function codexEnvironment() {
  const env = process.env;
  if (process.platform !== 'darwin' || env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy) {
    return env;
  }
  try {
    const { stdout } = await exec('/usr/sbin/scutil', ['--proxy'], { timeout: 1_000 });
    const enabled = /^\s*HTTPSEnable\s*:\s*1\s*$/mu.test(stdout);
    const host = /^\s*HTTPSProxy\s*:\s*(\S+)\s*$/mu.exec(stdout)?.[1];
    const port = /^\s*HTTPSPort\s*:\s*(\d+)\s*$/mu.exec(stdout)?.[1];
    if (enabled && host && port) {
      const address = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
      const proxy = new URL('http://' + address + ':' + port);
      if (proxy.hostname && proxy.pathname === '/' && !proxy.username && !proxy.password) {
        return { ...env, HTTPS_PROXY: proxy.href };
      }
    }
  } catch {
    return env;
  }
  return env;
}
