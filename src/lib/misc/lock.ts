import Gio from 'gi://Gio';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

/** What Copyous reads of gnome-shell's session mode (js/ui/sessionMode.js), which @girs/gnome-shell types as any */
interface SessionMode {
	readonly isLocked: boolean;
	connectObject(signal: 'updated', handler: () => void, owner: object): void;
	disconnectObject(owner: object): void;
}

export const sessionMode = Main.sessionMode as SessionMode;

/** Wraps a handler, which does nothing while the screen is locked */
export function unlocked<A extends unknown[]>(fn: (...args: A) => unknown): (...args: A) => void {
	return (...args) => {
		if (!sessionMode.isLocked) fn(...args);
	};
}

/**
 * Watches a file, or a directory's entries, while the screen is unlocked, and holds no monitor while it is locked.
 * A change made while the screen was locked is reported once at unlock, as CHANGES_DONE_HINT.
 */
export class UnlockedFileMonitor {
	private _monitor: Gio.FileMonitor | null = null;
	/** The file's etag when its monitor stopped, null where it did not exist */
	private _etagAtLock: string | null | undefined;

	constructor(
		private readonly _file: Gio.File,
		private readonly _directory: boolean,
		private readonly _changed: (event: Gio.FileMonitorEvent) => unknown,
	) {
		sessionMode.connectObject('updated', this._sync.bind(this), this);
		this._sync();
	}

	private _sync() {
		if (sessionMode.isLocked) this._stop();
		else this._start();
	}

	private _start() {
		if (this._monitor) return;

		const flags = Gio.FileMonitorFlags.NONE;
		this._monitor = this._directory ? this._file.monitor_directory(flags, null) : this._file.monitor(flags, null);
		this._monitor.connect('changed', (_monitor, _file, _otherFile, event) => this._changed(event));

		if (this._etagAtLock !== undefined && this._etagAtLock !== etag(this._file)) {
			this._changed(Gio.FileMonitorEvent.CHANGES_DONE_HINT);
		}
		this._etagAtLock = undefined;
	}

	private _stop() {
		if (!this._monitor) return;

		this._monitor.cancel();
		this._monitor = null;
		this._etagAtLock = etag(this._file);
	}

	public destroy() {
		sessionMode.disconnectObject(this);
		this._monitor?.cancel();
		this._monitor = null;
	}
}

function etag(file: Gio.File): string | null {
	try {
		return file.query_info(Gio.FILE_ATTRIBUTE_ETAG_VALUE, Gio.FileQueryInfoFlags.NONE, null).get_etag();
	} catch {
		return null;
	}
}
