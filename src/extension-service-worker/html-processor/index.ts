import { web3Url } from './../web3-url';
const he = require('he');
const Base64 = require('js-base64');

const chromeExtensionPrefix = chrome.runtime.getURL('/');
const web3UrlScheme = 'web3://';
const web3ScriptUrlScheme = 'web3scripturl://';
const web3ScriptInlineScheme = 'web3scriptinline://';
const web3ScriptInitScheme = 'web3scriptinit://';
const web3StylesheetScheme = 'web3stylesheet://';
const web3FaviconScheme = 'web3favicon://';
// Matches everything between the tag name and the closing ">": attribute
// text, where a ">" inside a quoted attribute value must not end the tag.
// A plain "[^>]*" would stop at that ">" and cut the tag in half
// (<script data-x="a>b"> would become <script data-x), which then also
// swallows the element body into the following text.
const tagAttributeArea = '(?:[^>"\']|"[^"]*"|\'[^\']*\')*';
const htmlTagRegex = new RegExp('<html(?:\\s' + tagAttributeArea + ')?>', 'i');
const headTagRegex = new RegExp('<head(?:\\s' + tagAttributeArea + ')?>', 'i');
// Leading doctype, optionally preceded by whitespace/comments only.
const doctypePrefixRegex = /^\s*(?:<!--[\s\S]*?-->\s*)*<!doctype[^>]*>/i;
const baseTagRegexGlobal = new RegExp('<base(?:\\s' + tagAttributeArea + ')?>', 'gi');
const linkTagRegexGlobal = new RegExp('<link((?:\\s' + tagAttributeArea + ')?)>', 'gi');
// The leading "\\s" keeps "<scripty>" (an unknown tag) from matching.
const scriptStartTagRegexGlobal = new RegExp('<script((?:\\s' + tagAttributeArea + ')?)>', 'gi');
const scriptEndTagRegexGlobal = /<\/script\s*>/gi;
// Attribute names may carry a framework prefix (":src" for v-bind:src,
// "@click", "v-bind:src"): matching only word characters would split them
// into a bare "src"/"click" that the rewriters mistake for the real attribute.
const attributeTokenRegexGlobal = /([-_@:.\w]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>=]+)))?/g;
const cssCommentsRegexGlobal = /\/\*.*?\*\//sgi;
const cssRuleRegex = /^[-_\.#"'\[\]\w]+\s*(?:,\s*[-_\.#"'\[\]\w]+\s*)*\{/i;
const cssAtRuleRegex = /^@(?:-|font|charset|keyframes|media)\b/i;

// Parses an HTML attribute string into [name, value] pairs.
// Handles double-quoted, single-quoted, unquoted, and naked attributes,
// including quoted values that contain whitespace.
// A naked attribute (no '=') yields a null value.
// Values are HTML-entity decoded here, so that renderAttribute() (which
// encodes) reproduces the original text: without the decode, a "&amp;" in the
// source became "&amp;amp;" on the way out, and a script/stylesheet URL such
// as "app.js?v=1&amp;t=2" was fetched with a literal "&amp;" in its query.
// isAttributeValue is essential: it applies the HTML rule that an ampersand
// without a trailing semicolon is NOT a character reference when followed by
// an alphanumeric ("?a=1&notify=2" must not turn into "?a=1&not;ify=2").
function parseAttributes(attrString: string): Array<[string, string | null]> {
	const attrs: Array<[string, string | null]> = [];
	if (attrString == null) {
		return attrs;
	}
	attributeTokenRegexGlobal.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = attributeTokenRegexGlobal.exec(attrString)) !== null) {
		const name = m[1];
		const value = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : null));
		attrs.push([name, value === null ? null : he.decode(value, {'isAttributeValue': true})]);
	}
	return attrs;
}

// Renders an attribute back to its HTML form.
function renderAttribute(name: string, value: string | null): string {
	if (value === null) {
		return name;
	}
	return name + '="' + he.encode(value) + '"';
}

// Returns whether the byte at `position` lies inside a quoted attribute value.
// Quote-aware: '<' and '>' only count as tag boundaries when not inside a
// quote, so a "<script>" that is itself text inside e.g. srcdoc="..." is
// recognized as an attribute value rather than a real tag to rewrite.
// The backwards scan is bounded: the answer only depends on the enclosing
// start tag, and an unbounded scan would make the caller quadratic in the page
// size (one full scan per tag).
const attributeScanBackLimit = 16384;
function isInsideAttributeValue(code: string, position: number): boolean {
	let i = position - 1;
	let quote: string | null = null;
	const stopAt = position - attributeScanBackLimit;
	while (i >= 0 && i >= stopAt) {
		const c = code[i];
		if (quote !== null) {
			if (c === quote) {
				quote = null;
			}
		} else if (c === '"' || c === "'") {
			quote = c;
		} else if (c === '>' || c === '<') {
			// Reached a tag boundary outside any quote: not in an attribute.
			return false;
		}
		i--;
	}
	// No tag boundary within the window (or at all): assume an open quote is
	// real, i.e. keep the tag untouched rather than corrupting an attribute.
	return quote !== null;
}

// Rewrites every <script ...>body</script> element using the given replacer,
// which receives the whole element, its attribute string and its body.
// The scan uses two simple regexes instead of a single tempered-dot pattern: a
// page with many unclosed <script> tags (broken or deliberately hostile
// markup) made that pattern retry the body match at every position, which is
// quadratic in the page size and stalls the worker. Both searches only move
// forward, so one pass stays linear.
function replaceScriptTags(code: string, replacer: (tag: string, attributes: string, body: string) => string): string {
	let output = '';
	// End of the last copied range, and the position the next scan starts at.
	// They are distinct: a skipped match (see below) advances only the scan,
	// so the skipped text is still copied later -- a single shared cursor
	// silently dropped the whole document prefix in front of it.
	let position = 0;
	let searchFrom = 0;
	while (true) {
		scriptStartTagRegexGlobal.lastIndex = searchFrom;
		const startMatch = scriptStartTagRegexGlobal.exec(code);
		if (startMatch === null) {
			break;
		}
		// A <script> can appear as text inside a quoted attribute value (most
		// often an iframe srcdoc) or inside a comment. Rewriting it would
		// corrupt the attribute (or comment), so skip such matches and keep
		// scanning forward.
		if (isInsideAttributeValue(code, startMatch.index) || isInsideOpenComment(code, startMatch.index)) {
			searchFrom = scriptStartTagRegexGlobal.lastIndex;
			continue;
		}
		const bodyStart = scriptStartTagRegexGlobal.lastIndex;
		scriptEndTagRegexGlobal.lastIndex = bodyStart;
		const endMatch = scriptEndTagRegexGlobal.exec(code);
		if (endMatch === null) {
			// An unclosed <script> swallows the rest of the document: stop here
			// instead of rescanning the remainder from every later position.
			break;
		}
		output += code.substring(position, startMatch.index);
		output += replacer(
			code.substring(startMatch.index, scriptEndTagRegexGlobal.lastIndex),
			startMatch[1],
			code.substring(bodyStart, endMatch.index));
		position = scriptEndTagRegexGlobal.lastIndex;
		searchFrom = position;
	}
	return output + code.substring(position);
}

// Returns whether a <script type="..."> value denotes JavaScript that this
// processor can safely move behind web3scripturl://. Everything else
// (application/ld+json, text/template, importmap, ...) is a data block that
// must stay inline: moving it to an external src would make the browser drop
// it entirely.
function isJavaScriptType(type: string): boolean {
	const normalized = type.trim().toLowerCase().split(';')[0].trim();
	if (normalized == '') {
		return true;
	}
	return /^(?:text|application)\/(?:x-)?(?:java|ecma)script$/.test(normalized);
}

// Returns whether a script type denotes an ES module, normalized like
// isJavaScriptType.
function isModuleType(type: string): boolean {
	return type.trim().toLowerCase().split(';')[0].trim() == 'module';
}

// Returns whether the given position of the string is inside an unterminated
// comment: the last "<!--" before it has no "-->" after it.
function isInsideOpenComment(code: string, position: number): boolean {
	const commentStart = code.lastIndexOf('<!--', position);
	if (commentStart == -1) {
		return false;
	}
	return code.lastIndexOf('-->', position) < commentStart;
}

// Returns the length of a leading XML declaration (0 when there is none): a
// supplied doctype has to be placed behind it, never in front of it.
function xmlPrefixLength(code: string): number {
	const prefixMatch = /^(?:\s*<\?xml[\s\S]*?\?>)/i.exec(code);
	return prefixMatch == null ? 0 : prefixMatch[0].length;
}

// Returns the index of a doctype that is not at the very start of the document
// but is still a real doctype: it must follow a legal XML/BOM prefix, and it
// must not sit inside an unterminated comment. Anywhere else a "<!doctype" hit
// is markup text, and inserting the injected tags there would comment them out
// (no <base>, no init script).
function leadingDoctypeIndex(code: string): number {
	const lowerCode = code.toLowerCase();
	let searchFrom = xmlPrefixLength(lowerCode);
	if (searchFrom == 0) {
		return -1;
	}
	while (true) {
		const doctypeIndex = lowerCode.indexOf('<!doctype', searchFrom);
		if (doctypeIndex == -1) {
			return -1;
		}
		if (!isInsideOpenComment(lowerCode, doctypeIndex)) {
			return doctypeIndex;
		}
		// A "<!doctype" inside an unterminated comment is not a doctype: skip
		// it and keep looking, a real one may follow the comment.
		searchFrom = doctypeIndex + 1;
	}
}


export class htmlProcessor {
	readonly url: web3Url;
	foundFavicon: boolean;

	constructor(url: web3Url) {
		this.url = url;
		this.foundFavicon = false;
	}

	// Processes a <script> tag match result.
	// Used during HTML processing.
	protected processHTMLScriptTag = (match: string, scriptAttributes: string, body: string): string => {
		const attributes = parseAttributes(scriptAttributes);
		const typeAttribute = attributes.find(([name]) => name.toLowerCase() == 'type');
		const typeValue = typeAttribute !== undefined && typeAttribute[1] !== null ? typeAttribute[1] : '';
		const isModule = isModuleType(typeValue);
		const hasSrcValue = attributes.some(([name, value]) => name.toLowerCase() == 'src' && value !== null && value != '');
		// Data blocks (<script type="application/ld+json">, text/template,
		// importmap, ...) are not JavaScript: keep that tag byte-for-byte.
		// A module is checked before this: "module" is not a JavaScript mime
		// type, but it is executable JavaScript.
		if (!isModule && isJavaScriptType(typeValue) == false) {
			return match;
		}
		// An inline module is moved behind web3scriptinline:// like a classic
		// inline script, but its type="module" attribute is preserved (rendered
		// in the loop below), so the browser still executes it as a module.
		// The extension CSP (script-src 'self') blocks every inline script, so
		// leaving it inline would silently drop it. A module with a real src is
		// rewritten like any other script, loading through web3scripturl://.
		let result = ['<script'];
		let scriptSrc: string | null = null;
		for (const [name, value] of attributes) {
			if (name.toLowerCase() == 'src') {
				// A naked or empty src is treated as an inline script.
				scriptSrc = value === null ? '' : value;
				continue;
			}
			result.push(renderAttribute(name, value));
		}
		if (scriptSrc !== null && scriptSrc != '') {
			let scriptUrl: string;
			try {
				scriptUrl = this.url.maybeHttp(scriptSrc);
			} catch (e) {
				// An unresolvable src (blob:, mailto:, chrome-extension:, ...) keeps
				// the tag as written: failing here would abort the whole rewrite
				// pass and either serve the page unrewritten or replace it with an
				// error page.
				return match;
			}
			result.push('src="' + chromeExtensionPrefix + web3ScriptUrlScheme + Base64.encode(scriptUrl) + '"');
		} else {
			result.push('src="' + chromeExtensionPrefix + web3ScriptInlineScheme + Base64.encode(body.trim()) + '"');
		}
		result.push('></script>');
		return result.join(' ');
	}

	// Processes a <link> tag match result.
	// Used during HTML processing.
	protected processHTMLLinkTag = (match: string, linkAttributes: string): string => {
		let result = ['<link'];
		let linkRel: string | null = null;
		let linkAs = '';
		let linkHref: string | null = null;
		for (const [name, value] of parseAttributes(linkAttributes)) {
			if (name.toLowerCase() == 'rel') {
				linkRel = value === null ? '' : value;
				continue;
			}
			if (name.toLowerCase() == 'as') {
				linkAs = value === null ? '' : value;
				continue;
			}
			if (name.toLowerCase() == 'href') {
				linkHref = value === null ? '' : value;
				continue;
			}
			result.push(renderAttribute(name, value));
		}
		// rel is a space-separated, case-insensitive token list: rel="STYLESHEET"
		// and rel="alternate stylesheet" are stylesheets too.
		const relTokens = (linkRel === null ? '' : linkRel).toLowerCase().split(/\s+/);
		const isStylesheet = relTokens.includes('stylesheet');
		const isIcon = relTokens.includes('icon');
		// An unresolvable href (blob:, mailto:, chrome-extension:, ...) keeps the
		// tag as written instead of aborting the whole page rewrite.
		let linkUrl: string;
		try {
			linkUrl = this.url.maybeHttp(linkHref === null ? '' : linkHref);
		} catch (e) {
			return match;
		}
		if (relTokens.includes('prefetch') && linkAs == 'script') {
			result.push('rel="prefetch"');
			result.push('as="script"');
			result.push('href="' + chromeExtensionPrefix + web3ScriptUrlScheme + Base64.encode(linkUrl) + '"');
			result.push('/>');
			return result.join(' ');
		}
		if (!isStylesheet && !isIcon) {
			// Unrecognized rel values (preload, manifest, canonical, ...) keep their
			// tag: dropping them would silently change the page.
			return match;
		}
		if (isIcon) {
			this.foundFavicon = true;
		}
		result.push(renderAttribute('rel', linkRel));
		if (linkAs != '') {
			result.push('as="' + he.encode(linkAs) + '"');
		}
		if (linkUrl.startsWith(web3UrlScheme)) {
			if (isStylesheet) {
				try {
					linkUrl = chromeExtensionPrefix + web3StylesheetScheme + (new web3Url(linkUrl)).toString().substr(web3UrlScheme.length);
				} catch (e) {
					return match;
				}
			} else {
				linkUrl = chromeExtensionPrefix + linkUrl
			}
		}
		result.push('href="' + he.encode(linkUrl) + '"');
		result.push('/>');
		return result.join(' ');
	}

	protected baseTag = (): string => {
		return '<base href="' + he.encode(this.url.getRoot().toRewritable()) + '" />';
	}

	protected initJavaScriptTag = (): string => {
		return '<script src="' + chromeExtensionPrefix + web3ScriptInitScheme + Base64.encode(this.url.toString()) + '"></script>';
	}

	protected faviconTag = (): string => {
		if (this.foundFavicon) {
			return '';
		}
		return '<link rel="icon" href="' + chromeExtensionPrefix + web3FaviconScheme + he.encode(this.url.getRoot().toString()) + '" />';
	}

	// Rewrites HTML code to work in a chrome-extension context.
	processHtml = (code: string): string => {
		// A tag name that is only text -- inside an unterminated comment, or
		// inside a quoted attribute value such as an iframe's srcdoc -- must be
		// left byte-for-byte: rewriting it would alter the attribute/comment.
		// The offsets reported by replace() are relative to the string being
		// replaced, so each pass checks against that exact string.
		const isTextAt = (text: string, position: number): boolean => {
			return isInsideOpenComment(text, position) || isInsideAttributeValue(text, position);
		};
		const baseSource = code;
		code = code.replace(baseTagRegexGlobal, (match: string, offset: number): string => {
			return isTextAt(baseSource, offset) ? match : '';
		});
		const linkSource = code;
		code = code.replace(linkTagRegexGlobal, (match: string, linkAttributes: string, offset: number): string => {
			return isTextAt(linkSource, offset) ? match : this.processHTMLLinkTag(match, linkAttributes);
		});
		code = replaceScriptTags(code, this.processHTMLScriptTag);
		const headMatch = code.match(headTagRegex);
		const htmlMatch = code.match(htmlTagRegex);
		// Scripts placed before the <head> open tag are the only on-chain code
		// that could run before the injected init script. They are pulled out
		// of the preamble and re-emitted right behind the init script: the same
		// code still runs, but only after the init script installed its guards.
		let preambleScripts: string[] = [];
		if (headMatch && headMatch.index > 0) {
			const preamble = code.substring(0, headMatch.index);
			code = replaceScriptTags(preamble, (scriptTag: string): string => {
				preambleScripts.push(scriptTag);
				return '';
			}) + code.substring(headMatch.index);
		}
		// The chain's own <html> and <head> open tags are dropped: the injected
		// tags open both elements implicitly, and a later <html>/<head> start
		// tag would close the still-open <head> early, dropping the page's own
		// head content into <body>. The <html> attributes are carried over.
		let htmlAttributes = '';
		if (htmlMatch) {
			htmlAttributes = htmlMatch[0].substring('<html'.length, htmlMatch[0].length - 1);
			code = code.replace(htmlMatch[0], '');
		}
		if (headMatch) {
			code = code.replace(headMatch[0], '');
		}
		const injectedTags = '<html' + htmlAttributes + '>'
			+ this.baseTag() + this.initJavaScriptTag() + this.faviconTag()
			+ preambleScripts.join('');
		// The injected tags go in front of every on-chain tag; only the doctype
		// stays ahead of them, so the document keeps standards mode. A doctype
		// that is not at the start of the document (preceded by <?xml ...?>, for
		// example) still has to stay ahead of the injected tags: inserting at 0
		// there would move the doctype behind a start tag and drop the document
		// into quirks mode.
		// The late-doctype fallback is restricted to a legal XML/BOM prefix and
		// to a doctype outside comments: a "<!doctype" found in page text or
		// inside an unterminated comment would put the injected tags inside that
		// comment, leaving the page with no <base> and no init script. When
		// there is no usable doctype, one is supplied instead.
		let insertIndex = 0;
		let injectedPrefix = '';
		const doctypeMatch = code.match(doctypePrefixRegex);
		if (doctypeMatch) {
			insertIndex = doctypeMatch[0].length;
		} else {
			const doctypeIndex = leadingDoctypeIndex(code);
			const doctypeEndIndex = doctypeIndex === -1 ? -1 : code.indexOf('>', doctypeIndex);
			if (doctypeEndIndex !== -1) {
				insertIndex = doctypeEndIndex + 1;
			} else {
				// No usable doctype: supply one. Behind an XML declaration it has
				// to stay after it (a doctype in front of <?xml ...?> is invalid),
				// so the insertion point moves behind the prefix instead of 0.
				insertIndex = xmlPrefixLength(code);
				injectedPrefix = '<!doctype html>';
			}
		}
		return code.substring(0, insertIndex) + injectedPrefix + injectedTags + code.substring(insertIndex);
	}
}

// Returns whether the given string looks like HTML.
export function looksLikeHTML(code: string): boolean {
	const lowerCode = code.trimStart().toLowerCase();
	if (lowerCode.startsWith('<!doctype html')) {
		return true;
	}
	if (lowerCode.startsWith('<html')) {
		return true;
	}
	// Only scan the leading portion to avoid false positives on plain-text
	// or binary content that happens to contain the substring "<head".
	if (lowerCode.substring(0, 1024).indexOf('<head') != -1) {
		return true;
	}
	return false;
}

// Returns whether the given string looks like an XML document rather than
// HTML: an SVG image, or any document opening with an XML declaration.
// These are NOT HTML and must not be run through the HTML rewriter, but a
// browser still renders them as a document when navigated to, so the caller
// has to serve them with a sandboxing CSP instead of forwarding them raw:
// an SVG can carry <script>, and that script would run on the extension
// origin, where the injected init script (which nulls out chrome.*) never
// gets a chance to install itself.
export function looksLikeXMLDocument(code: string): boolean {
	const lowerCode = code.trimStart().toLowerCase();
	if (lowerCode.startsWith('<?xml')) {
		return true;
	}
	return lowerCode.startsWith('<svg');
}

// Returns whether the given string looks like CSS.
export function looksLikeCSS(code: string): boolean {
	const noCommentsCode = code.toLowerCase().replaceAll(cssCommentsRegexGlobal, '').trimStart();
	if (noCommentsCode.match(cssRuleRegex) || noCommentsCode.match(cssAtRuleRegex)) {
		return true;
	}
	return false;
}
