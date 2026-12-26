import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup';

import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

import type CopyousExtension from '../../extension.js';
import { UserAgent, getCachePath } from '../common/constants.js';
import { LinkMetadata } from '../database/database.js';

Gio._promisify(Soup.Session.prototype, 'send_async');
Gio._promisify(Gio.File.prototype, 'replace_contents_async');
Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async');

// The server of a copied link chooses how much it sends, and the shell holds it
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_TEXT_CHARS = 1000;
const TIMEOUT_SECONDS = 15;

/** The first `max` bytes of a response, and whether that is all of it */
async function readAtMost(
	stream: Gio.InputStream,
	max: number,
	cancellable: Gio.Cancellable,
): Promise<[data: Uint8Array, complete: boolean]> {
	const chunks: Uint8Array[] = [];
	let length = 0;
	let complete = false;
	try {
		while (length <= max) {
			// eslint-disable-next-line no-await-in-loop
			const bytes = await stream.read_bytes_async(65536, GLib.PRIORITY_DEFAULT, cancellable);
			if (bytes.get_size() === 0) {
				complete = true;
				break;
			}
			chunks.push(bytes.toArray());
			length += bytes.get_size();
		}
	} finally {
		stream.close(null);
	}

	const data = new Uint8Array(Math.min(length, max));
	let offset = 0;
	for (const chunk of chunks) {
		data.set(chunk.subarray(0, max - offset), offset);
		offset += chunk.length;
	}
	return [data, complete];
}

export async function tryGetMetadata(
	ext: CopyousExtension,
	url: string,
	cancellable: Gio.Cancellable,
): Promise<LinkMetadata> {
	const empty: LinkMetadata = { title: null, description: null, image: null };

	let session: Soup.Session | null = null;
	try {
		// Check if URL is valid
		const uri = GLib.uri_parse(url, GLib.UriFlags.NONE);

		// Create request
		session = new Soup.Session({ user_agent: UserAgent, idle_timeout: 5, timeout: TIMEOUT_SECONDS });
		const message = Soup.Message.new_from_uri('GET', uri);
		// https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Accept
		message.request_headers.append('Accept', 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8');

		// Send request
		const response = await session.send_async(message, GLib.PRIORITY_DEFAULT, cancellable);
		if (response == null) return empty;

		// Check if the response is an image
		const [contentType] = message.response_headers.get_content_type();
		if (contentType && Gio.content_type_is_a(contentType, 'image/*')) {
			// Since the response has already been received, write image to cache
			const imagePath = getLinkImagePath(ext, url);
			if (imagePath == null) return empty;

			// Write to cache
			if (!imagePath.query_exists(cancellable)) {
				const [data, complete] = await readAtMost(response, MAX_IMAGE_BYTES, cancellable);
				if (!complete) return empty;
				await imagePath.replace_contents_async(
					data,
					null,
					false,
					Gio.FileCreateFlags.REPLACE_DESTINATION,
					cancellable,
				);
			}

			return { title: null, description: null, image: url };
		}

		// Download page
		if (!contentType || !Gio.content_type_is_a(contentType, 'text/html')) return empty;

		// The metadata is in the page's head, so the start is enough
		const [data] = await readAtMost(response, MAX_PAGE_BYTES, cancellable);

		// Extract metadata
		const text = new TextDecoder().decode(data);

		// This regex is enough for most cases without having to resort to using a HTML parser
		const metaRegex = /<meta\s+(?:property|name)="([^"]*?)"\s+content="([^"]*?)"/gm;
		const reverseMetaRegex = /<meta\s+content="([^"]*?)"\s+(?:property|name)="([^"]*?)"/gm;
		const meta: Record<string, string> = {};
		for (const match of text.matchAll(metaRegex)) meta[match[1]!] = match[2]!;
		for (const match of text.matchAll(reverseMetaRegex)) meta[match[2]!] = match[1]!;

		// Title
		let title = meta['title'] ?? meta['og:title'] ?? meta['twitter:title'] ?? null;
		if (title == null) {
			// No regex: on a title that is never closed, one backtracks for minutes, which freezes the shell
			const start = text.indexOf('<title>');
			const end = text.indexOf('</title>', start);
			if (start >= 0 && end >= 0) title = text.slice(start + '<title>'.length, end);
		}

		// Description
		let description = meta['description'] ?? meta['og:description'] ?? meta['twitter:description'] ?? null;

		// Image
		let image =
			meta['image'] ??
			meta['og:image'] ??
			meta['og:image:url'] ??
			meta['og:image:secure_url'] ??
			meta['twitter:image'] ??
			null;
		if (image) {
			try {
				// Resolve relative image paths
				image = uri.parse_relative(image, GLib.UriFlags.NONE).to_string();
			} catch {
				image = null;
			}
		}

		// Escape
		title = title ? decodeHtml(title).trim().slice(0, MAX_TEXT_CHARS) : null;
		description = description ? decodeHtml(description).trim().slice(0, MAX_TEXT_CHARS) : null;

		return { title: title, description: description, image: image };
	} catch (err) {
		ext.logger.error('Failed to get metadata', err);
	} finally {
		session?.abort();
	}

	return empty;
}

function decodeHtml(html: string): string {
	return html
		.replace(/&amp;/g, '&') // Pre-check for `&amp;` to fix wrong encoding on many websites
		.replace(/&(\w+);/g, (_, s: string) => {
			switch (s) {
				case 'lt':
					return '<';
				case 'gt':
					return '>';
				case 'amp':
					return '&';
				case 'quot':
					return '"';
				case 'apos':
					return "'";
				case 'mdash':
					return '—';
				case 'ndash':
					return '–';
				default:
					return '';
			}
		})
		.replace(/&#(\d+);/g, (_, n: string) => {
			const code = +n;
			// No NUL, which ends a label's text, no half of a surrogate pair, nothing past Unicode's end
			const isCharacter = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
			return isCharacter ? String.fromCodePoint(code) : '';
		});
}

export function getLinkImagePath(ext: Extension, url: string): Gio.File | null {
	const checksum = GLib.compute_checksum_for_string(GLib.ChecksumType.MD5, url, url.length);
	if (checksum == null) return null;

	const cacheDir = getCachePath(ext);
	if (!cacheDir.query_exists(null)) cacheDir.make_directory_with_parents(null);

	return cacheDir.get_child(checksum);
}

export async function tryGetLinkImage(
	ext: CopyousExtension,
	url: string,
	cancellable: Gio.Cancellable,
): Promise<Gio.File | null> {
	let session: Soup.Session | null = null;
	try {
		// Check if URL is valid
		const uri = GLib.uri_parse(url, GLib.UriFlags.NONE);

		// Check if image is already cached
		const imagePath = getLinkImagePath(ext, url);
		if (imagePath == null) return null;
		if (imagePath.query_exists(cancellable)) return imagePath;

		// Otherwise download image
		session = new Soup.Session({ user_agent: UserAgent, idle_timeout: 5, timeout: TIMEOUT_SECONDS });
		const message = Soup.Message.new_from_uri('GET', uri);
		// https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Accept
		message.request_headers.append(
			'Accept',
			'image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5',
		);

		// Send request
		const response = await session.send_async(message, GLib.PRIORITY_DEFAULT, cancellable);
		if (response == null) return null;

		// Check if the response is an image
		const [contentType] = message.response_headers.get_content_type();
		if (contentType == null || !contentType.startsWith('image/')) return null;

		const [data, complete] = await readAtMost(response, MAX_IMAGE_BYTES, cancellable);
		if (!complete) return null;

		// Write to cache
		await imagePath.replace_contents_async(data, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, cancellable);
		return imagePath;
	} catch {
		ext.logger.error('Failed to get link image');
	} finally {
		session?.abort();
	}

	return null;
}
