/**
 * The SQLite history, through the build's GdaDatabase in plain gjs (tests/history/driver.js). Needs `make` to have
 * compiled dist/, gjs and libgda 5 with its SQLite provider; skipped where gjs cannot load them.
 *
 * tests/history/v2.db was written by Copyous before values were bound to statements, from v2-script.json, and
 * v2-read.json is what that build read back from it:
 *
 *     gjs -m tests/history/driver.js <dist/ of fork commit e700586> v2.db v2-script.json > v2-read.json
 */
import fc from 'fast-check';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const ROOT = resolve(import.meta.dirname, '..');
const DIST = join(ROOT, 'dist');
const HERE = join(ROOT, 'tests', 'history');

interface Read {
	id: number;
	type: string;
	content: string;
	pinned: boolean;
	tag: string | null;
	datetime: string;
	metadata: object | null;
	title: string;
	conflict: number | null;
}

type Op =
	| { insert: { type: string; content: string; metadata?: object | null } }
	| { update: { content: string; property: string; value: unknown } }
	| { deleteOldest: { offset: number; olderThanMinutes?: number } }
	| { together: Op[] }
	| { sequence: Op[] }
	| { wait: number };

interface Result {
	entries: Read[];
	errors: string[];
	inserted: number[];
	deleted: number[];
}

// The system's gjs, as gnome-shell runs it: typelibs from elsewhere (a Nix profile, say) break it
const env = { ...process.env, GI_TYPELIB_PATH: undefined };
const gda = spawnSync('gjs', ['-c', "imports.gi.versions.Gda = '5.0'; imports.gi.Gda.Config.get_provider('SQLite')"], {
	env,
});
const skip = gda.status === 0 ? false : 'gjs with libgda 5 and its SQLite provider is not installed';

function run(database: string, ops: Op[]): Result {
	const dir = mkdtempSync(join(tmpdir(), 'copyous-history-'));
	try {
		const script = join(dir, 'script.json');
		writeFileSync(script, JSON.stringify(ops));
		const out = execFileSync('gjs', ['-m', join(HERE, 'driver.js'), DIST, database, script], {
			encoding: 'utf8',
			env,
		});
		return JSON.parse(out) as Result;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Calls fn with the path of a history database in a directory of its own, removed afterwards */
function inScratch<T>(fn: (db: string) => T): T {
	const dir = mkdtempSync(join(tmpdir(), 'copyous-history-'));
	try {
		return fn(join(dir, 'clipboard.db'));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function fixture<T>(name: string): T {
	return JSON.parse(readFileSync(join(HERE, name), 'utf8')) as T;
}

/** What v2-script.json wrote, per content: the entries as copied, edited, pinned and tagged */
function written(ops: Op[]): Map<string, Omit<Read, 'id' | 'datetime' | 'conflict'>> {
	const entries = new Map<string, Omit<Read, 'id' | 'datetime' | 'conflict'>>();
	for (const op of ops) {
		if ('insert' in op) {
			const { type, content, metadata } = op.insert;
			entries.set(content, { type, content, pinned: false, tag: null, metadata: metadata ?? null, title: '' });
		} else if ('update' in op) {
			const entry = entries.get(op.update.content)!;
			Object.assign(entry, { [op.update.property]: op.update.value });
		}
	}
	return entries;
}

test(
	'a history stored before values were bound reads back as it was copied, each entry its own duplicate',
	{ skip },
	() => {
		const ops = fixture<Op[]>('v2-script.json');
		const before = fixture<{ entries: Read[] }>('v2-read.json');
		inScratch((db) => {
			copyFileSync(join(HERE, 'v2.db'), db);

			const { entries, errors } = run(db, []);
			assert.deepEqual(errors, []);

			const expected = written(ops);
			assert.equal(entries.length, expected.size);
			for (const entry of entries) {
				const { id, datetime, conflict, ...fields } = entry;
				assert.deepEqual(fields, expected.get(entry.content));
				assert.equal(conflict, id, `copying ${JSON.stringify(entry.content)} again is not recognized`);

				const old = before.entries.find((e) => e.id === id)!;
				assert.equal(datetime, old.datetime);
				assert.equal(entry.content, old.content);
			}

			// Opened a second time, the history is not migrated again
			assert.deepEqual(run(db, []).entries, entries);
		});
	},
);

// Fragments where an escaping bug would show
const fragment = fc.oneof(
	fc.constantFrom(
		'\\',
		'\\\\',
		"'",
		"''",
		'"',
		'\\"',
		'\n',
		'\r\n',
		'\t',
		'NULL',
		'%',
		'_',
		'😀',
		'ä',
		'##x::string',
	),
	fc.string({ unit: 'grapheme', maxLength: 8 }),
);
const text = fc
	.array(fragment, { minLength: 1, maxLength: 12 })
	.map((parts) => parts.join(''))
	.filter((s) => !s.includes('\0'));

test('any text is stored as it was copied and recognized when copied again', { skip }, () => {
	fc.assert(
		fc.property(fc.uniqueArray(text, { minLength: 1, maxLength: 20 }), (texts) =>
			inScratch((db) => {
				const ops: Op[] = texts.map((content) => ({ insert: { type: 'Text', content } }));
				ops.push(...texts.map((content) => ({ update: { content, property: 'title', value: content } })));

				const { entries, errors } = run(db, ops);
				assert.deepEqual(errors, []);
				assert.deepEqual(entries.map((e) => e.content).sort(), [...texts].sort());
				for (const entry of entries) {
					assert.equal(entry.title, entry.content);
					assert.equal(entry.conflict, entry.id);
				}
			}),
		),
		{ numRuns: 4 },
	);
});

// The dialog drops the entries deleteOldest() reports; one it deleted without reporting stays in the dialog until the
// next screen unlock. Each copy is inserted and then trims the history, as ClipboardEntryTracker.insert() does, and
// the copies come 40 ms apart, so some land while an earlier copy's trim is under way.
test('trimming the history to its length reports every entry it deleted, while copies go on', { skip }, () => {
	inScratch((db) => {
		const copies: Op[] = Array.from({ length: 16 }, (_, i) => ({
			sequence: [
				{ wait: i * 40 },
				{ insert: { type: 'Text', content: `copy ${i}` } },
				{ deleteOldest: { offset: 5 } },
			],
		}));
		const { entries, errors, inserted, deleted } = run(db, [{ together: copies }, { deleteOldest: { offset: 5 } }]);

		assert.deepEqual(errors, []);
		assert.equal(entries.length, 5);
		const kept = new Set(entries.map((e) => e.id));
		assert.deepEqual(
			[...new Set(deleted)].sort((a, b) => a - b),
			inserted.filter((id) => !kept.has(id)).sort((a, b) => a - b),
		);
	});
});
