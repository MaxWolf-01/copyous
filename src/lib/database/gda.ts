import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import type Gda from 'gi://Gda';
import type Gda5 from 'gi://Gda?version=5.0';
import type Gda6 from 'gi://Gda?version=6.0';
import Gio from 'gi://Gio';

import CopyousExtension from '../../extension.js';
import { ItemType, getDataPath } from '../common/constants.js';
import { ClipboardHistory } from '../common/settings.js';
import { ClipboardEntry, Database, Metadata } from './database.js';

const DATABASE_VERSION = 3;

// Never write a value into the SQL text: libgda stores it with every backslash doubled, and holds native memory in
// proportion to it. Values are bound to the ##name::type parameters of statements parsed once per connection.
const UNPROTECTED = 'NOT (pinned OR tag IS NOT NULL)';
const COPY_OF = `dup.literal IS NULL AND dup.type = '~' || clipboard.type
	AND substr(dup.content, length(dup.id) + 2) = clipboard.content`;
const halved = (column: string) => `replace(${column}, char(92) || char(92), char(92))`;
const BEYOND_LENGTH = `SELECT id FROM clipboard WHERE ${UNPROTECTED} ORDER BY datetime DESC LIMIT -1 OFFSET ##offset::gint`;
const OLDEST = `SELECT id FROM clipboard WHERE ${UNPROTECTED}
	AND (id IN (${BEYOND_LENGTH}) OR datetime < DATETIME('now', ##age::string))`;

const SQL = {
	createVersionTable: `CREATE TABLE IF NOT EXISTS 'clipboard_version' (
		'id'      integer PRIMARY KEY CHECK (id = 1),
		'version' integer
	)`,
	selectVersion: 'SELECT version FROM clipboard_version',
	insertVersion: 'INSERT OR IGNORE INTO clipboard_version (id, version) VALUES (1, 0)',
	updateVersion: 'UPDATE clipboard_version SET version = ##version::gint',
	createTable: `CREATE TABLE IF NOT EXISTS 'clipboard' (
		'id'       integer   NOT NULL UNIQUE PRIMARY KEY AUTOINCREMENT,
		'type'     text      NOT NULL,
		'content'  text      NOT NULL,
		'pinned'   boolean   NOT NULL,
		'tag'      text,
		'datetime' timestamp NOT NULL,
		'metadata' text,
		UNIQUE ('type', 'content')
	)`,
	addTitle: `ALTER TABLE 'clipboard' ADD COLUMN 'title' text`,
	// Set on every row stored as it was copied. A row without it was stored by a build before version 3, which
	// doubles every backslash, maybe after this one ran: such a build sets the version back to 2. A text such a build
	// edits in a row stored with the column set stays doubled.
	addLiteral: `ALTER TABLE 'clipboard' ADD COLUMN 'literal' boolean`,
	// Halving the backslashes of the rows without it, in three steps, since two contents that differ only in how
	// many backslashes they have would collide halfway: each first gets a type and content no other row can have.
	// A row that halves into an entry already stored is a copy of it, and goes, its pin and tag passed on to that
	// entry. char(92) is a backslash.
	setAsideDoubled: `UPDATE clipboard SET type = '~' || type, content = id || ':' || ${halved('content')}
		WHERE literal IS NULL`,
	keepCopiesPins: `UPDATE clipboard SET
		pinned = pinned OR coalesce((SELECT max(dup.pinned) FROM clipboard AS dup WHERE ${COPY_OF}), 0),
		tag = coalesce(tag, (SELECT max(dup.tag) FROM clipboard AS dup WHERE ${COPY_OF}))
		WHERE literal`,
	deleteCopies: `DELETE FROM clipboard WHERE literal IS NULL AND substr(content, length(id) + 2) IN
		(SELECT kept.content FROM clipboard AS kept WHERE kept.literal AND '~' || kept.type = clipboard.type)`,
	restoreHalved: `UPDATE OR IGNORE clipboard SET
		type = substr(type, 2), content = substr(content, length(id) + 2),
		title = ${halved('title')}, metadata = ${halved('metadata')}, literal = 1
		WHERE literal IS NULL`,
	deleteLeftCopies: 'DELETE FROM clipboard WHERE literal IS NULL',
	begin: 'BEGIN',
	commit: 'COMMIT',
	rollback: 'ROLLBACK',
	entries: 'SELECT id, type, content, pinned, tag, datetime, metadata, title FROM clipboard ORDER BY datetime DESC',
	conflict: 'SELECT id FROM clipboard WHERE type = ##type::string AND content = ##content::string LIMIT 1',
	insert: `INSERT INTO clipboard (type, content, pinned, datetime, metadata, literal)
		VALUES (##type::string, ##content::string, ##pinned::boolean, ##datetime::string, ##metadata::string::null, 1)`,
	delete: 'DELETE FROM clipboard WHERE id = ##id::gint',
	selectAll: 'SELECT id FROM clipboard',
	deleteAll: 'DELETE FROM clipboard',
	selectUnprotected: `SELECT id FROM clipboard WHERE ${UNPROTECTED}`,
	deleteUnprotected: `DELETE FROM clipboard WHERE ${UNPROTECTED}`,
	selectBeyondLength: BEYOND_LENGTH,
	selectOldest: OLDEST,
} as const;

type Property = Exclude<keyof ClipboardEntry, keyof GObject.Object | 'id'>;

function updateSql(property: Property): string {
	const type = property === 'pinned' ? 'boolean' : 'string';
	return `UPDATE clipboard SET ${property} = ##value::${type}::null WHERE id = ##id::gint`;
}

type Value = string | number | boolean | null;
type Values = Record<string, Value>;
type Prepared = [Gda5.Statement, Gda5.Set | null];

interface DataModel<T> extends Omit<Gda5.DataModel, 'create_iter'> {
	create_iter(): DataModelIter<T>;
}

interface DataModelIter<T> extends Omit<Gda5.DataModelIter, 'get_value_for_field'> {
	get_value_for_field<K extends Extract<keyof T, string>>(field_name: K): T[K];
}

interface Row {
	id: number;
	type: ItemType;
	content: string;
	pinned: boolean;
	tag: ClipboardEntry['tag'];
	datetime: GLib.DateTime | Gda5.Timestamp;
	metadata: string | null;
	title: string | null;
}

function new_connection(Gda: typeof Gda5, cncString: string): Gda5.Connection {
	if (Gda.__version__ === '6.0') {
		// Gda 6
		return new Gda.Connection({
			provider: Gda.Config.get_provider('SQLite'),
			cncString,
		});
	} else {
		// Gda 5
		const conn = Gda.Connection.new_from_string('SQLite', cncString, null, Gda.ConnectionOptions.THREAD_ISOLATED);
		if (conn.cnc_string === cncString) return conn;

		// Workaround for database not being stored only in home location
		// Two <user>:<password>@ pairs are required since the first is stripped at creation and the second is stripped
		// while opening the connection.
		cncString = `:@:@${cncString}`;
		return Gda.Connection.new_from_string('SQLite', cncString, null, Gda.ConnectionOptions.THREAD_ISOLATED);
	}
}

function open_async(connection: Gda5.Connection | Gda6.Connection): Promise<boolean> {
	return new Promise((resolve, reject) => {
		if ('open_async' in connection) {
			// Gda 6
			GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
				try {
					connection.set_main_context(null, GLib.MainContext.ref_thread_default());
					connection.open_async((_cnc, _jobId, result) => resolve(result));
				} catch (error) {
					reject(error as Error);
				}

				return GLib.SOURCE_REMOVE;
			});
		} else {
			// Gda 5
			resolve(connection.open());
		}
	});
}

function bind(params: Gda5.Set | null, values: Values) {
	for (const [name, value] of Object.entries(values)) {
		const holder = params?.get_holder(name);
		if (!holder) throw new Error(`Statement has no parameter "${name}"`);

		if (value === null) {
			// SQL NULL: a value of the parameter's type that holds nothing
			const empty = new GObject.Value();
			empty.init(holder.get_g_type());
			holder.set_value(empty);
		} else {
			// GJS converts the value to a GValue of the parameter's type
			holder.set_value(value as unknown as GObject.Value);
		}
	}
}

/**
 * Gda 5 runs statements on a thread of its own; polls for the result of the one with this id until it is there or the
 * database is closed. A result never fetched stays in the connection, and a statement given up on still runs.
 */
function fetch_result(
	connection: Gda5.Connection,
	id: number,
	cancellable: Gio.Cancellable,
): Promise<[GObject.Object, Gda5.Set | null]> {
	return new Promise((resolve, reject) => {
		const timeoutId = GLib.timeout_add(GLib.PRIORITY_HIGH, 100, () => {
			try {
				const [result, lastRow] = connection.async_fetch_result(id);
				if (!result) return GLib.SOURCE_CONTINUE;
				resolve([result, lastRow]);
			} catch (error) {
				reject(error as Error);
			}

			cancellable.disconnect(cancellableId);
			return GLib.SOURCE_REMOVE;
		});

		const cancellableId = cancellable.connect(() => GLib.source_remove(timeoutId));
	});
}

/** Gda 5 runs statements on a thread of its own, and copies the bound values when one is queued */
function queue(
	Gda: typeof Gda5,
	connection: Gda5.Connection,
	[statement, params]: Prepared,
	values: Values,
	cancellable: Gio.Cancellable,
	lastRow: boolean,
): Promise<[GObject.Object, Gda5.Set | null]> {
	bind(params, values);
	const id = connection.async_statement_execute(
		statement,
		params,
		Gda.StatementModelUsage.RANDOM_ACCESS,
		null,
		lastRow,
	);
	return fetch_result(connection, id, cancellable);
}

/** Gda 6 runs statements on the main thread; runs one in an idle callback */
function on_idle<T>(run: () => T): Promise<T> {
	return new Promise((resolve, reject) => {
		GLib.idle_add(GLib.PRIORITY_HIGH, () => {
			try {
				resolve(run());
			} catch (error) {
				reject(error as Error);
			}

			return GLib.SOURCE_REMOVE;
		});
	});
}

async function execute_select<T>(
	Gda: typeof Gda5 | typeof Gda6,
	connection: Gda5.Connection | Gda6.Connection,
	[statement, params]: Prepared,
	values: Values,
	cancellable: Gio.Cancellable,
): Promise<DataModel<T>> {
	if ('async_statement_execute' in connection) {
		const [result] = await queue(Gda as typeof Gda5, connection, [statement, params], values, cancellable, false);
		if (!(result instanceof Gda.DataModel)) throw new Error('Statement is not a selection statement');
		return result as unknown as DataModel<T>;
	}

	return on_idle(() => {
		bind(params, values);
		const model = connection.statement_execute_select(
			statement as unknown as Gda6.Statement,
			params as unknown as Gda6.Set | null,
		);
		return model as unknown as DataModel<T>;
	});
}

async function execute_non_select(
	Gda: typeof Gda5 | typeof Gda6,
	connection: Gda5.Connection | Gda6.Connection,
	[statement, params]: Prepared,
	values: Values,
	cancellable: Gio.Cancellable,
	lastRow: boolean,
): Promise<[number, Gda5.Set | Gda6.Set | null]> {
	if ('async_statement_execute' in connection) {
		const [result, row] = await queue(
			Gda as typeof Gda5,
			connection,
			[statement, params],
			values,
			cancellable,
			lastRow,
		);
		if (!(result instanceof Gda.Set)) throw new Error('Statement is a selection statement');
		const rows = result.get_holder_value('IMPACTED_ROWS') as number | null;
		return [rows ?? -2, row];
	}

	return on_idle(() => {
		bind(params, values);
		return connection.statement_execute_non_select(
			statement as unknown as Gda6.Statement,
			params as unknown as Gda6.Set | null,
		);
	});
}

/**
 * Reads a result and disposes of it. A result keeps its statement alive until it is finalized, which GJS leaves to the
 * garbage collector, and a connection closed while one is alive never closes its SQLite database: every disable would
 * keep one, its page cache included. Only the result: GJS crashes finalizing a disposed iterator or GdaSet.
 */
function read<T, R>(model: DataModel<T>, rows: (iter: DataModelIter<T>) => R): R {
	try {
		return rows(model.create_iter());
	} finally {
		model.run_dispose();
	}
}

function ids(iter: DataModelIter<{ id: number }>): number[] {
	const result: number[] = [];
	while (iter.move_next()) {
		result.push(iter.get_value_for_field('id'));
	}
	return result;
}

function convert_datetime(datetime: GLib.DateTime): string {
	return datetime.to_utc()!.format('%Y-%m-%d %H:%M:%S')!;
}

/**
 * Database with Gda backend
 */
export class GdaDatabase implements Database {
	private readonly _Gda: typeof Gda;
	private readonly _connection: Gda.Connection;
	private readonly _cancellable: Gio.Cancellable = new Gio.Cancellable();
	private readonly _statements: Map<string, Prepared> = new Map();

	constructor(
		private ext: CopyousExtension,
		gda: typeof Gda,
		file: Gio.File | null,
	) {
		this._Gda = gda;

		let cncString: string;
		if (file) {
			const dir = file.get_parent() ?? getDataPath(ext);
			if (!dir.query_exists(null)) {
				dir.make_directory_with_parents(null);
			}

			const fileName = file.get_basename()?.replace(/\.db$/, '') ?? 'clipboard';
			cncString = `DB_DIR=${dir.get_path()};DB_NAME=${fileName}`;
		} else {
			cncString = 'DB_NAME=:memory:';
		}

		// Establish connection
		this._connection = new_connection(this._Gda, cncString);
	}

	private prepared(sql: string): Prepared {
		let prepared = this._statements.get(sql);
		if (!prepared) {
			prepared = this._connection.parse_sql_string(sql);
			this._statements.set(sql, prepared);
		}
		return prepared;
	}

	private async select<T, R>(sql: string, values: Values, rows: (iter: DataModelIter<T>) => R): Promise<R> {
		return read(
			await execute_select<T>(this._Gda, this._connection, this.prepared(sql), values, this._cancellable),
			rows,
		);
	}

	private execute(sql: string, values: Values = {}, lastRow: boolean = false) {
		return execute_non_select(this._Gda, this._connection, this.prepared(sql), values, this._cancellable, lastRow);
	}

	public async init(): Promise<void> {
		await open_async(this._connection);
		this.ext.logger.info('Opened database connection');

		await this.execute(SQL.createVersionTable);

		let version = await this.select<{ version: number }, number | null>(SQL.selectVersion, {}, (iter) =>
			iter.move_next() ? iter.get_value_for_field('version') : null,
		);
		if (version === null) {
			version = 0;
			await this.execute(SQL.insertVersion);
		}

		if (version === DATABASE_VERSION) return;

		await this.execute(SQL.begin);
		try {
			switch (version) {
				case 0:
					await this.execute(SQL.createTable);
				/* falls through */
				case 1:
					await this.addColumn(SQL.addTitle);
				/* falls through */
				case 2:
					await this.addColumn(SQL.addLiteral);
					await this.execute(SQL.setAsideDoubled);
					await this.execute(SQL.keepCopiesPins);
					await this.execute(SQL.deleteCopies);
					await this.execute(SQL.restoreHalved);
					await this.execute(SQL.deleteLeftCopies);
			}
			await this.execute(SQL.updateVersion, { version: DATABASE_VERSION });
			await this.execute(SQL.commit);
		} catch (e) {
			await this.execute(SQL.rollback);
			throw e;
		}

		this.ext.logger.log(`Migrated database version from ${version} to ${DATABASE_VERSION}.`);
	}

	/** Adds a column, unless an earlier run of the same migration did */
	private async addColumn(sql: string): Promise<void> {
		try {
			await this.execute(sql);
		} catch (e) {
			if (!String(e).includes('duplicate column')) throw e;
		}
	}

	public async clear(history: ClipboardHistory): Promise<number[]> {
		try {
			if (history === ClipboardHistory.KeepAll) {
				return [];
			}

			const keep = history === ClipboardHistory.KeepPinnedAndTagged;
			const deleted = await this.select(keep ? SQL.selectUnprotected : SQL.selectAll, {}, ids);
			if (deleted.length > 0) {
				await this.execute(keep ? SQL.deleteUnprotected : SQL.deleteAll);
			}

			return deleted;
		} catch (e) {
			this.ext.logger.error('Failed to clear clipboard', e);
		}

		return [];
	}

	public close(): Promise<void> {
		this._connection.close();
		this._cancellable.cancel();
		this._statements.clear();
		return Promise.resolve();
	}

	public async entries(): Promise<ClipboardEntry[]> {
		try {
			return await this.select<Row, ClipboardEntry[]>(SQL.entries, {}, (iter) => this.readEntries(iter));
		} catch (e) {
			this.ext.logger.error('Failed to get clipboard entries', e);
		}

		return [];
	}

	private readEntries(iter: DataModelIter<Row>): ClipboardEntry[] {
		const entries: ClipboardEntry[] = [];
		while (iter.move_next()) {
			const id = iter.get_value_for_field('id');
			const type = iter.get_value_for_field('type');
			const content = iter.get_value_for_field('content');
			const pinned = iter.get_value_for_field('pinned');
			const tag = iter.get_value_for_field('tag');
			let datetime = iter.get_value_for_field('datetime');
			const metadata = iter.get_value_for_field('metadata');
			const title = iter.get_value_for_field('title') ?? '';

			if ('Timestamp' in this._Gda && datetime instanceof this._Gda.Timestamp) {
				const timezone = GLib.TimeZone.new_offset(datetime.timezone);
				datetime = GLib.DateTime.new(
					timezone,
					datetime.year,
					datetime.month,
					datetime.day,
					datetime.hour,
					datetime.minute,
					datetime.second,
				);
			}

			let metadataObj: Metadata | null = null;
			if (metadata) {
				try {
					const json = JSON.parse(metadata) as object | null;
					if (json) {
						metadataObj = json as Metadata;
					}
				} catch {
					this.ext.logger.error('Failed to parse metadata');
				}
			}

			entries.push(
				new ClipboardEntry(id, type, content, pinned, tag, datetime as GLib.DateTime, metadataObj, title),
			);
		}

		return entries;
	}

	public async selectConflict(entry: ClipboardEntry | { type: ItemType; content: string }): Promise<number | null> {
		try {
			const [id] = await this.select(SQL.conflict, { type: entry.type, content: entry.content }, ids);
			return id ?? null;
		} catch (e) {
			this.ext.logger.error('Failed to select conflicting entry', e);
		}

		return null;
	}

	public async insert(
		type: ItemType,
		content: string,
		metadata: Metadata | null = null,
	): Promise<ClipboardEntry | null> {
		try {
			const datetime = GLib.DateTime.new_now_utc();
			const values = {
				type,
				content,
				pinned: false,
				datetime: convert_datetime(datetime),
				metadata: metadata ? JSON.stringify(metadata) : null,
			};
			const [, row] = await this.execute(SQL.insert, values, true);
			const id = row?.get_nth_holder(0).get_value() as unknown as number;
			if (id == null) return null;

			return new ClipboardEntry(id, type, content, false, null, datetime, metadata);
		} catch (e) {
			this.ext.logger.error('Failed to insert entry', e);
		}

		return null;
	}

	public async updateProperty<K extends Property>(entry: ClipboardEntry, property: K): Promise<number> {
		try {
			let value = (entry[property] as Value | undefined) ?? null;
			if (property === 'metadata') value = JSON.stringify(entry['metadata']);
			else if (property === 'datetime') value = convert_datetime(entry['datetime']);

			const [rows] = await this.execute(updateSql(property), { value, id: entry.id });
			if (rows !== -1 || (property !== 'type' && property !== 'content')) {
				return -1; // success
			}

			// Return the id of the conflicting entry
			const id = await this.selectConflict(entry);
			return id ?? -1;
		} catch (e) {
			this.ext.logger.error(`Failed to update property "${property}" for entry ${entry.id}`, e);
		}

		return -1;
	}

	public async delete(entry: ClipboardEntry): Promise<boolean> {
		try {
			const [result] = await this.execute(SQL.delete, { id: entry.id });
			return result > 0;
		} catch (e) {
			this.ext.logger.error(`Failed to delete entry ${entry.id}`, e);
		}

		return false;
	}

	public async deleteOldest(offset: number, olderThanMinutes: number): Promise<number[]> {
		try {
			const deleted =
				olderThanMinutes > 0
					? await this.select(SQL.selectOldest, { offset, age: `-${olderThanMinutes} minutes` }, ids)
					: await this.select(SQL.selectBeyondLength, { offset }, ids);

			// Each row selected, and no other. A DELETE with the same WHERE would also take a row that a copy pushed
			// beyond the history length meanwhile, unreported, and its item would stay in the dialog.
			const results = await Promise.allSettled(deleted.map((id) => this.execute(SQL.delete, { id })));
			for (const result of results) {
				if (result.status === 'rejected') this.ext.logger.error('Failed to delete an old entry', result.reason);
			}

			return deleted.filter((_, i) => results[i]!.status === 'fulfilled');
		} catch (e) {
			this.ext.logger.error('Failed to delete oldest entries', e);
		}

		return [];
	}
}
