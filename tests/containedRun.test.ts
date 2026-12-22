/**
 * A test run `make test` starts is contained: every process it started is gone once it has ended, however it ended and
 * whatever session the process moved to, no file it writes grows past FILE_LIMIT, it reaches neither the user's
 * runtime directory nor the session bus, and it signs no commit.
 */
import assert from 'node:assert/strict';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { type Socket, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const ROOT = resolve(import.meta.dirname, '..');

// Unset, so the inner run is a run of its own: its runner not this one's child, its make not this one's sub-make,
// which would take this one's command line, an opt-out of containment included, and its git config, which signs no commit
const OWN_RUN = {
	NODE_TEST_CONTEXT: undefined,
	NODE_TEST_WORKER_ID: undefined,
	MAKEFLAGS: undefined,
	MAKELEVEL: undefined,
	GIT_CONFIG_COUNT: undefined,
	GIT_CONFIG_KEY_0: undefined,
	GIT_CONFIG_VALUE_0: undefined,
};

const skip = spawnSync('bwrap', ['--version']).status === 0 ? false : 'bubblewrap is not installed';

// Starts one process in a session of its own and one that double-forked into one, each a `sleep` whose duration
// carries TAG, says so on the socket READY, and holds the run for HOLD seconds. spawn() returns once its child has
// exec'd, so both sleeps run by the time READY hears from it.
const ESCAPING = `
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect } from 'node:net';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

test('starts what escapes the run', async () => {
	const tag = process.env['TAG'];
	spawn('sleep', ['600.' + tag + '1'], { detached: true, stdio: 'ignore' }).unref();
	const daemonize = "require('node:child_process').spawn('sleep', ['600.' + process.argv[1] + '2'], { detached: true, stdio: 'ignore' }).unref()";
	await once(spawn(process.execPath, ['-e', daemonize, tag], { stdio: 'ignore' }), 'exit');
	connect(process.env['READY']).end('started');
	await sleep(Number(process.env['HOLD']) * 1000);
});
`;

const WRITING = `
import { spawnSync } from 'node:child_process';
import { openSync } from 'node:fs';
import { test } from 'node:test';

test('writes past the limit', () => {
	spawnSync('head', ['-c', '32M', '/dev/zero'], { stdio: ['ignore', openSync(process.env['OUT'], 'w'), 'ignore'] });
});
`;

const REACHING = `
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';

test('reports what it reaches', () => {
	const runtime = process.env['RUNTIME'];
	const entries = existsSync(runtime) ? readdirSync(runtime) : [];
	writeFileSync(process.env['OUT'], JSON.stringify({ entries, bus: process.env['DBUS_SESSION_BUS_ADDRESS'] }));
});
`;

const COMMITTING = `
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { test } from 'node:test';

test('commits', () => {
	execFileSync('git', ['init', '-q', process.env['REPO']]);
	const git = (...args) => execFileSync('git', ['-C', process.env['REPO'], ...args], { encoding: 'utf8' });
	git('commit', '-q', '--allow-empty', '-m', 'made in a run');
	writeFileSync(process.env['OUT'], git('cat-file', 'commit', 'HEAD'));
});
`;

/** `make test` over the stand-in test file alone, its build taken as done, in a process group of its own */
function testRun(file: string, env: Record<string, string>, ...args: string[]): ChildProcess {
	return spawn('make', ['-s', '-o', 'dist/extension.js', 'test', `TESTS=${file}`, ...args], {
		cwd: ROOT,
		detached: true,
		env: { ...process.env, ...OWN_RUN, ...env },
		stdio: 'ignore',
	});
}

function tagged(pattern: string): number[] {
	const found = spawnSync('pgrep', ['-f', pattern], { encoding: 'utf8' }).stdout;
	return found.split('\n').filter(Boolean).map(Number);
}

/** Waits for every process matching pattern to end; a process has no event another can wait on, so this polls */
async function gone(pattern: string, withinSeconds: number, deadline = Date.now() + withinSeconds * 1000) {
	if (tagged(pattern).length === 0) return;
	assert.ok(Date.now() < deadline, `still running ${withinSeconds} s after the run ended: ${pattern}`);
	await sleep(100);
	await gone(pattern, withinSeconds, deadline);
}

function inScratch<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), 'copyous-contained-'));
	return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

for (const ending of ['exited', 'the test runner killed', 'make killed']) {
	test(`what a test run started ends with it: ${ending}`, { skip, timeout: 180_000 }, () =>
		inScratch(async (dir) => {
			const file = join(dir, 'escaping.test.ts');
			writeFileSync(file, ESCAPING);
			const tag = String(Math.floor(Math.random() * 1e9));
			const sleeps = `^sleep 600\\.${tag}[12]$`;
			const ready = createServer();
			ready.listen(join(dir, 'ready'));
			const started = once(ready, 'connection').then(([said]: Socket[]) => said!.destroy());
			const run = testRun(file, { TAG: tag, READY: join(dir, 'ready'), HOLD: ending === 'exited' ? '0' : '600' });
			const ended = once(run, 'exit');
			try {
				await Promise.race([
					started,
					ended.then(() => assert.fail('the test run ended before its stand-in started its processes')),
				]);
				assert.equal(tagged(sleeps).length, 2);

				// make alone, so bwrap outlives it until its parent's death takes it down
				if (ending === 'make killed') process.kill(run.pid!, 'SIGKILL');
				if (ending === 'the test runner killed')
					process.kill(tagged(`tsx/dist/cli.mjs --test ${file}$`)[0]!, 'SIGKILL');
				await ended;

				await gone(sleeps, 30);
			} finally {
				ready.close();
				if (run.exitCode === null && run.signalCode === null) process.kill(-run.pid!, 'SIGKILL');
			}
		}),
	);
}

test('a file a test run writes stops at the limit', { skip, timeout: 180_000 }, () =>
	inScratch(async (dir) => {
		const file = join(dir, 'writing.test.ts');
		writeFileSync(file, WRITING);
		const out = join(dir, 'out');
		const limit = 16 * 1024 * 1024;

		await once(testRun(file, { OUT: out }, `FILE_LIMIT=${limit}`), 'exit');

		assert.equal(statSync(out).size, limit);
	}),
);

test("a test run reaches neither the user's runtime directory nor the session bus", { skip, timeout: 180_000 }, () =>
	inScratch(async (dir) => {
		const file = join(dir, 'reaching.test.ts');
		writeFileSync(file, REACHING);
		const out = join(dir, 'out');
		const runtime = `/run/user/${process.getuid!()}`;
		// This run's own directory is empty and its bus masked already, so the inner run is given one of each to hide
		const planted = existsSync(runtime) ? mkdtempSync(join(runtime, 'copyous-contained-')) : null;
		try {
			const env = { OUT: out, RUNTIME: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${dir}/bus` };
			await once(testRun(file, env), 'exit');
		} finally {
			if (planted) rmSync(planted, { recursive: true });
		}

		assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), { entries: [], bus: 'unix:path=/dev/null' });
	}),
);

test('a commit made in a test run succeeds unsigned under a git config that signs', { skip, timeout: 180_000 }, () =>
	inScratch(async (dir) => {
		const file = join(dir, 'committing.test.ts');
		writeFileSync(file, COMMITTING);
		const config = join(dir, 'gitconfig');
		// Signs with a program that always fails, as one whose key is in an ssh agent does with the agent hidden
		writeFileSync(
			config,
			'[user]\nname = a\nemail = a@example.com\n[commit]\ngpgsign = true\n[gpg]\nprogram = false\n',
		);
		const out = join(dir, 'out');

		await once(testRun(file, { OUT: out, REPO: join(dir, 'repo'), GIT_CONFIG_GLOBAL: config }), 'exit');

		assert.ok(existsSync(out), 'the commit failed');
		const commit = readFileSync(out, 'utf8');
		assert.match(commit, /made in a run/);
		assert.doesNotMatch(commit, /^gpgsig/m);
	}),
);
