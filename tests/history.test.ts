/**
 * The SQLite history, through the build's GdaDatabase in plain gjs (tests/history/driver.js). Needs `make` to have
 * compiled dist/, gjs and libgda 5 with its SQLite provider; skipped where gjs cannot load them.
 *
 * tests/history/v2.db is a version 2 history: written from v2-script.json by Copyous with database version 2, which
 * stored every backslash doubled. v2-read.json is what that build read back from it:
 *
 *     gjs -m tests/history/driver.js <dist/ of fork commit e700586> v2.db v2-script.json > v2-read.json
 */
import fc from 'fast-check';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

const ROOT = resolve(import.meta.dirname, '..');
const DIST = join(ROOT, 'dist');
const HERE = join(ROOT, 'tests', 'history');

/** An entry as the driver reads it back, with the id selectConflict() finds for its type and content */
interface ReadBack {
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
	| { delete: { content: string } }
	| { deleteOldest: { offset: number; olderThanMinutes?: number } }
	/** ClipboardHistory: 0 clears everything, 1 keeps pinned and tagged entries */
	| { clear: { history: 0 | 1 } }
	/** Started at once, as copies in quick succession are */
	| { together: Op[] };

interface Result {
	entries: ReadBack[];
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

/** Runs ops on the history database, whose directory holds the script beside it */
function run(database: string, ops: Op[]): Result {
	const script = `${database}.json`;
	writeFileSync(script, JSON.stringify(ops));
	const out = execFileSync('gjs', ['-m', join(HERE, 'driver.js'), DIST, database, script], { encoding: 'utf8', env });
	return JSON.parse(out) as Result;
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

/** What a script wrote, per content: the entries as copied, edited, pinned and tagged */
function written(ops: Op[]): Map<string, Omit<ReadBack, 'id' | 'datetime' | 'conflict'>> {
	const entries = new Map<string, Omit<ReadBack, 'id' | 'datetime' | 'conflict'>>();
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

/** The ids a run trimmed, by what it inserted and what is left */
function trimmed({ entries, inserted }: Result): number[] {
	const kept = new Set(entries.map((e) => e.id));
	return inserted.filter((id) => !kept.has(id)).sort((a, b) => a - b);
}

const sorted = (ids: number[]) => [...ids].sort((a, b) => a - b);

/**
 * Writes texts into a history the way Copyous with database version 2 did: every backslash doubled, and the version
 * set to 2. The table is v2.db's, which that build created.
 */
function writeAsVersion2(db: string, texts: string[]): void {
	const sqlite = new DatabaseSync(db);
	try {
		sqlite.exec('UPDATE clipboard_version SET version = 2');
		const insert = sqlite.prepare(
			`INSERT INTO clipboard (type, content, pinned, datetime, title) VALUES ('Text', ?, 0, '2026-01-01 00:00:00', ?)`,
		);
		for (const text of texts) {
			const doubled = text.replaceAll('\\', '\\\\');
			insert.run(doubled, doubled);
		}
	} finally {
		sqlite.close();
	}
}

/** An empty version 2 history */
function emptyVersion2(db: string): void {
	copyFileSync(join(HERE, 'v2.db'), db);
	const sqlite = new DatabaseSync(db);
	sqlite.exec('DELETE FROM clipboard');
	sqlite.close();
}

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

/**
 * Texts, and before them, for each with a backslash, the same text with its backslashes doubled: stored first, the
 * doubled one halves into what the other is stored as, until that is halved too
 */
const pairedTexts = fc.uniqueArray(text, { minLength: 1, maxLength: 10 }).map((unique) => {
	const doubled = unique.filter((t) => t.includes('\\')).map((t) => t.replaceAll('\\', '\\\\'));
	return [...new Set([...doubled, ...unique])];
});

test('a version 2 history reads back as it was copied, and copying an entry again is recognized', { skip }, () => {
	const ops = fixture<Op[]>('v2-script.json');
	const before = fixture<{ entries: ReadBack[] }>('v2-read.json');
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
			assert.equal(datetime, before.entries.find((e) => e.id === id)!.datetime);
		}

		// Opened a second time, the history is not migrated again
		assert.deepEqual(run(db, []).entries, entries);
	});
});

test('any version 2 history reads back as it was copied, texts that differ only in backslashes too', { skip }, () => {
	fc.assert(
		fc.property(pairedTexts, (texts) =>
			inScratch((db) => {
				emptyVersion2(db);
				writeAsVersion2(db, texts);

				const { entries, errors } = run(db, []);
				assert.deepEqual(errors, []);
				assert.deepEqual(entries.map((e) => e.content).sort(), [...texts].sort());
				for (const entry of entries) {
					assert.equal(entry.title, entry.content);
					assert.equal(entry.conflict, entry.id);
				}
			}),
		),
		{ numRuns: 3 },
	);
});

// An update of the extension from extensions.gnome.org, or a reinstalled older build, is Copyous with database
// version 2 again: it stores new copies doubled, sets the version back to 2, and stores a copy of an entry this build
// stored as a new entry, since its doubled content does not match.
test('a history a version 2 build wrote to after this one reads back as it was copied', { skip }, () => {
	fc.assert(
		fc.property(pairedTexts, pairedTexts, (now, then) =>
			inScratch((db) => {
				run(
					db,
					now.map((content) => ({ insert: { type: 'Text', content } })),
				);
				writeAsVersion2(db, then);

				const { entries, errors } = run(db, []);
				assert.deepEqual(errors, []);
				const contents = new Set([...now, ...then]);
				assert.deepEqual(entries.map((e) => e.content).sort(), [...contents].sort());
				for (const entry of entries) assert.equal(entry.conflict, entry.id);
			}),
		),
		{ numRuns: 3 },
	);
});

test(
	'a copy a version 2 build stored, pinned and tagged, passes its pin and tag to the entry it copies',
	{ skip },
	() => {
		inScratch((db) => {
			run(db, [{ insert: { type: 'Text', content: 'C:\\Users' } }]);
			const sqlite = new DatabaseSync(db);
			sqlite.exec('UPDATE clipboard_version SET version = 2');
			sqlite
				.prepare(
					`INSERT INTO clipboard (type, content, pinned, tag, datetime) VALUES ('Text', ?, 1, 'red', '2026-01-01 00:00:00')`,
				)
				.run('C:\\\\Users');
			sqlite.close();

			const { entries, errors } = run(db, []);
			assert.deepEqual(errors, []);
			assert.deepEqual(
				entries.map(({ content, pinned, tag }) => ({ content, pinned, tag })),
				[{ content: 'C:\\Users', pinned: true, tag: 'red' }],
			);
		});
	},
);

test('any text is stored as it was copied, tagged and untagged, and recognized when copied again', { skip }, () => {
	fc.assert(
		fc.property(fc.uniqueArray(text, { minLength: 1, maxLength: 8 }), (texts) =>
			inScratch((db) => {
				const ops: Op[] = texts.map((content) => ({ insert: { type: 'Text', content } }));
				for (const content of texts) {
					ops.push({ update: { content, property: 'title', value: content } });
					ops.push({ update: { content, property: 'tag', value: 'red' } });
					ops.push({ update: { content, property: 'tag', value: null } });
				}
				// Untagged, every entry is trimmed like any other
				ops.push({ deleteOldest: { offset: 0 } });

				const result = run(db, ops);
				assert.deepEqual(result.errors, []);
				assert.deepEqual(result.entries, []);
				assert.deepEqual(sorted(result.deleted), sorted(result.inserted));

				const { entries } = run(
					db,
					texts.map((content) => ({ insert: { type: 'Text', content } })),
				);
				assert.deepEqual(entries.map((e) => e.content).sort(), [...texts].sort());
				for (const entry of entries) assert.equal(entry.conflict, entry.id);
			}),
		),
		{ numRuns: 3 },
	);
});

// The dialog drops the entries deleteOldest() reports, and one it deleted without reporting keeps its item in the
// dialog until the next screen unlock. A copy that arrives while a trim is under way lands between the trim's select
// and its deletes: Gda 5 runs the statements in the order they are queued.
test('trimming the history to its length reports every entry it deleted, while copies arrive', { skip }, () => {
	inScratch((db) => {
		const ops: Op[] = Array.from({ length: 6 }, (_, i) => ({ insert: { type: 'Text', content: `copy ${i}` } }));
		for (let i = 6; i < 10; i++) {
			ops.push({
				together: [{ deleteOldest: { offset: 5 } }, { insert: { type: 'Text', content: `copy ${i}` } }],
			});
		}
		ops.push({ deleteOldest: { offset: 5 } });

		const result = run(db, ops);
		assert.deepEqual(result.errors, []);
		assert.equal(result.entries.length, 5);
		assert.deepEqual(sorted(result.deleted), trimmed(result));
	});
});

test('entries older than the history time are trimmed, pinned and tagged ones kept', { skip }, () => {
	inScratch((db) => {
		const old = new Date(Date.now() - 2 * 3600 * 1000).toISOString().replace(/\.\d+Z$/, 'Z');
		const ops: Op[] = ['new', 'old', 'old pinned', 'old tagged'].map((content) => ({
			insert: { type: 'Text', content },
		}));
		for (const content of ['old', 'old pinned', 'old tagged']) {
			ops.push({ update: { content, property: 'datetime', value: old } });
		}
		ops.push({ update: { content: 'old pinned', property: 'pinned', value: true } });
		ops.push({ update: { content: 'old tagged', property: 'tag', value: 'blue' } });
		ops.push({ deleteOldest: { offset: 100, olderThanMinutes: 60 } });

		const result = run(db, ops);
		assert.deepEqual(result.errors, []);
		assert.deepEqual(result.entries.map((e) => e.content).sort(), ['new', 'old pinned', 'old tagged']);
		assert.deepEqual(sorted(result.deleted), trimmed(result));
	});
});

test(
	'clearing the history keeps pinned and tagged entries when asked to, and a deleted entry is gone',
	{ skip },
	() => {
		inScratch((db) => {
			const ops: Op[] = ['a', 'pinned', 'tagged', 'deleted'].map((content) => ({
				insert: { type: 'Text', content },
			}));
			ops.push({ update: { content: 'pinned', property: 'pinned', value: true } });
			ops.push({ update: { content: 'tagged', property: 'tag', value: 'green' } });
			ops.push({ delete: { content: 'deleted' } });
			ops.push({ clear: { history: 1 } });

			const kept = run(db, ops);
			assert.deepEqual(kept.errors, []);
			assert.deepEqual(kept.entries.map((e) => e.content).sort(), ['pinned', 'tagged']);
			assert.deepEqual(kept.deleted, [kept.inserted[0]]);

			const cleared = run(db, [{ clear: { history: 0 } }]);
			assert.deepEqual(cleared.entries, []);
			assert.deepEqual(sorted(cleared.deleted), sorted(kept.entries.map((e) => e.id)));
		});
	},
);
