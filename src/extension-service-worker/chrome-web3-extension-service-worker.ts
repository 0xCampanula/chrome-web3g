import { developmentMode } from './development-mode';
import { web3Url } from './web3-url';
import { web3Client, web3FetchResult } from './web3-request';
import { htmlProcessor, looksLikeHTML, looksLikeXMLDocument, looksLikeCSS } from './html-processor';
import { initScript } from './init-script';
import { getDeclarativeNetRequestRules, getAllPastDeclarativeNetRequestRuleIds, convertWeb3HttpsUrl } from './declarative-net-request-rules';
import { getConfig } from './config';
import { renderOptionsUrl } from './options-handler';
const { Base64 } = require('js-base64');

// Represents a request made to the extension.
interface extRequest {
	// The rewritten URL that we are serving.
	url: string;
	// The original Request, when the caller needs its method, headers, or
	// body (cross-origin proxying).
	request?: Request;
}

// Accepted types that can be served back to the user.
type httpBody = string | Uint8Array | Blob | ReadableStream;

// A function that processes an HTTP response body.
type bodyProcessor = (body: string) => string;

// A key-value dictionary of HTTP headers.
// Keys are case-insensitive.
interface httpHeaders {
	[key: string]: string
}

// Constants.
const chromeExtensionPrefix = chrome.runtime.getURL('/');
const chromeExtensionPrefixLength = chromeExtensionPrefix.length;
const web3Scheme = 'web3://';
const web3ScriptUrlScheme = 'web3scripturl://';
const web3ScriptInlineScheme = 'web3scriptinline://';
const web3ScriptInitScheme = 'web3scriptinit://';
const web3FaviconScheme = 'web3favicon://';
const web3StylesheetScheme = 'web3stylesheet://';
const httpScheme = 'http://';
const httpsScheme = 'https://';
const staticOptionsPage = 'static/options.html';
const optionsUrl = 'options';
// Query marker distinguishing a media element's raw-stream request from the
// top-level navigation that received the player page (see serveWeb3Request).
const mediaRawMarker = 'web3raw=1';
// Cache policy. HTML is rewritten per request (and may be replaced on chain at
// any time), so it must be revalidated instead of being served from the HTTP
// cache for half an hour; other resources keep the previous short lifetime.
const htmlCacheControl = 'no-cache';
const defaultCacheControl = 'max-age=1800';
// The origin all extension pages (web3:// HTML, the options page) run on. It is
// the only origin the cross-origin proxy hands out CORS grants to.
const chromeExtensionOrigin = chromeExtensionPrefix.substring(0, chromeExtensionPrefix.length - 1);
// Fixed whitelists for the cross-origin proxy: request headers the preflight
// allows, and response headers exposed to extension pages.
const corsAllowedRequestHeaders = 'content-type, authorization, x-requested-with, x-api-key, x-csrf-token';
const corsExposedResponseHeaders = 'content-type, content-length, etag, last-modified';
// Headers describing the upstream transfer that are never forwarded: the body
// we serve is rebuilt (sniffed and re-streamed, or rewritten HTML), so they
// would describe the wrong message. content-length is not listed here: the
// streaming and media (206) paths pass the body through unchanged and need it;
// rewritten bodies drop it explicitly in serveWeb3Result.
const blockedResponseHeaders = new Set<string>([
	'transfer-encoding',
	'connection',
	'keep-alive',
	'proxy-connection',
	'upgrade',
	'trailer',
	'content-encoding',
]);
// Limits for web3scripturl:// fetches of external (non-web3) scripts.
const externalScriptTimeoutMS = 15000;
const externalScriptMaxBytes = 5 * 1024 * 1024;
// HTML is rewritten in memory, so an unbounded page body would exhaust the
// worker. Past this limit the page is reported as an error instead of being
// served: forwarding it unrewritten would leave chain-controlled markup
// running on the extension origin without the injected init script.
const htmlMaxRewriteBytes = 8 * 1024 * 1024;
// CSP served with chain-supplied XML/SVG documents (see serveWeb3Request).
// "sandbox" drops the document onto an opaque origin and disables script, and
// the remaining directives keep the document from loading anything; style is
// allowed inline so an SVG keeps its appearance.
const xmlDocumentCsp = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";

// Web3 URL client.
const client = new web3Client();

// Creates an HTTP Response object with the given body, response code, and HTTP headers.
function makeResponse(body: httpBody | null, responseCode: number, headers: httpHeaders): Response {
	let responseHeaders: httpHeaders = {
		'cache-control': defaultCacheControl,
		'content-security-policy': "default-src * self blob: data: gap:; style-src * self 'unsafe-inline' blob: data: gap:; script-src * 'self' 'unsafe-eval' 'unsafe-inline' blob: data: gap:; object-src * 'self' blob: data: gap:; img-src * self 'unsafe-inline' blob: data: gap:; connect-src self * 'unsafe-inline' blob: data: gap:; frame-src * blob: data: gap:; worker-src * self blob: data: gap:;",
		'content-type': 'application/octet-stream',
	};
	for (let i in headers) {
		responseHeaders[i.toLowerCase()] = headers[i];
	}
	// Error responses describe one failed attempt (an unreachable chain, a dead
	// endpoint): caching them would keep serving the stale failure after the
	// problem is fixed.
	if (responseCode >= 400) {
		responseHeaders['cache-control'] = 'no-store';
	}
	// 204/304/205 are null-body statuses: the Response constructor throws a
	// TypeError when one of them carries a body (even an empty string).
	if (responseCode == 204 || responseCode == 205 || responseCode == 304) {
		body = null;
	}
	let responseOptions: ResponseInit = {
		'status': responseCode,
		'headers': responseHeaders,
	};
	// Response accepts string, Uint8Array, Blob and ReadableStream directly;
	// passing the body through as-is avoids an extra full-body copy.
	return new Response(body, responseOptions);
}

// Reads a stream into a string, aborting once maxBytes has been exceeded. The
// stream is canceled in every case, so an oversized or endless response cannot
// exhaust the service worker's memory.
async function readStreamTextLimited(stream: ReadableStream | null, maxBytes: number, charset = 'utf-8'): Promise<string> {
	if (stream == null) {
		return '';
	}
	const reader = stream.getReader();
	// charset controls how the (possibly non-UTF-8) upstream bytes are decoded
	// before rewriting; TextDecoder buffers partial multi-byte sequences across
	// chunks via the {stream: true} flag below.
	const decoder = new TextDecoder(charset);
	let result = '';
	let received = 0;
	try {
		while (true) {
			const read = await reader.read();
			if (read.done) {
				break;
			}
			if (read.value !== undefined && read.value !== null) {
				received += read.value.length;
				if (received > maxBytes) {
					throw new Error('response body exceeds the ' + maxBytes + ' byte limit');
				}
				result += decoder.decode(read.value, {'stream': true});
			}
		}
		result += decoder.decode();
	} finally {
		reader.cancel().catch(() => {});
	}
	return result;
}

// Reads at most maxBytes from the start of a stream for content sniffing,
// then cancels the reader. Intended for one branch of a tee'd stream.
// Returns the raw bytes: binary magic-number detection must not run through
// a UTF-8 decode (invalid sequences collapse to U+FFFD and destroy signatures).
async function readStreamPrefix(stream: ReadableStream, maxBytes: number): Promise<Uint8Array> {
	const reader = stream.getReader();
	let result = new Uint8Array(0);
	let received = 0;
	try {
		while (received < maxBytes) {
			const read = await reader.read();
			if (read.done) {
				break;
			}
			if (read.value !== undefined && read.value !== null) {
				const remaining = maxBytes - received;
				const chunk = read.value.length > remaining ? read.value.subarray(0, remaining) : read.value;
				const merged = new Uint8Array(result.length + chunk.length);
				merged.set(result, 0);
				merged.set(chunk, result.length);
				result = merged;
				received += chunk.length;
			}
		}
	} finally {
		// Cancel the sniff fork so tee() stops buffering data for it, but do
		// NOT await: per the streams spec a tee branch's cancel promise only
		// settles once BOTH branches cancel, so awaiting here deadlocks any
		// response larger than the sniff prefix (the body branch outlives us).
		reader.cancel().catch(() => {});
	}
	return result;
}

// Returns the mime type without its parameters, in lower case: chains send
// "text/html; charset=utf-8" and "TEXT/HTML" as often as the bare type, and an
// exact string compare would miss them.
function normalizeMimeType(mimeType: string | null): string {
	if (mimeType == null) {
		return '';
	}
	return mimeType.split(';')[0].trim().toLowerCase();
}

// Returns whether the chain declared an HTML mime type. Note that chunked
// storage reports text/html by default for files without a known extension,
// so this alone does not prove the payload is HTML -- but it does mean the
// browser would parse the payload as a document (a raw text/html body always
// renders), which is why such a response must never be forwarded unrewritten.
function declaresHtml(mimeType: string | null): boolean {
	const normalizedMimeType = normalizeMimeType(mimeType);
	return normalizedMimeType == 'text/html' || normalizedMimeType == 'application/xhtml+xml';
}

// Returns whether the chain declared a non-HTML XML document type. Those are
// served as authored (they cannot be rewritten), but under a sandboxing CSP:
// see the call site in serveWeb3Request.
function declaresXmlDocument(mimeType: string | null): boolean {
	const normalizedMimeType = normalizeMimeType(mimeType);
	return normalizedMimeType == 'image/svg+xml'
		|| normalizedMimeType == 'text/xml'
		|| normalizedMimeType == 'application/xml';
}

// Normalizes a charset label to one the TextDecoder constructor accepts,
// falling back to utf-8 for anything unrecognized (an unknown label would
// make TextDecoder throw and abort the whole rewrite).
function normalizeCharset(label: string | null | undefined): string {
	const candidate = (label == null ? '' : label).trim().toLowerCase();
	if (candidate == '') {
		return 'utf-8';
	}
	try {
		new TextDecoder(candidate);
		return candidate;
	} catch (e) {
		return 'utf-8';
	}
}

// Derives the character encoding of a response body so it can be decoded
// before rewriting. Checked in order: the content-type header's charset
// parameter, then a <meta charset>/http-equiv declaration in the body prefix.
// Defaults to utf-8. The prefix is scanned as Latin-1 so the ASCII charset
// name in the meta tag survives even when the body is itself non-UTF-8.
function detectCharset(bytes: Uint8Array, contentType: string | null): string {
	if (contentType != null) {
		const headerMatch = /charset\s*=\s*["']?\s*([^"';\s]+)/i.exec(contentType);
		if (headerMatch != null) {
			return normalizeCharset(headerMatch[1]);
		}
	}
	const asciiPrefix = new TextDecoder('latin1').decode(bytes);
	const metaMatch = /<meta[^>]+charset\s*=\s*["']?\s*([^"';\s>]+)/i.exec(asciiPrefix);
	if (metaMatch != null) {
		return normalizeCharset(metaMatch[1]);
	}
	return 'utf-8';
}

// Compares a fixed ASCII marker against the bytes at `start`. The magic-number
// detectors below each used to carry their own copy of this loop.
function asciiAt(bytes: Uint8Array, start: number, text: string): boolean {
	if (bytes.length < start + text.length) {
		return false;
	}
	for (let i = 0; i < text.length; i++) {
		if (bytes[start + i] != text.charCodeAt(i)) {
			return false;
		}
	}
	return true;
}

// Returns whether the given bytes are a known binary container (PDF, ZIP,
// gzip, OLE/CFB, or one of the media/image formats detected below).
function hasBinaryMagic(bytes: Uint8Array): boolean {
	if (asciiAt(bytes, 0, '%PDF-') || asciiAt(bytes, 0, 'PK\u0003\u0004') || asciiAt(bytes, 0, '\u001f\u008b')) {
		return true;
	}
	if (bytes.length >= 4 && bytes[0] == 0xD0 && bytes[1] == 0xCF && bytes[2] == 0x11 && bytes[3] == 0xE0) {
		return true;
	}
	return detectMediaMimeType(bytes) != null || detectImageMimeType(bytes) != null;
}

// Returns whether the given bytes are binary, i.e. must not be run through the
// HTML rewriter even when the chain declared text/html for them. A strict
// UTF-8 decode is deliberately NOT used as the signal: legacy text encodings
// (GBK, Shift_JIS, Latin-1) fail it while still being a page the browser
// renders, so only a NUL byte or a known binary signature counts.
function looksBinary(bytes: Uint8Array): boolean {
	for (let i = 0; i < bytes.length; i++) {
		if (bytes[i] == 0) {
			return true;
		}
	}
	return hasBinaryMagic(bytes);
}

// Detects common audio/video container formats by magic number. Used both to
// catch top-level media navigations (which must get the player page instead
// of a download) and as a content-type fallback when the chain reports none.
function detectMediaMimeType(bytes: Uint8Array): string | null {
	// MP4 family: 'ftyp' box at offset 4; the major brand distinguishes
	// audio-only files ('M4A ').
	if (asciiAt(bytes, 4, 'ftyp')) {
		return asciiAt(bytes, 8, 'M4A') ? 'audio/mp4' : 'video/mp4';
	}
	// WebM/MKV: EBML marker.
	if (bytes.length >= 4 && bytes[0] == 0x1A && bytes[1] == 0x45 && bytes[2] == 0xDF && bytes[3] == 0xA3) {
		return 'video/webm';
	}
	// Ogg container.
	if (asciiAt(bytes, 0, 'OggS')) {
		return 'application/ogg';
	}
	// WAV / AVI: RIFF containers.
	if (asciiAt(bytes, 0, 'RIFF')) {
		if (asciiAt(bytes, 8, 'WAVE')) {
			return 'audio/wav';
		}
		if (asciiAt(bytes, 8, 'AVI ')) {
			return 'video/x-msvideo';
		}
	}
	// MP3: ID3v2 tag or frame sync.
	if (asciiAt(bytes, 0, 'ID3') || (bytes.length >= 2 && bytes[0] == 0xFF && (bytes[1] & 0xE0) == 0xE0)) {
		return 'audio/mpeg';
	}
	// FLAC.
	if (asciiAt(bytes, 0, 'fLaC')) {
		return 'audio/flac';
	}
	return null;
}

// Detects common image formats by magic number, used as a content-type
// fallback for top-level navigations when the chain reports no mime type
// (browsers download anything served as application/octet-stream).
function detectImageMimeType(bytes: Uint8Array): string | null {
	if (bytes.length >= 4 && bytes[0] == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4E && bytes[3] == 0x47) {
		return 'image/png';
	}
	if (bytes.length >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF) {
		return 'image/jpeg';
	}
	if (bytes.length >= 3 && bytes[0] == 0x47 && bytes[1] == 0x49 && bytes[2] == 0x46) {
		return 'image/gif';
	}
	if (bytes.length >= 12 && bytes[0] == 0x52 && bytes[1] == 0x49 && bytes[2] == 0x46 && bytes[3] == 0x46
			&& bytes[8] == 0x57 && bytes[9] == 0x45 && bytes[10] == 0x42 && bytes[11] == 0x50) {
		return 'image/webp';
	}
	// BMP: the "BM" magic at offset 0 is too weak on its own -- any text
	// starting with those two letters ("BMW 3 series", "BMI", ...) would be
	// misdetected as an image and forced to download. Require the rest of the
	// 14-byte BMP file header to be plausible: the reserved field (bytes 6-7)
	// must be zero, and the pixel-data offset (bytes 10-13, little-endian)
	// must point inside the sniffed prefix.
	if (bytes.length >= 14 && bytes[0] == 0x42 && bytes[1] == 0x4D
			&& bytes[6] == 0 && bytes[7] == 0) {
		const dataOffset = bytes[10] | (bytes[11] << 8) | (bytes[12] << 16) | (bytes[13] << 24);
		if (dataOffset >= 14 && dataOffset <= bytes.length) {
			return 'image/bmp';
		}
	}
	return null;
}

// Renders a minimal media player page for top-level video/audio navigations
// (see serveWeb3Request for why the raw stream cannot be served directly).
function makeMediaPlayerPage(mimeType: string, path: string, mediaUrl: string): string {
	const escapeHtml = (s: string): string => s
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
	const fileName = path != null && path.length > 1 ? path.split('/').pop() : 'media';
	const tag = mimeType.startsWith('audio/') ? 'audio' : 'video';
	const playerStyle = tag == 'audio'
		? 'width:min(40rem, 90%)'
		: 'max-width:100%;max-height:100%';
	return '<!doctype html><html><head><meta charset="utf-8" />'
		+ '<title>' + escapeHtml(fileName) + '</title>'
		+ '<style>html,body{margin:0;height:100%;background:#0b0b0b;display:flex;'
		+ 'align-items:center;justify-content:center;overflow:hidden}</style>'
		+ '</head><body>'
		+ '<' + tag + ' controls autoplay style="' + playerStyle + '">'
		+ '<source src="' + escapeHtml(mediaUrl) + '" type="' + escapeHtml(mimeType) + '" />'
		+ '</' + tag + '>'
		// Autoplay kick. Inline scripts never run here (extension page CSP is
		// script-src 'self'), so the player loads the bundled static/player.js
		// instead.
		+ '<script src="' + chromeExtensionPrefix + 'static/player.js"></scr' + 'ipt>'
		+ '</body></html>';
}

// Renders a user-facing HTML error page for failed web3:// requests, with a
// link to the options page (failed chains can be re-added there as custom
// chains) and a retry link. The error message is HTML-escaped.
function makeErrorPage(errorMessage: string): string {
	const escapedMessage = errorMessage
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
	return '<!doctype html><html><head><meta charset="utf-8" />'
		+ '<title>web3:// request failed</title>'
		+ '<style>'
		+ 'body{font-family:system-ui,sans-serif;max-width:40rem;margin:6rem auto;padding:0 1.5rem;color:#222;line-height:1.5}'
		+ 'h1{font-size:1.4rem}'
		+ '.error-message{background:#f6f6f6;border:1px solid #ddd;border-radius:6px;padding:.75rem 1rem;word-break:break-all;font-family:monospace;font-size:.9rem}'
		+ '.actions a{display:inline-block;margin-right:1rem;color:#0b57d0}'
		+ '</style></head><body>'
		+ '<h1>Unable to load this web3 page</h1>'
		+ '<p class="error-message">' + escapedMessage + '</p>'
		+ '<p>This usually means the chain is unreachable, or that it was shut down and '
		+ 'removed from the built-in chain list. You can add it back as a custom chain '
		+ 'in the extension options, or check the configured RPC providers.</p>'
		+ '<p class="actions"><a href="/options">Open extension options</a>'
		// An empty href resolves to the current document URL, so clicking it
		// re-navigates (reloads) without inline script, which the page CSP may
		// refuse to run.
		+ '<a href="">Retry</a></p>'
		+ '</body></html>';
}

// A parsed single byte range. end is null for the open-ended form ("bytes=N-"),
// which is what media elements use for the initial probe and for seeks.
interface byteRange {
	start: number;
	end: number | null;
}

// Parses a single-range "bytes=N-" / "bytes=N-M" header. Returns null when the
// value is absent, a suffix range ("bytes=-500"), several ranges, or malformed;
// the caller then serves the full body, which RFC 9110 allows.
// The range unit is case-insensitive per RFC 9110 ("bytes" is the only one
// defined, but a client may send it in any casing).
// Only `start` is usable for the fetch: the on-chain reader streams from a byte
// position to the end of the file and has no way to stop early, so `end` is
// informational. The response is NOT cut at `end` -- doing that turned every
// requested window into its own response boundary, and each new media request
// re-arms the chunk reader's batch + prefetch machinery (three concurrent
// batch RPCs), which made a rate-limited endpoint answer a wall of 429s and
// eventually broke the byte stream (PIPELINE_ERROR_READ in the demuxer).
// Serving to the end of the file lets the media element keep reading until its
// own buffer is full and then cancel, which is one stream per fill instead of
// one per window.
function parseRange(rangeHeader: string | null): byteRange | null {
	if (rangeHeader == null) {
		return null;
	}
	const match = /^\s*bytes\s*=\s*(\d+)\s*-\s*(\d*)\s*$/i.exec(rangeHeader);
	if (match == null) {
		return null;
	}
	const start = parseInt(match[1], 10);
	if (match[2] === '') {
		return {'start': start, 'end': null};
	}
	const end = parseInt(match[2], 10);
	if (end < start) {
		return null;
	}
	return {'start': start, 'end': end};
}

// Builds the HTTP Response for a successful web3 fetch result.
// forceMime may be used to override the mime-type returned in the response.
// If processors are given, they will be run over the response body.
// forceFullBody turns a partial (Range) upstream result into a plain 200 full
// body: used when the body is replaced or rewritten, so the upstream
// content-range no longer describes what is being served.
async function serveWeb3Result(result: web3FetchResult, forceMime: string, processors: bodyProcessor[], forceFullBody = false, inputCharset = 'utf-8'): Promise<Response> {
	let body: httpBody = result.output;
	// Whether the body differs from what the chain returned. Rewritten bodies
	// must not keep the upstream content-length (and must not be cached).
	let bodyRewritten = false;
	if (processors != null) {
		// Reading is capped: an oversized body throws (and becomes the error
		// page) rather than being buffered into the worker's memory.
		let stringBody = await readStreamTextLimited(body, htmlMaxRewriteBytes, inputCharset);
		for (let processor of processors) {
			stringBody = processor(stringBody);
		}
		body = new TextEncoder().encode(stringBody);
		bodyRewritten = true;
	}
	let httpCode = 200;
	if (result.httpCode != null && result.httpCode != 0) {
		httpCode = result.httpCode;
	}
	let headers: httpHeaders = {};
	for (let header in result.httpHeaders) {
		const headerName = header.toLowerCase();
		// Transfer-describing headers are dropped: they belong to the upstream
		// message, not to the body we are building here.
		if (blockedResponseHeaders.has(headerName)) {
			continue;
		}
		headers[headerName] = result.httpHeaders[header];
	}
	if (bodyRewritten) {
		// The chain's content-length no longer matches the rewritten body, and
		// a rewritten page may change on chain at any time.
		delete headers['content-length'];
		headers['cache-control'] = htmlCacheControl;
	}
	if (forceFullBody) {
		// The body served here is not the requested byte range (it was
		// rewritten, or the upstream served the whole file because the range
		// was out of range): a 206 Partial Content must be downgraded to 200,
		// and the upstream content-range dropped, because those describe bytes
		// that are not in the body. Other statuses (4xx/5xx error pages that
		// happen to be HTML) are kept: downgrading them to 200 would report a
		// failed request as success to the browser.
		if (httpCode == 206) {
			httpCode = 200;
		}
		delete headers['content-range'];
		delete headers['accept-ranges'];
	}
	if (forceMime !== null && forceMime !== '') {
		headers['content-type'] = forceMime;
	}
	return makeResponse(body, httpCode, headers);
}

// Renders the standard error page for a failed web3 fetch. The error is
// always rendered as a page (and logged): re-throwing here would reject the
// respondWith() promise and surface as an opaque browser-level ERR_FAILED,
// hiding the actual cause -- unpacked extensions are always in development
// mode, so a throw would make every fetch failure undiagnosable.
function serveWeb3Error(e: any): Response {
	if (developmentMode()) {
		console.error('web3 fetch failed:', e);
	}
	let errorMessage = String(e);
	if (e instanceof Error) {
		errorMessage = e.message;
	}
	return makeResponse(makeErrorPage(errorMessage), 502, {
		'content-type': 'text/html; charset=utf-8',
	});
}

// Create an HTTP Response object representing the content of the passed-in web3Promise.
// forceMime may be used to override the mime-type returned in the response.
// If the web3 request is successful, the list of processors will be run over the
// response body.
async function makeWeb3Response(web3Promise: Promise<web3FetchResult>, forceMime: string, processors: bodyProcessor[]): Promise<Response> {
	try {
		return await serveWeb3Result(await web3Promise, forceMime, processors);
	} catch (e) {
		return serveWeb3Error(e);
	}
}

// Serves an extension request for the web3:// URL scheme.
// mediaRawRequested marks URLs that carried the mediaRawMarker query: they
// come from the player page's own <video>/<audio> element (or any other
// consumer that explicitly asks for the raw stream) and must never be
// redirected back to the player page again.
async function serveWeb3Request(w3url: web3Url, request?: Request, mediaRawRequested: boolean = false): Promise<Response> {
	// Media element subrequests (the player page's <video>/<audio> re-fetch,
	// or a web3 page embedding media) must receive the raw stream. Any other
	// request that sniffs as media gets the player page -- but only when it is
	// a top-level navigation: an in-page fetch/XHR asking for a media file
	// needs the bytes it asked for, not an HTML document.
	// sec-fetch-dest is NOT visible inside the service worker (it reads as
	// null here), so media element requests are recognized through the
	// player-page marker and the media Accept header instead.
	const requestDest = request != null ? request.headers.get('sec-fetch-dest') : null;
	const acceptHeader = request != null ? (request.headers.get('accept') ?? '') : '';
	const isMediaElementRequest = mediaRawRequested
		|| requestDest == 'video' || requestDest == 'audio'
		|| acceptHeader.startsWith('video/') || acceptHeader.startsWith('audio/');
	const isTopLevelNavigation = request == null || request.mode == 'navigate';
	// A Range request ("bytes=0-" probe, or a non-zero start after the user
	// drags the playhead) is handed to the fetch: the chunked reader answers
	// any in-range start with a sized 206 and falls back to the plain full
	// stream for out-of-range starts. No seek fetching ever happens.
	// Range is honoured for every request, not just media element requests: a
	// resumable download or a range-aware player may not look like one.
	const rangeHeader = request != null ? request.headers.get('range') : null;
	const requestedRange = parseRange(rangeHeader);
	const byteStart = requestedRange == null ? -1 : requestedRange.start;
	// Hard refresh (repeated navigation with cache:"reload") skips the
	// persistent chunk cache read so freshly overwritten files are served;
	// fetched chunks still refresh the cache.
	// A Range request never bypasses it, whatever its cache mode: media
	// responses are served with cache-control no-store, so Chrome re-requests
	// the resource on every seek. Treating those re-requests as hard reloads
	// made each seek re-download from the chain data that was already in the
	// persistent cache -- the cache exists exactly to serve a re-read.
	let bypassChunkCache = false;
	try {
		bypassChunkCache = request != null && request.cache == 'reload' && rangeHeader == null;
	} catch (e) {/** cache mode unavailable: use the cache */}
	// A <video>/<audio> element inside a web3 page is indistinguishable from a
	// plain fetch through the signals above: its Accept is */* and
	// sec-fetch-dest is null here. It does send a Range probe, though, so a
	// range-carrying subresource request is treated as a raw media stream too.
	// Without this, an in-page player is served without the media header
	// treatment -- most importantly without cache-control no-store, which lets
	// Chrome cache cacheable 206 entries and take the cache-assisted
	// "restored playhead with no demuxer init data" shortcut that replays the
	// video from the start.
	const isRawMediaStream = isMediaElementRequest || (!isTopLevelNavigation && rangeHeader != null);
	let result: web3FetchResult;
	try {
		result = await client.fetchUrl(w3url, bypassChunkCache, byteStart >= 0 ? byteStart : null);
	} catch (e) {
		if (developmentMode()) {
			console.log('Failed to fetch', w3url, ':', e);
		}
		return serveWeb3Error(e);
	}
	let mimeType = null;
	for (let header in result.httpHeaders) {
		if (header.toLowerCase() == 'content-type') {
			mimeType = result.httpHeaders[header];
			break;
		}
	}
	// Media element requests are served the raw stream as-is: no processing,
	// and never the player page (which would loop).
	if (isRawMediaStream) {
		// On-chain mime tables commonly report the nonstandard
		// "application/mp4"; media elements expect the standard type.
		if (normalizeMimeType(mimeType) == 'application/mp4') {
			mimeType = 'video/mp4';
		}
		const declaredMime = normalizeMimeType(mimeType);
		// Chunked storage frequently carries no mime type for the file, and a
		// media element handed application/octet-stream refuses to play it.
		// Fall back to the container signature of the first bytes. Only
		// possible when the body really starts at offset 0: a 206 served for a
		// mid-file seek begins in the middle of the container and has no
		// header to sniff.
		//
		// The same prefix decides whether this response is secretly a document.
		// This path must never serve one: the raw marker is page-controllable
		// (any chain page can append "?web3raw=1" to a link or a fetch), and a
		// text/html, XML/SVG, or sniffable text/plain body served raw would
		// render chain markup in the extension origin's realm with no injected
		// init script -- where chrome.storage is reachable. Real media never
		// looks like a document, so document content falls through to the
		// rewriting / CSP-hardening paths below instead.
		const responseStartsAtZero = (result.httpCode == null || result.httpCode != 206) || byteStart <= 0;
		const sniffWanted = responseStartsAtZero
			&& (declaredMime == '' || declaredMime == 'application/octet-stream' || declaredMime.startsWith('text/'));
		let sniffedAsDocument = false;
		if (sniffWanted) {
			const sniffForks = result.output.tee();
			result.output = sniffForks[1];
			try {
				const sniffPrefix = await readStreamPrefix(sniffForks[0], 4096);
				const sniffText = new TextDecoder().decode(sniffPrefix);
				sniffedAsDocument = looksLikeHTML(sniffText) || looksLikeXMLDocument(sniffText);
				if (!sniffedAsDocument && (declaredMime == '' || declaredMime == 'application/octet-stream')) {
					const sniffedMediaMime = detectMediaMimeType(sniffPrefix) || detectImageMimeType(sniffPrefix);
					if (sniffedMediaMime != null) {
						mimeType = sniffedMediaMime;
					}
				}
			} catch (e) {
				// A failed sniff must not break playback: keep the declared
				// (or absent) type and serve the stream as it is (the declared
				// document check below still applies).
				sniffForks[0].cancel().catch(() => {});
			}
		}
		if (!declaresHtml(mimeType) && !declaresXmlDocument(mimeType) && !sniffedAsDocument) {
			// The chunked reader already handled the Range request: 206 with
			// Content-Range from the requested position when the containing chunk
			// is already downloaded or cached, otherwise the full 200 stream --
			// always with Content-Length, which media elements need to buffer
			// progressively. Serve it as-is, but with two media-specific header
			// overrides:
			// - accept-ranges: explicitly advertise byte-range support (RFC 7233);
			//   the responses carry no other signal a media stack can rely on.
			// - cache-control no-store: keep Chrome's HTTP cache out of media
			//   responses entirely. Cacheable partial (206) entries let a fresh
			//   media element (page reload) take a cache-assisted shortcut -- a
			//   first request at the restored playhead with no demuxer init data --
			//   which ends in a full resource reload: the stream is canceled and
			//   re-requested from bytes=0-, replaying the video from the start.
			//   Chain data is already accelerated by our own persistent chunk
			//   cache, so the browser-side cache only adds this failure mode.
			const mediaResponse = await serveWeb3Result(result, mimeType, null);
			mediaResponse.headers.set('accept-ranges', 'bytes');
			mediaResponse.headers.set('cache-control', 'no-store');
			return mediaResponse;
		}
	}
	// Sniff the actual content: the mime type reported on-chain is optional
	// (chunked storage frequently omits it), so content detection must
	// inspect the real bytes. The stream is tee'd so the body can still be
	// streamed through afterwards.
	const streamForks = result.output.tee();
	let sniffedBytes: Uint8Array;
	try {
		sniffedBytes = await readStreamPrefix(streamForks[0], 4096);
	} catch (e) {
		// A failed sniff (e.g. the upstream stream errors mid-read) must not
		// reject respondWith(): drop both forks and render the error page.
		streamForks[0].cancel().catch(() => {});
		streamForks[1].cancel().catch(() => {});
		return serveWeb3Error(e);
	}
	result.output = streamForks[1];
	// Decode the body with the encoding the chain declared (or a <meta charset>
	// in the document) instead of assuming UTF-8: GBK/Shift_JIS/etc. pages
	// would otherwise turn into U+FFFD and be served garbled. The rewritten
	// body is re-encoded to UTF-8 by serveWeb3Result, so the served
	// content-type keeps charset=utf-8.
	const detectedCharset = detectCharset(sniffedBytes, mimeType);
	const sniffed = new TextDecoder(detectedCharset).decode(sniffedBytes);
	if (developmentMode()) {
		console.log('web3 request', w3url.toString(), 'dest:', requestDest, 'on-chain mime:', mimeType, 'sniffed mime:', detectMediaMimeType(sniffedBytes));
	}
	// A top-level navigation whose bytes carry an audio/video signature:
	// answer with a minimal player page (text/html always renders). The
	// on-chain mime type is untrustworthy (files are served as
	// "application/mp4", "application/octet-stream", or nothing at all), so a
	// real media signature in the bytes is the only reliable signal.
	// In-page consumers (fetch/XHR of a media file, a range-aware player that
	// is not recognized as a media element) get the plain bytes below: handing
	// them an HTML document instead would break them.
	if (isTopLevelNavigation && !isMediaElementRequest) {
		let mediaMime = detectMediaMimeType(sniffedBytes);
		// The magic sniff is the only signal that does not depend on the chain
		// reporting a type, but it is not complete: a fragmented MP4 starts with
		// a "styp" box instead of "ftyp", and MP4s may carry a leading "free"/
		// "wide" box, so a correctly labelled file would miss the player page and
		// be handed to the browser as a plain download. Trust a declared audio/
		// video type as well -- but only for a successful response whose bytes
		// are not recognisably a document (a chain answering 200 text/html or an
		// SVG under a video mime must still be treated as a page).
		if (mediaMime == null) {
			const declaredMime = normalizeMimeType(mimeType);
			const httpCode = result.httpCode == null ? 0 : result.httpCode;
			const responseSucceeded = httpCode == 0 || httpCode == 200 || httpCode == 206;
			if (responseSucceeded && (declaredMime.startsWith('video/') || declaredMime.startsWith('audio/'))
					&& !looksLikeHTML(sniffed) && !looksLikeXMLDocument(sniffed)) {
				mediaMime = declaredMime;
			}
		}
		if (mediaMime != null) {
			result.output.cancel().catch(() => {});
			const requestedUrl = request != null ? request.url : chromeExtensionPrefix + w3url.toString();
			// The marker is a query parameter, so it has to go in front of any
			// fragment: appending it behind "#t=10" hides it from the service
			// worker, which strips fragments before looking for the marker, and
			// the media element's own re-request would then be sniffed into
			// another player page. Media requests carry no fragment in
			// practice, but a hand-written <video src> can.
			const fragmentIndex = requestedUrl.indexOf('#');
			const urlWithoutFragment = fragmentIndex == -1 ? requestedUrl : requestedUrl.substring(0, fragmentIndex);
			const urlFragment = fragmentIndex == -1 ? '' : requestedUrl.substring(fragmentIndex);
			const mediaUrl = urlWithoutFragment
				+ (urlWithoutFragment.includes('?') ? '&' : '?') + mediaRawMarker
				+ urlFragment;
			return makeResponse(makeMediaPlayerPage(mediaMime, w3url.path, mediaUrl), 200, {
				'content-type': 'text/html; charset=utf-8',
				'cache-control': htmlCacheControl,
			});
		}
	}
	// Everything the browser would parse as a document -- declared as HTML, or
	// sniffed as HTML -- is rewritten: it is the only way the <base> tag and
	// the init script get injected. A raw HTML body would otherwise run
	// chain-controlled scripts on the extension origin, where they can read and
	// rewrite the stored RPC configuration.
	const sniffedAsHtml = looksLikeHTML(sniffed);
	if (sniffedAsHtml || declaresHtml(mimeType)) {
		// Declared as HTML but the bytes are binary (a PDF or a ZIP in a chunked
		// directory reports text/html by default): serve the bytes as a
		// download. Rewriting them would corrupt the file; serving them as a
		// document would hand the page an unhardened extension-origin realm.
		// A payload that already sniffs as an HTML document is never
		// downgraded, whatever its encoding.
		if (!sniffedAsHtml && declaresHtml(mimeType) && looksBinary(sniffedBytes)) {
			let downloadResponse = await serveWeb3Result(result, 'application/octet-stream', null);
			downloadResponse.headers.set('content-disposition', 'attachment');
			// Keep the browser from sniffing the bytes back into a document.
			downloadResponse.headers.set('x-content-type-options', 'nosniff');
			return downloadResponse;
		}
		let processor = new htmlProcessor(w3url);
		try {
			// forceFullBody: the rewritten document is not the requested byte
			// range, so a 206 (Range request) is turned back into a 200.
			return await serveWeb3Result(result, 'text/html; charset=utf-8', [processor.processHtml], true, detectedCharset);
		} catch (e) {
			// Includes the oversized-body limit: the page is reported as an error
			// instead of being served without the injected init script.
			return serveWeb3Error(e);
		}
	}
	if (mimeType === null && looksLikeCSS(sniffed)) {
		mimeType = 'text/css';
	}
	// XML documents are a separate matter from HTML: they cannot be rewritten
	// (no <base>, no injected init script -- those are HTML concepts), but the
	// browser still renders them as a *document* when they are navigated to or
	// embedded through <object>/<iframe>, and an SVG document can carry
	// <script>. That script would run in the extension origin's realm, where
	// chrome.storage is reachable, because the hardening init script is only
	// injected into rewritten HTML. Such a document is therefore served with a
	// sandboxing CSP: it still renders (styles and inline images included),
	// but runs no script and holds an opaque origin.
	if (looksLikeXMLDocument(sniffed) || declaresXmlDocument(mimeType)) {
		// A sniffed SVG with no declared type would otherwise download as
		// application/octet-stream; name it so it renders, under the CSP.
		let xmlMimeType = mimeType;
		const normalizedXmlMime = normalizeMimeType(xmlMimeType);
		if (normalizedXmlMime == '' || normalizedXmlMime == 'application/octet-stream') {
			xmlMimeType = sniffed.trimStart().toLowerCase().startsWith('<svg') ? 'image/svg+xml' : 'application/xml';
		}
		const xmlResponse = await serveWeb3Result(result, xmlMimeType, null);
		xmlResponse.headers.set('content-security-policy', xmlDocumentCsp);
		// Keep the browser from sniffing these bytes into another type.
		xmlResponse.headers.set('x-content-type-options', 'nosniff');
		return xmlResponse;
	}
	// No usable mime type: fall back to image and then audio/video magic
	// numbers. Images so top-level image navigations render inline instead of
	// downloading as application/octet-stream, and media so an in-page
	// <video>/<audio> element (whose request carries no media signal -- see
	// isRawMediaStream) still gets a type Chrome is willing to play.
	if (mimeType === null || mimeType.startsWith('application/octet-stream')) {
		const imageMime = detectImageMimeType(sniffedBytes);
		if (imageMime != null) {
			mimeType = imageMime;
		} else {
			const mediaMime = detectMediaMimeType(sniffedBytes);
			if (mediaMime != null) {
				mimeType = mediaMime;
			}
		}
	}
	return serveWeb3Result(result, mimeType, null);
}

// Returns whether the request was issued by one of our own extension pages,
// i.e. whether its Origin is this extension's origin.
function isExtensionOriginRequest(request: Request | undefined): boolean {
	if (request == null) {
		return false;
	}
	const origin = request.headers.get('origin');
	return origin != null && origin.toLowerCase() == chromeExtensionOrigin.toLowerCase();
}

// Adds "origin" to a response's Vary header without dropping the upstream
// value: the CORS headers depend on the request origin, so caches must not
// reuse an entry across origins.
function addVaryOrigin(headers: Headers) {
	const vary = headers.get('vary');
	if (vary == null || vary.trim() == '') {
		headers.set('vary', 'origin');
		return;
	}
	const hasOrigin = vary.toLowerCase().split(',').some((token) => token.trim() == 'origin' || token.trim() == '*');
	if (!hasOrigin) {
		headers.set('vary', vary + ', origin');
	}
}

// Grants CORS read access to a web3 page subresource response when the browser
// asked in "cors" mode. The page runs on the extension origin while its
// subresource URLs are the https gateway hosts (or web3scripturl:// after the
// rewrite), so an inline module's relative import is a cross-origin module
// fetch and is blocked without a grant. The grant value is the requesting
// extension origin, falling back to "*" when the request carries no origin.
function addWeb3CorsHeaders(response: Response, request: Request | undefined): Response {
	let isCorsRequest = false;
	try {
		isCorsRequest = request != null && request.mode == 'cors';
	} catch (e) {/** mode unavailable: no grant */}
	if (!isCorsRequest) {
		return response;
	}
	const origin = request.headers.get('origin');
	const allowOrigin = origin != null && origin.trim() != '' ? origin : '*';
	response.headers.set('access-control-allow-origin', allowOrigin);
	addVaryOrigin(response.headers);
	return response;
}

// Serves an extension request for the https:// or http:// URL scheme.
// Extension pages run on the extension origin, and their cross-origin
// subresource fetches (RPC calls, external APIs) are intercepted by this SW:
// the browser still evaluates the responses against CORS policy, so proxied
// responses carry CORS headers -- but only for requests coming from the
// extension origin itself. Any other origin gets no grant, so the proxy cannot
// be used to read arbitrary hosts on behalf of a remote page. Unlike the
// page's fetch, the SW's own fetch is exempt from CORS for hosts covered by
// host_permissions, which is what makes the proxy work at all.
async function serveHttpRequest(extReq: extRequest): Promise<Response> {
	const fromExtension = isExtensionOriginRequest(extReq.request);
	// CORS preflight: answer here. RPC gateways and most plain HTTP servers
	// do not respond to OPTIONS, and without this the browser never sends
	// the actual POST the page asked for.
	if (extReq.request != null && extReq.request.method == 'OPTIONS') {
		if (!fromExtension) {
			return makeResponse('cross-origin proxy is limited to the extension origin', 403, {
				'content-type': 'text/plain; charset=utf-8',
			});
		}
		// Fixed whitelist instead of reflecting the requested headers: the
		// proxy only needs to carry the usual RPC/API request headers.
		const preflightHeaders: httpHeaders = {
			'access-control-allow-origin': chromeExtensionOrigin,
			'access-control-allow-methods': 'GET, HEAD, POST, PUT, DELETE, PATCH, OPTIONS',
			'access-control-allow-headers': corsAllowedRequestHeaders,
			'access-control-max-age': '86400',
			'vary': 'origin',
		};
		return makeResponse('', 204, preflightHeaders);
	}
	// Pass the original request through untouched (method, headers, body).
	// A navigate-mode Request cannot be handed to fetch() at all -- fetch
	// throws a TypeError for mode "navigate" -- so it has to be rebuilt from
	// its parts. That rebuild must keep the method and the body: turning a
	// form POST navigation into a GET would silently drop the submission.
	try {
		let upstream: Response;
		if (extReq.request == null) {
			upstream = await fetch(extReq.url, {'method': 'GET', 'redirect': 'follow'});
		} else if (extReq.request.mode != 'navigate') {
			upstream = await fetch(extReq.request);
		} else {
			const navigateInit: RequestInit = {
				'method': extReq.request.method,
				'headers': extReq.request.headers,
				'redirect': 'follow',
				'credentials': 'include',
			};
			const navigateMethod = extReq.request.method.toUpperCase();
			if (navigateMethod != 'GET' && navigateMethod != 'HEAD') {
				navigateInit.body = await extReq.request.clone().arrayBuffer();
			}
			upstream = await fetch(extReq.url, navigateInit);
		}
		const headers = new Headers(upstream.headers);
		if (fromExtension) {
			headers.set('access-control-allow-origin', chromeExtensionOrigin);
			headers.set('access-control-expose-headers', corsExposedResponseHeaders);
			addVaryOrigin(headers);
		} else {
			headers.delete('access-control-allow-origin');
			headers.delete('access-control-expose-headers');
		}
		return new Response(upstream.body, {
			'status': upstream.status,
			'statusText': upstream.statusText,
			'headers': headers,
		});
	} catch (e) {
		const errorHeaders: httpHeaders = {
			'content-type': 'text/plain; charset=utf-8',
		};
		if (fromExtension) {
			errorHeaders['access-control-allow-origin'] = chromeExtensionOrigin;
			errorHeaders['access-control-expose-headers'] = corsExposedResponseHeaders;
			errorHeaders['vary'] = 'origin';
		}
		return makeResponse('upstream fetch failed: ' + e, 502, errorHeaders);
	}
}

// Serves an extension request for the web3scripturl:// URL scheme.
async function serveWeb3ScriptURLRequest(extReq: extRequest): Promise<Response> {
	const encodedUrl = extReq.url.substring(web3ScriptUrlScheme.length);
	const decodedUrl = Base64.decode(encodedUrl);
	let w3url: web3Url = null;
	try {
		w3url = new web3Url(decodedUrl);
	} catch (e) {
		// Do nothing.
	}
	if (w3url !== null) {
		if (developmentMode()) {
			console.log('Serving script URL request:', decodedUrl, 'decoded to', w3url);
		}
		return makeWeb3Response(client.fetchUrl(w3url), 'text/javascript', null);
	}
	if (!decodedUrl.startsWith(httpsScheme)) {
		// Plain http (and every other scheme) is refused: on-chain HTML must
		// not be able to load scripts over an unauthenticated transport.
		if (developmentMode()) {
			console.log('Got insecure or invalid URL: encoded=', encodedUrl, '; decoded=', decodedUrl);
		}
		return makeResponse('insecure or invalid URL: ' + encodedUrl, 501, {
			'content-type': 'text/plain',
		});
	}
	if (developmentMode()) {
		console.log('Serving HTTPS script URL request:', decodedUrl);
	}
	// No explicit 'mode': hosts covered by host_permissions are exempted
	// from CORS checks for the extension origin. The fetch is bounded in time
	// and in body size, so a hanging or huge response cannot stall the worker.
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), externalScriptTimeoutMS);
	let scriptBody: string;
	try {
		const result = await fetch(decodedUrl, {
			'method': 'GET',
			'redirect': 'follow',
			'signal': controller.signal,
		});
		if (!result.ok) {
			return makeResponse('script fetch failed: HTTP ' + result.status, 502, {
				'content-type': 'text/plain',
			});
		}
		scriptBody = await readStreamTextLimited(result.body, externalScriptMaxBytes);
	} catch (e) {
		if (developmentMode()) {
			console.error('Script URL fetch failed:', e);
		}
		let errorMessage = String(e);
		if (e instanceof Error) {
			errorMessage = e.message;
		}
		return makeResponse(errorMessage, 502, {
			'content-type': 'text/plain',
		});
	} finally {
		clearTimeout(timeout);
	}
	return makeResponse(scriptBody, 200, {
		'content-type': 'text/javascript',
	});
}

// Serves an extension request for the web3scriptinline:// URL scheme.
async function serveWeb3ScriptInlineRequest(extReq: extRequest): Promise<Response> {
	const encodedScript = extReq.url.substring(web3ScriptInlineScheme.length);
	const decodedScript = Base64.decode(encodedScript);
	return makeResponse(decodedScript, 200, {
		'content-type': 'text/javascript',
	});
}

// Serves an extension request for the web3scriptinit:// URL scheme.
async function serveWeb3ScriptInitRequest(extReq: extRequest): Promise<Response> {
	const encodedUrl = extReq.url.substring(web3ScriptInitScheme.length);
	const decodedUrl = Base64.decode(encodedUrl);
	let w3url: web3Url;
	try {
		w3url = new web3Url(decodedUrl);
	} catch (e) {
		if (developmentMode()) {
			console.log('Invalid init script URL:', decodedUrl, e);
		}
		return makeResponse('invalid web3 init script URL', 400, {
			'content-type': 'text/plain',
		});
	}
	return makeResponse(new initScript(w3url).render(), 200, {
		'content-type': 'text/javascript',
	});
}

async function serveWeb3StylesheetRequest(extReq: extRequest): Promise<Response> {
	const decodedUrl = web3Scheme + extReq.url.substring(web3StylesheetScheme.length);
	let w3url: web3Url;
	try {
		w3url = new web3Url(decodedUrl);
	} catch (e) {
		return makeResponse('invalid web3 stylesheet URL', 400, {
			'content-type': 'text/plain',
		});
	}
	return makeWeb3Response(client.fetchUrl(w3url), 'text/css', null);
}

// Serves an extension request for the web3favicon:// URL scheme.
async function serveWeb3FaviconRequest(extReq: extRequest): Promise<Response> {
	let origin: web3Url;
	try {
		origin = new web3Url(extReq.url.substring(web3FaviconScheme.length));
	} catch (e) {
		return makeResponse('invalid web3 favicon URL', 400, {
			'content-type': 'text/plain',
		});
	}
	const pngIconPromise = client.fetchUrl(origin.resolve('/favicon.png'));
	const icoIconPromise = client.fetchUrl(origin.resolve('/favicon.ico'));
	// Whichever icon fetch succeeds first wins; Promise.any rejects only when
	// both failed, in which case there is no favicon to serve. The losing
	// candidate's stream is canceled: nobody would ever read it, and a tee'd
	// or chunked stream left unread keeps buffering.
	let winner: web3FetchResult = null;
	const candidates = [pngIconPromise, icoIconPromise].map((candidate) => candidate.then((result) => {
		if (winner === null) {
			winner = result;
		} else {
			result.output.cancel().catch(() => {});
		}
		return result;
	}));
	try {
		const result = await Promise.any(candidates);
		return makeWeb3Response(Promise.resolve(result), null, null);
	} catch (e) {
		return makeResponse('', 404, {});
	}
}

// Main request entry point.
// Serves a request made to the extension service worker.
async function handleRequest(request: Request): Promise<Response> {
	let url = request.url;
	if (url.startsWith(chromeExtensionPrefix)) {
		url = request.url.substring(chromeExtensionPrefixLength);
	}
	let poundIndex = url.indexOf('#');
	if (poundIndex !== -1) {
		url = url.substring(0, poundIndex);
	}
	const extReq: extRequest = {
		url: url,
		request: request,
	};
	if (url.startsWith(web3ScriptUrlScheme)) {
		return serveWeb3ScriptURLRequest(extReq);
	} else if (url.startsWith(web3ScriptInlineScheme)) {
		return serveWeb3ScriptInlineRequest(extReq);
	} else if (url.startsWith(web3ScriptInitScheme)) {
		return serveWeb3ScriptInitRequest(extReq);
	} else if (url.startsWith(web3StylesheetScheme)) {
		return serveWeb3StylesheetRequest(extReq);
	} else if (url.startsWith(web3FaviconScheme)) {
		return serveWeb3FaviconRequest(extReq);
	} else if (url == staticOptionsPage) {
		return makeResponse('Redirecting...', 301, {
			'location': chromeExtensionPrefix + optionsUrl,
		});
	} else if (url == optionsUrl || url.startsWith(optionsUrl + '/')) {
		return renderOptionsUrl(url);
	} else if (url.startsWith('static/')) {
		// Bundled extension resources (static/player.js and friends)
		// requested by extension pages via chrome-extension:// URLs. The SW
		// intercepts every same-origin fetch including these, and handing
		// them to the web3 URL parser produced 400 "invalid request" (the
		// player page's <script src="static/player.js"> would abort).
		// We match on the stripped path (`static/player.js`) rather than on
		// the original chrome-extension:// prefix so that dNR-redirected
		// web3:// navigations (which also arrive as chrome-extension://...
		// requests stripped to `web3://...`) fall through to the web3 URL
		// parser as intended.
		return fetch(request.url);
	} else {
		let requestUrl = extReq.url;
		// The media player page appends the raw-stream marker as a query
		// parameter; strip it before parsing so it is not treated as part of
		// the on-chain resource path (web3 URLs keep queries in the path),
		// and remember it: the request must be served as a raw media stream
		// instead of being sniffed into another player page.
		const markerQuery = '?' + mediaRawMarker;
		const markerParam = '&' + mediaRawMarker;
		let mediaRawRequested = false;
		if (requestUrl.endsWith(markerQuery)) {
			requestUrl = requestUrl.substring(0, requestUrl.length - markerQuery.length);
			mediaRawRequested = true;
		} else if (requestUrl.endsWith(markerParam)) {
			requestUrl = requestUrl.substring(0, requestUrl.length - markerParam.length);
			mediaRawRequested = true;
		}
		let w3url: web3Url;
		try {
			w3url = new web3Url(requestUrl);
		} catch (e) {
			if (url.startsWith(httpsScheme) || url.startsWith(httpScheme)) {
				return serveHttpRequest(extReq);
			}
			return makeResponse('invalid request', 400, {});
		}
		return addWeb3CorsHeaders(await serveWeb3Request(w3url, request, mediaRawRequested), request);
	}
}

// Handle fetch event in the extension service worker.
self.addEventListener('fetch', (event: FetchEvent) => {
	// Last-resort safety net: an unexpected rejection would reject
	// respondWith() and surface as an opaque browser-level ERR_FAILED.
	event.respondWith(handleRequest(event.request).catch((e) => serveWeb3Error(e)));
});

// Handle omnibox input events to support the "web3" omnibox keyword.
chrome.omnibox.onInputEntered.addListener((text, disposition) => {
	// Strip any leading "web3:" and slashes the user may have typed.
	text = text.replace(/^(web3:)?\/*/i, '');
	const url = chromeExtensionPrefix + web3Scheme + text;
	if (disposition == 'currentTab') {
		chrome.tabs.update({
			'url': url,
		});
	} else {
		chrome.tabs.create({
			'active': disposition == 'newForegroundTab',
			'url': url,
		});
	}
});

// Signature of the parts of a rule this extension actually varies. A full
// object comparison would never match: getDynamicRules() reads back rules with
// their defaults filled in (resource types, action type, ...).
function declarativeNetRequestRuleSignature(rule: chrome.declarativeNetRequest.Rule): string {
	const redirect = rule.action ? rule.action.redirect : null;
	return [
		rule.id,
		rule.priority,
		rule.condition ? rule.condition.regexFilter : '',
		redirect ? redirect.regexSubstitution : '',
	].join('|');
}

// Registers the declarativeNetRequest rules of this version. This runs on
// every service worker wake-up, so the dynamic rule set is compared with the
// wanted one first and only missing, stale or changed rules are touched:
// replacing every rule each time churns the network stack for nothing.
async function registerDeclarativeNetRequestRules(): Promise<void> {
	const wantedRules = getDeclarativeNetRequestRules();
	const existingRules = await chrome.declarativeNetRequest.getDynamicRules();
	const wantedIds = new Set<number>(wantedRules.map((rule) => rule.id));
	const existingSignatures = new Map<number, string>();
	for (let rule of existingRules) {
		existingSignatures.set(rule.id, declarativeNetRequestRuleSignature(rule));
	}
	const rulesToAdd = wantedRules.filter((rule) => existingSignatures.get(rule.id) !== declarativeNetRequestRuleSignature(rule));
	// Every id ever registered that this version no longer wants, plus rules of
	// unknown origin (a leftover dynamic rule keeps rewriting gateway URLs).
	// Ids that are not registered at all are skipped: the historical list holds
	// every id the extension ever used, and asking to remove absent ids would
	// make this run touch the network stack on every worker wake-up.
	const removeRuleIds = getAllPastDeclarativeNetRequestRuleIds()
		.filter((ruleId) => !wantedIds.has(ruleId) && existingSignatures.has(ruleId));
	// A changed rule keeps its id, so it must be removed in the same call:
	// updateDynamicRules rejects an addRules entry whose id is still in the rule
	// set ("duplicate rule ID") and is atomic, i.e. it would then change
	// nothing at all -- the stale regexes would stay active forever.
	for (let rule of rulesToAdd) {
		if (!removeRuleIds.includes(rule.id)) {
			removeRuleIds.push(rule.id);
		}
	}
	for (let rule of existingRules) {
		if (!wantedIds.has(rule.id) && !removeRuleIds.includes(rule.id)) {
			removeRuleIds.push(rule.id);
		}
	}
	if (removeRuleIds.length == 0 && rulesToAdd.length == 0) {
		return;
	}
	await chrome.declarativeNetRequest.updateDynamicRules({
		removeRuleIds: removeRuleIds,
		addRules: rulesToAdd,
	});
}

registerDeclarativeNetRequestRules().catch((error) => {
	console.error('Failed to register declarativeNetRequest rules:', error);
});

// Handle top-level navigations to web3 gateway URLs. declarativeNetRequest
// cannot redirect renderer-initiated navigations (e.g. link clicks on other
// websites) to extension pages -- Chrome blocks them with
// ERR_BLOCKED_BY_CLIENT -- so top-level navigations are re-pointed to the
// internal extension page via tabs.update, which is extension-initiated and
// always allowed.
chrome.webNavigation.onBeforeNavigate.addListener(async (details) => {
	if (details.frameId !== 0) {
		return;
	}
	const extensionUrl = await convertWeb3HttpsUrl(details.url);
	if (extensionUrl === null) {
		return;
	}
	chrome.tabs.update(details.tabId, {'url': extensionUrl}).catch((e) => {
		// The tab can be gone by the time the redirect is issued (closed while
		// the navigation was pending). That is the only expected failure, and
		// catching it keeps the listener from an unhandled rejection.
		const message = e instanceof Error ? e.message : String(e);
		if (message.includes('No tab with id')) {
			if (developmentMode()) {
				console.log('Failed to redirect tab', details.tabId, ':', message);
			}
			return;
		}
		// Anything else (invalid URL, navigation refused) leaves the user on the
		// gateway URL with a DNS error, so it must always be reported.
		console.error('Failed to redirect tab', details.tabId, ':', e);
	});
}, {
	url: [
		{'hostSuffix': '.web3'},
		{'hostSuffix': 'w3eth.io'},
		{'hostSuffix': 'w3link.io'},
	],
});

interface chromeInstallEvent {
	id?: string;
	previousVersion?: string;
	reason: chrome.runtime.OnInstalledReason;
}

export async function onExtensionInstall(ev: chromeInstallEvent) {
	if (developmentMode()) {
		console.log('Install event:', ev);
	}
	const conf = await getConfig();
	if (!await conf.hasOpenedOptionsPage()) {
		chrome.runtime.openOptionsPage();
		conf.setHasOpenedOptionsPage(true);
	}
}

chrome.runtime.onInstalled.addListener(onExtensionInstall);

// The toolbar button has no popup, so a click would otherwise do nothing.
// Point it at the RPC configuration page, the extension's only user-facing
// surface. Note that Chrome only raises this event when the action declares no
// default_popup.
chrome.action.onClicked.addListener(() => {
	chrome.runtime.openOptionsPage();
});

if (developmentMode()) {
	console.log('Initialized.');
}
