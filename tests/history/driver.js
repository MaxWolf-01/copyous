// Runs a script of operations against a Copyous history database through a build's GdaDatabase, in plain gjs.
//
//     gjs -m tests/history/driver.js <build dir> <database file> <script.json>
//
// The script is a list of operations, applied in order:
//
//     {"insert": {"type": str, "content": str, "metadata": object | null}}
//     {"update": {"content": str, "property": str, "value": any}}   the entry with that content
//
// Prints, as JSON: every entry entries() reads back, and for each the id selectConflict finds for its type and
// content, which is how Copyous recognizes a copy of something already in the history.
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

const [, bytes] = GLib.file_get_contents(script);
for (const op of JSON.parse(new TextDecoder().decode(bytes))) {
	if (op.insert) {
		const { type, content, metadata } = op.insert;
		await db.insert(type, content, metadata ?? null);
	} else if (op.update) {
		const { content, property, value } = op.update;
		const entry = (await db.entries()).find((e) => e.content === content);
		entry[property] = property === 'datetime' ? GLib.DateTime.new_from_iso8601(value, null) : value;
		await db.updateProperty(entry, property);
	}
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

print(JSON.stringify({ entries, errors }));
