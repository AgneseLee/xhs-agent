import assert from 'node:assert/strict';
import test from 'node:test';
import { POST } from '../app/api/launcher/route.js';

const local = 'http://127.0.0.1:3000';

function command(action, origin) {
  return new Request(`${local}/api/launcher`, {
    method: 'POST',
    headers: { host: '127.0.0.1:3000', origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
  });
}

test('service controls reject cross-origin commands and unknown actions', async () => {
  assert.equal((await POST(command('start', 'http://other.test'))).status, 403);
  assert.equal((await POST(command('tick', local))).status, 400);
  assert.equal((await POST(command('constructor', local))).status, 400);
});
