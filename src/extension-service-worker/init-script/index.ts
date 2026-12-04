import { web3Url } from './../web3-url';

type jsVarName    = string;
type jsExpression = string;
type jsStatement  = string;
type jsStatements = jsStatement[];

interface jsFunction {
	argNames: jsVarName[];
	body: (origObj: jsVarName, origFuncName: jsVarName) => jsStatements;
}

const chromeExtensionPrefix = chrome.runtime.getURL('/');
const web3SchemeProtocol = 'web3';
const web3Scheme = web3SchemeProtocol + '://';
const dataScheme = 'data:';
const httpScheme = 'http://';
const httpsScheme = 'https://';
const web3ScriptUrlScheme = 'web3scripturl://';
const testHttpUrl = 'https://test.null';
const testHttpUrlLength = testHttpUrl.length;
const noEscapeNeededRegex = /^[-_~#$*()[\]{}?+=:;|/., \w]+$/i;

// Escape a string for use as a JavaScript string literal.
function escape(s: string): jsExpression {
	if (encodeURIComponent(s) === s || s.match(noEscapeNeededRegex)) {
		return '"' + s + '"';
	}
	return 'decodeURIComponent("' + encodeURIComponent(s) + '")';
}

const chromeExtensionPrefixEsc = escape(chromeExtensionPrefix);
const web3SchemeProtocolEsc = escape(web3SchemeProtocol);
const web3SchemeEsc = escape(web3Scheme);
const dataSchemeEsc = escape(dataScheme);
const httpSchemeEsc = escape(httpScheme);
const httpsSchemeEsc = escape(httpsScheme);
const web3ScriptUrlSchemeEsc = escape(web3ScriptUrlScheme);
const testHttpUrlEsc = escape(testHttpUrl);

// Prevent changes to a property of a given object.
function sealProperty(obj: jsVarName, propName: jsVarName, propDict: jsExpression): jsStatement {
	let escapedProp = escape(propName);
	return (
`(() => {
	let obj = ${obj};
	let propDict = ${propDict};
	while (obj !== null) {
		if (Object.getOwnPropertyDescriptor(obj, ${escapedProp})) {
			Object.defineProperty(obj, ${escapedProp}, propDict);
		}
		obj = Object.getPrototypeOf(obj);
	}
})()`
	);
}

function sealPropertyToValue(obj: jsVarName, propName: jsVarName, value: jsExpression): jsStatement {
	return sealProperty(obj, propName, `{"value": ${value}, "writable": false, "configurable": false}`);
}

// Nullify a property of the window object.
function nullWindowProperty(propName: jsVarName): jsStatements {
	return [
		'var ' + propName + ' = null',
		'window.' + propName + ' = null',
		sealPropertyToValue('window', propName, 'null'),
	];
}

// Nullify a property of the navigator object.
function nullNavigatorProperty(propName: jsVarName): jsStatements {
	return [
		'navigator.' + propName + ' = null',
		sealPropertyToValue('navigator', propName, 'null'),
	];
}

// Wrap an already-defined function within another function.
function wrapFunction(obj: jsVarName, funcName: jsVarName, wrapperFunc: jsFunction): jsStatement {
	let escapedFuncName = escape(funcName);
	let signatureArgs = wrapperFunc.argNames.join(', ');
	let wrappedFuncBody = wrapperFunc.body('origObj', 'origFunc').join(';\n\t\t\t\t\t');
	return (
`(() => {
	let obj = ${obj};
	let isTopLevel = true;
	while (obj !== null) {
		if (isTopLevel || Object.getOwnPropertyDescriptor(obj, ${escapedFuncName})) {
			(() => {
				let origObj = obj;
				let origFunc = obj.${funcName}.bind(origObj);
				let wrapped = function(${signatureArgs}) {
					${wrappedFuncBody}
				};
				obj.${funcName} = wrapped.bind(origObj);
				Object.defineProperty(obj, ${escapedFuncName}, {"writable": false, "configurable": false});
			})();
			isTopLevel = false;
		}
		obj = Object.getPrototypeOf(obj);
	}
})()`
	);
}

// Return the setter function of a property on an object.
function getSetter(obj: jsVarName, propName: jsVarName): jsExpression {
	let escapedProp = escape(propName);
	return (
`(() => {
	let setterObj = ${obj};
	while (setterObj !== null && !Object.getOwnPropertyDescriptor(setterObj, ${escapedProp})) {
		setterObj = Object.getPrototypeOf(setterObj);
	}
	if (setterObj !== null) {
		return Object.getOwnPropertyDescriptor(setterObj, ${escapedProp}).set.bind(${obj});
	}
	return null;
})()`
	);
}

function getEmulatedStorage(): jsExpression {
	return (
`(() => {
	// Null-prototype backing: a plain object would answer getItem("__proto__")
	// and getItem("constructor") with the inherited prototype members instead
	// of null, which no real Storage object ever returns.
	let backing = Object.create(null);
	let storageObject = {
		'key': ((index) => {
			let i = 0;
			for (let keyName in backing) {
				if (i == index) {
					return keyName;
				}
				i++;
			}
			return null;
		}),
		'getItem': ((keyName) => {
			keyName = '' + keyName;
			if (!(keyName in backing)) {
				return null;
			}
			// Storage only ever stores strings.
			return backing[keyName];
		}),
		'setItem': ((keyName, keyValue) => {
			backing['' + keyName] = '' + keyValue;
		}),
		'removeItem': ((keyName) => {
			delete backing['' + keyName];
		}),
		'clear': (() => {
			let allKeys = [];
			for (let keyName in backing) {
				allKeys.push(keyName);
			}
			for (let keyName of allKeys) {
				delete backing[keyName];
			}
		}),
	};
	Object.defineProperty(storageObject, "length", {
		"get": () => {
			let i = 0;
			for (let keyName in backing) {
				i++;
			}
			return i;
		},
		"configurable": false,
	});
	return storageObject;
})()`
	);
}

function getEmulatedCookieProperty(): jsExpression {
	return (
`(() => {
	// Null-prototype: a cookie named "__proto__" or "constructor" must become a
	// plain entry, not reach into the prototype chain.
	let cookies = Object.create(null);
	return {
		'get': () => {
			let cookieString = '';
			let isFirstCookie = true;
			for (let keyName in cookies) {
				if (!isFirstCookie) {
					cookieString += ';';
				} else {
					isFirstCookie = false;
				}
				let cookieValue = cookies[keyName];
				if (cookieValue === '') {
					cookieString += keyName;
				} else {
					cookieString += keyName + '=' + cookieValue;
				}
			}
			return cookieString;
		},
		'set': (newCookie) => {
			let semicolonIndex = newCookie.indexOf(';');
			if (semicolonIndex !== -1) {
				newCookie = newCookie.substring(0, semicolonIndex);
			}
			let equalIndex = newCookie.indexOf('=');
			if (equalIndex !== -1) {
				let keyName = newCookie.substring(0, equalIndex);
				let cookieValue = newCookie.substring(equalIndex + 1);
				cookies[keyName] = cookieValue;
			} else {
				cookies[newCookie] = '';
			}
		},
		'configurable': false,
	};
})()`
	);
}

// Prevent manipulation of new window objects through `window.open`.
const wrapWindowOpen = [wrapFunction('window', 'open', {
	'argNames': ['url', 'target', 'windowFeatures'],
	'body': (origObj: jsVarName, origFuncName: jsVarName): jsStatements => {
		return [
			`${origFuncName}(url, target, windowFeatures)`,
			`return null`
		];
	},
})];

const emulateStorage: jsStatements = [
	sealPropertyToValue('window', 'localStorage', getEmulatedStorage()),
	`var localStorage = window.localStorage`,
	sealPropertyToValue('window', 'sessionStorage', getEmulatedStorage()),
	`var sessionStorage = window.sessionStorage`,
	sealProperty('document', 'cookie', getEmulatedCookieProperty()),
];

const staticInit: jsStatements = [].concat(
	nullWindowProperty('chrome'),
	nullWindowProperty('browser'),
	wrapWindowOpen,
	emulateStorage,
	nullNavigatorProperty('registerProtocolHandler'),
);

export class initScript {
	readonly url: web3Url;
	readonly escapedOrigin: string;
	readonly escapedPath: string;

	constructor(url: web3Url) {
		this.url = url;
		this.escapedOrigin = escape(url.origin());
		this.escapedPath = escape(url.path);
	}

	protected scriptUrl = (href: jsExpression): jsExpression => {
		return (
`(() => {
	let url;
	if (${href}.startsWith(${web3SchemeEsc}) || ${href}.startsWith(${httpsSchemeEsc}) || ${href}.startsWith(${httpSchemeEsc}) || ${href}.startsWith(${dataSchemeEsc})) {
		url = ${href};
	} else if (${href}.startsWith("//")) {
		url = ${web3SchemeProtocolEsc} + ${href};
	} else if (${href}.startsWith("/")) {
		url = ${this.escapedOrigin} + ${href};
	} else {
		url = ${this.escapedOrigin} + (new URL(${href}, ${testHttpUrlEsc} + ${this.escapedPath}).href.substring(${testHttpUrlLength}));
	}
	return ${chromeExtensionPrefixEsc} + ${web3ScriptUrlSchemeEsc} + btoa(String.fromCharCode.apply(null, Array.from(new TextEncoder().encode(url))));
})()`
		);
	}

	// An expression that forces a sandbox without "allow-same-origin" onto an
	// iframe. A frame that starts in this document's origin (about:blank,
	// srcdoc, "javascript:" navigations) inherits the extension origin but
	// never runs this init script: it would be a realm with extension origin
	// and access to the extension's storage. The sandbox turns that realm into
	// an opaque origin instead. Frames loaded from a real src keep their normal
	// (cross-origin) behavior and are not touched: see wrapFrameProperties.
	protected hardenIframeSandbox = (): jsExpression => {
		return (
`((frame) => {
	// Record the sandbox this frame had before we touched it, so it can be
	// restored if the frame later navigates to a real (cross-origin) src.
	// Only the first harden records the original; after a restore the marker
	// is deleted, so a later harden re-records the value at that point.
	if (frame[w3gSandboxMark] === undefined) {
		frame[w3gSandboxMark] = frame.getAttribute("sandbox");
	}
	let sandbox = frame.getAttribute("sandbox");
	if (sandbox === null) {
		frame.setAttribute("sandbox", "allow-scripts");
		return;
	}
	let keptTokens = [];
	for (let token of sandbox.split(/\\s+/)) {
		if (token !== "" && token.toLowerCase() !== "allow-same-origin") {
			keptTokens.push(token);
		}
	}
	frame.setAttribute("sandbox", keptTokens.join(" "));
})`
		);
	}

	// Restores the sandbox a frame had before this script hardened it. Frames
	// the page sandboxed on its own carry no marker and are left untouched, so
	// navigating an inherited-origin frame to a real src drops only the sandbox
	// we added (letting it become a normal cross-origin frame again).
	protected restoreIframeSandbox = (): jsExpression => {
		return (
`((frame) => {
	if (frame[w3gSandboxMark] === undefined) {
		return;
	}
	let original = frame[w3gSandboxMark];
	if (original === null) {
		frame.removeAttribute("sandbox");
	} else {
		frame.setAttribute("sandbox", original);
	}
	delete frame[w3gSandboxMark];
})`
		);
	}

	// Returns whether a frame loaded from the given src would start in this
	// document's origin: "" (about:blank, the attribute being absent) and
	// "javascript:" navigate into an inherited realm, like srcdoc does.
	// The local variable is deliberately not called "src": the expression is
	// inlined next to a "let src" binding, and shadowing it would put the
	// inlined read in its temporal dead zone.
	protected inheritsDocumentOrigin = (srcExpr: jsExpression): jsExpression => {
		return (
`(() => {
	let frameSrc = ("" + (${srcExpr})).trim().toLowerCase();
	return frameSrc === "" || frameSrc === "about:blank" || frameSrc.startsWith("javascript:");
})()`
		);
	}

	// Forces the sandbox onto every frame of the given subtree that would
	// otherwise start in this document's origin. Used after a markup insertion,
	// where the HTML parser creates the frames without going through
	// document.createElement().
	protected hardenFrameTree = (): jsExpression => {
		return (
`((root) => {
	if (root === null || root === undefined || typeof root.querySelectorAll !== "function") {
		return;
	}
	for (let frame of root.querySelectorAll("iframe,frame")) {
		if (frame.getAttribute("srcdoc") !== null) {
			(${this.hardenIframeSandbox()})(frame);
			continue;
		}
		let src = frame.getAttribute("src");
		if (src === null || (${this.inheritsDocumentOrigin('src')})) {
			(${this.hardenIframeSandbox()})(frame);
		}
	}
})`
		);
	}

	protected hijackCreatedElementBody = (tagNameExpr: jsExpression, callArgs: jsVarName[]): ((origObj: jsVarName, origFuncName: jsVarName) => jsStatements) => {
		return (origObj: jsVarName, origFuncName: jsVarName) => {
			return [
				`let tagNameLower = ('' + (${tagNameExpr})).toLowerCase()`,
				`let tag = ${origFuncName}(${callArgs.join(', ')})`,
				`if (tagNameLower === "script") {
					let originalSetter = ${getSetter('tag', 'src')};
					Object.defineProperty(tag, "src", {
						"get": () => {
							return tag["_src"];
						},
						"set": (src) => {
							tag["_src"] = ${this.scriptUrl('src')};
							if (originalSetter !== null) {
								originalSetter(tag["_src"]);
							}
						},
						"configurable": false,
					});
				}`,
				`if (tagNameLower === "link") {
					let asSetter = ${getSetter('tag', 'as')};
					let hrefSetter = ${getSetter('tag', 'href')};
					Object.defineProperty(tag, "as", {
						"get": () => {
							return tag["_as"];
						},
						"set": (linkAs) => {
							tag["_as"] = linkAs;
							if (asSetter !== null) {
								asSetter(linkAs);
							}
							if (linkAs === "script" && tag["_href"]) {
								tag["_href"] = ${this.scriptUrl('tag["_href"]')};
								if (hrefSetter !== null) {
									hrefSetter(tag["_href"]);
								}
							}
						},
						"configurable": false,
					});
					Object.defineProperty(tag, "href", {
						"get": () => {
							return tag["_href"];
						},
						"set": (href) => {
							if (tag["_as"] === "script") {
								tag["_href"] = ${this.scriptUrl('href')};
							} else {
								tag["_href"] = href;
							}
							if (hrefSetter !== null) {
								hrefSetter(tag["_href"]);
							}
						},
						"configurable": false,
					});
				}`,
				`return tag`,
			];
		};
	}

	protected wrapDocumentCreateElement = (): jsStatement => {
		return wrapFunction('document', 'createElement', {
			'argNames': ['tagName', 'options'],
			'body': this.hijackCreatedElementBody('tagName', ['tagName', 'options']),
		});
	}

	protected wrapDocumentCreateElementNS = (): jsStatement => {
		return wrapFunction('document', 'createElementNS', {
			'argNames': ['namespaceURI', 'qualifiedName', 'options'],
			'body': this.hijackCreatedElementBody('qualifiedName', ['namespaceURI', 'qualifiedName', 'options']),
		});
	}

	// Hardens the frames that would otherwise get a same-origin realm without
	// this init script, and leaves every other frame alone:
	// - assigning srcdoc always starts the frame in the inherited origin;
	// - assigning src = ""/"about:blank"/"javascript:" does too;
	// - a real src (http, web3, ...) gets a normal frame and is not touched.
	// The two properties are redefined with their original attributes
	// (enumerable/configurable), so the wrapping is not observable.
	protected wrapFrameProperties = (): jsStatement => {
		return (
`(() => {
	let proto = HTMLIFrameElement.prototype;
	let harden = ${this.hardenIframeSandbox()};
	let restore = ${this.restoreIframeSandbox()};
	// "release" is called when the assigned value does NOT inherit this
	// document's origin: a frame we previously hardened (srcdoc / about:blank)
	// navigating to a real src must drop the sandbox we added, otherwise it
	// would stay an opaque origin instead of becoming a normal cross-origin
	// frame. Frames we never hardened carry no marker and are left alone.
	let wrapSetter = function(propName, needsHarden, release) {
		let descriptor = Object.getOwnPropertyDescriptor(proto, propName);
		if (descriptor === undefined || descriptor.get === undefined || descriptor.set === undefined) {
			return;
		}
		let originalGet = descriptor.get;
		let originalSet = descriptor.set;
		// Plain functions, not arrows: "this" must be the frame being assigned to.
		Object.defineProperty(proto, propName, {
			"get": function() {
				return originalGet.call(this);
			},
			"set": function(value) {
				if (needsHarden(value)) {
					harden(this);
				} else if (typeof release === "function") {
					release(this);
				}
				originalSet.call(this, value);
			},
			"configurable": descriptor.configurable,
			"enumerable": descriptor.enumerable,
		});
	};
	wrapSetter("srcdoc", function() {
		return true;
	});
	wrapSetter("src", function(src) {
		return ${this.inheritsDocumentOrigin('src')};
	}, restore);
})()`
		);
	}

	// Covers the frames created by the HTML parser: innerHTML and
	// insertAdjacentHTML build them without document.createElement(), so the
	// setters wrapped above are the only place such a frame becomes visible.
	protected wrapFrameInsertion = (): jsStatement => {
		return (
`(() => {
	let hardenFrameTree = ${this.hardenFrameTree()};
	let descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
	if (descriptor !== undefined && descriptor.get !== undefined && descriptor.set !== undefined) {
		let originalSet = descriptor.set;
		Object.defineProperty(Element.prototype, "innerHTML", {
			"get": descriptor.get,
			"set": function(html) {
				originalSet.call(this, html);
				hardenFrameTree(this);
			},
			"configurable": descriptor.configurable,
			"enumerable": descriptor.enumerable,
		});
	}
	let originalInsertAdjacentHTML = Element.prototype.insertAdjacentHTML;
	if (typeof originalInsertAdjacentHTML === "function") {
		Element.prototype.insertAdjacentHTML = function(position, html) {
			let result = originalInsertAdjacentHTML.call(this, position, html);
			// "beforebegin"/"afterend" insert into the parent, the two "end"
			// positions insert into the element itself.
			let normalizedPosition = ("" + position).toLowerCase();
			hardenFrameTree((normalizedPosition === "beforebegin" || normalizedPosition === "afterend")
				? this.parentNode : this);
			return result;
		};
	}
})()`
		);
	}

	// Hardens or restores a single frame based on its current attributes, used
	// by the mutation observer for frames the property setters do not see:
	// static <iframe srcdoc> parsed from the initial HTML, and
	// setAttribute("srcdoc")/setAttribute("src") which mutate the content
	// attribute without invoking the IDL setter we wrapped.
	protected hardenFrameElement = (): jsExpression => {
		return (
`((frame) => {
	if (frame === null || frame === undefined) {
		return;
	}
	let harden = ${this.hardenIframeSandbox()};
	let restore = ${this.restoreIframeSandbox()};
	if (frame.getAttribute("srcdoc") !== null) {
		harden(frame);
		return;
	}
	let src = frame.getAttribute("src");
	if (src === null || (${this.inheritsDocumentOrigin('src')})) {
		harden(frame);
	} else {
		restore(frame);
	}
})`
		);
	}

	// Watches the document for frames added by the parser or for src/srcdoc
	// attribute mutations, and hardens/restores them. This closes the gap left
	// by the property setters: static markup and setAttribute() do not go
	// through IDL setters. An initial sweep covers frames that already exist
	// when the init script runs.
	protected watchFrameMutations = (): jsStatement => {
		return (
`(() => {
	if (typeof MutationObserver !== "function") {
		return;
	}
	let hardenFrameElement = ${this.hardenFrameElement()};
	let observer = new MutationObserver((mutations) => {
		for (let m of mutations) {
			if (m.type === "childList") {
				for (let node of m.addedNodes) {
					if (node.nodeType !== 1) {
						continue;
					}
					if (node.matches && node.matches("iframe,frame")) {
						hardenFrameElement(node);
					}
					if (node.querySelectorAll) {
						let frames = node.querySelectorAll("iframe,frame");
						for (let f of frames) {
							hardenFrameElement(f);
						}
					}
				}
			} else if (m.type === "attributes") {
				let target = m.target;
				if (target && target.matches && target.matches("iframe,frame")) {
					hardenFrameElement(target);
				}
			}
		}
	});
	let root = document.documentElement;
	if (root) {
		for (let f of root.querySelectorAll("iframe,frame")) {
			hardenFrameElement(f);
		}
		observer.observe(root, {
			childList: true,
			subtree: true,
			attributes: true,
			attributeFilter: ["srcdoc", "src"],
		});
	}
})()`
		);
	}

	render = (): string => {
		return [
			// Marker key shared by the harden/restore helpers: a Symbol keeps it
			// non-enumerable and avoids colliding with any page-defined expando.
			'const w3gSandboxMark = Symbol("w3g-sandbox")',
		].concat(
			staticInit,
			[
				this.wrapDocumentCreateElement(),
				this.wrapDocumentCreateElementNS(),
				this.wrapFrameProperties(),
				this.wrapFrameInsertion(),
				this.watchFrameMutations(),
			],
		).join(';\n');
	}
}
