// Runs a script of operations against a Copyous history database through a build's GdaDatabase, in plain gjs.
//
//     gjs -m tests/history/driver.js <build dir> <database file> <script.json>
//
// The script is a list of operations, applied in order; `Op` in tests/history.test.ts lists them. An entry is named
// by its content. Prints, as JSON: every entry entries() reads back, and for each the id selectConflict finds for
// its type and content, which is how Copyous recognizes a copy of something already in the history; the ids insert()
// returned, and those deleteOldest() and clear() returned.
import GLib from 'gi://GLib';
import Gda from 'gi://Gda?version=5.0';
import Gio from 'gi://Gio';

const [build, database, script] = ARGV;
const { GdaDatabase } = await import(Gio.File.new_for_path(`${build}/lib/database/gda.js`).get_uri());

const errors = [];
const ext = {
	logger: {
		info() {},
		log() {},
		warn() {},
		error: (...args) => errors.push(args.join(' ')),
	},
};

const db = new GdaDatabase(ext, Gda, Gio.File.new_for_path(database));
await db.init();

const inserted = [];
const deleted = [];

async function entry(content) {
	const found = (await db.entries()).find((e) => e.content === content);
	if (!found) throw new Error(`No entry ${JSON.stringify(content)}`);
	return found;
}

async function apply(op) {
	if ('insert' in op) {
		const { type, content, metadata } = op.insert;
		const added = await db.insert(type, content, metadata ?? null);
		if (added) inserted.push(added.id);
	} else if ('update' in op) {
		const { content, property, value } = op.update;
		const updated = await entry(content);
		updated[property] = property === 'datetime' ? GLib.DateTime.new_from_iso8601(value, null) : value;
		await db.updateProperty(updated, property);
	} else if ('delete' in op) {
		await db.delete(await entry(op.delete.content));
	} else if ('deleteOldest' in op) {
		const { offset, olderThanMinutes } = op.deleteOldest;
		deleted.push(...(await db.deleteOldest(offset, olderThanMinutes ?? 0)));
	} else if ('clear' in op) {
		deleted.push(...(await db.clear(op.clear.history)));
	} else if ('together' in op) {
		await Promise.all(op.together.map(apply));
	} else {
		throw new Error(`Unknown operation ${JSON.stringify(op)}`);
	}
}

const [, bytes] = GLib.file_get_contents(script);
for (const op of JSON.parse(new TextDecoder().decode(bytes))) {
	await apply(op);
}

const entries = [];
for (const e of await db.entries()) {
	entries.push({
		id: e.id,
		type: e.type,
		content: e.content,
		pinned: e.pinned,
		tag: e.tag,
		datetime: e.datetime.to_utc().format_iso8601(),
		metadata: e.metadata,
		title: e.title,
		conflict: await db.selectConflict({ type: e.type, content: e.content }),
	});
}
await db.close();

print(JSON.stringify({ entries, errors, inserted, deleted }));
