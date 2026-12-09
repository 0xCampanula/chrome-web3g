const chromeExtensionPrefix = chrome.runtime.getURL('/');
const web3Scheme = 'web3://';

// Short chain names served by the *.w3link.io gateway, mapped to the chain id
// this extension serves them from. The gateway documents more of them
// (arb-nova, matic, maticmum, zkevmtest, qkc-s0, qkc-d-s0,
// storyprotocoltest, injective); those are deliberately absent: rewriting one
// would turn a working gateway URL into a "chain not found" error, because this
// extension has no endpoints for it. Leaving them alone lets the request go to
// the remote gateway, which does serve them.
// Every entry must also exist in web3gprotocol's chain list with the same id
// (see chainlist.js shortName) -- a name that resolves to a chain the client
// cannot reach is worse than no rewrite at all. Names are lowercased because
// the gateway's host labels are.
const w3linkShortNames: Array<[string, number]> = [
	['eth', 1],
	['sep', 11155111],
	['oeth', 10],
	['arb1', 42161],
	['metis-andromeda', 1088],
	['bnb', 56],
	['bnbt', 97],
	['avax', 43114],
	['fuji', 43113],
	['base', 8453],
];

// Escape a short name for use inside a regexFilter (only "-" and "_" occur,
// but a future name must not be able to change the rule's meaning).
const escapeForRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const w3linkShortNameToChainId = (shortName: string): number | null => {
	const wanted = shortName.toLowerCase();
	for (const [name, chainId] of w3linkShortNames) {
		if (name === wanted) {
			return chainId;
		}
	}
	return null;
};

// List of all declarativeNetRequest rule resource types. Top-level
// navigations (MAIN_FRAME) are intentionally excluded: they are handled by
// the webNavigation listener, because Chrome blocks renderer-initiated
// redirects to extension pages.
const allDeclarativeNetRequestRuleResourceTypes: chrome.declarativeNetRequest.ResourceType[] = [
	chrome.declarativeNetRequest.ResourceType.SUB_FRAME,
	chrome.declarativeNetRequest.ResourceType.STYLESHEET,
	chrome.declarativeNetRequest.ResourceType.SCRIPT,
	chrome.declarativeNetRequest.ResourceType.IMAGE,
	chrome.declarativeNetRequest.ResourceType.FONT,
	chrome.declarativeNetRequest.ResourceType.OBJECT,
	chrome.declarativeNetRequest.ResourceType.XMLHTTPREQUEST,
	chrome.declarativeNetRequest.ResourceType.PING,
	chrome.declarativeNetRequest.ResourceType.CSP_REPORT,
	chrome.declarativeNetRequest.ResourceType.MEDIA,
	chrome.declarativeNetRequest.ResourceType.WEBSOCKET,
	chrome.declarativeNetRequest.ResourceType.OTHER,
];

// A gateway rule is always the same pair: match a gateway URL, substitute the
// internal extension URL. Building them from one factory keeps the condition
// and the action from drifting apart, which matters because
// convertWeb3HttpsUrl() below must mirror every rule exactly (a URL the rules
// do not rewrite is also not converted, and goes to real DNS).
const redirectRule = (id: number, priority: number, regexFilter: string, regexSubstitution: string): chrome.declarativeNetRequest.Rule => ({
	'id': id,
	'priority': priority,
	'action': {
		'type': chrome.declarativeNetRequest.RuleActionType.REDIRECT,
		'redirect': {
			'regexSubstitution': regexSubstitution,
		},
	},
	'condition': {
		'regexFilter': regexFilter,
		'resourceTypes': allDeclarativeNetRequestRuleResourceTypes,
	},
});

// Generate declarativeNetRequest redirect rules for redirecting requests
// to the extension service worker.
export function getDeclarativeNetRequestRules(): chrome.declarativeNetRequest.Rule[] {
	const rules: chrome.declarativeNetRequest.Rule[] = [
		// Internal *.web3 rewrite, chain ID encoded as an extra subdomain label:
		// https://name.<chainId>.web3/path -> web3://name.<chainId>/path
		// (higher priority than the plain variant below, which also matches).
		redirectRule(1, 2,
			'^https?://([^/]+?)\\.(\\d+)\\.web3(?::\\d+)?(|[/?#].*)$',
			chromeExtensionPrefix + web3Scheme + '\\1' + '.' + '\\2' + '\\3'),
		// Internal *.web3 rewrite, plain variant: https://name.web3/path
		redirectRule(2, 1,
			'^https?://([^/]+?)\\.web3(?::\\d+)?(|[/?#].*)$',
			chromeExtensionPrefix + web3Scheme + '\\1\\2'),
		// *.w3eth.io single-chain gateway, name form:
		// https://name.w3eth.io/path -> web3://name.eth/path
		redirectRule(1000, 1,
			'^https?://([^/]+)\\.w3eth\\.io(?::\\d+)?(|[/?#].*)$',
			chromeExtensionPrefix + web3Scheme + '\\1.eth\\2'),
		// *.w3eth.io, contract address form:
		// https://0x79a7...243.w3eth.io/render/78/0 -> web3://0x79a7...243/render/78/0
		// Higher priority than the rule above, which would otherwise append
		// ".eth" to the address and turn it into an unresolvable hostname.
		//
		// The address is matched as "0x" + one-or-more hex digits rather than
		// the exact "0x" + 40 hex digits it really is: Chrome compiles every
		// regexFilter with RE2 and rejects one whose compiled form exceeds a
		// 2KB memory limit, and ANY bounded repetition of a character class
		// ("{40}", "{20}{20}", "{1,40}", even with case-insensitive matching)
		// blows that limit. Because updateDynamicRules() is atomic, a single
		// rejected rule leaves the whole rule set unregistered -- which
		// silently disabled every gateway rewrite (images and other
		// subresources then fell through to real DNS, while top-level
		// navigations kept working through webNavigation). An unbounded "+"
		// compiles to a tiny automaton and is the only form that is accepted.
		// The gateway only ever publishes full addresses here, so the looser
		// match costs nothing in practice; convertWeb3HttpsUrl() below still
		// requires exactly 40 digits before treating a label as an address, so
		// a short "0xabc" label keeps going through the name form there.
		redirectRule(1009, 2,
			'^https?://(0x[0-9a-fA-F]+)\\.w3eth\\.io(?::\\d+)?(|[/?#].*)$',
			chromeExtensionPrefix + web3Scheme + '\\1\\2'),
		// *.w3link.io all-chains gateway, numeric chain ID label:
		// https://name.<chainId>.w3link.io/path -> web3://name.<chainId>/path
		redirectRule(1001, 1,
			'^https?://([^/]+)\\.(\\d+)\\.w3link\\.io(?::\\d+)?(|[/?#].*)$',
			chromeExtensionPrefix + web3Scheme + '\\1' + '.' + '\\2' + '\\3'),
	];
	// *.w3link.io short chain name label, as published by the gateway:
	// https://name.sep.w3link.io/path -> web3://name.11155111/path
	// The web3:// grammar carries numeric chain ids only, so the short name is
	// resolved here rather than passed through. One rule per name (a regex
	// substitution cannot map a name to an id), starting at 1100 so the ids stay
	// clear of the historical 1001-1006 gateway rules.
	let shortNameRuleId = 1100;
	for (const [shortName, chainId] of w3linkShortNames) {
		rules.push(redirectRule(shortNameRuleId++, 1,
			'^https?://([^/]+)\\.' + escapeForRegex(shortName) + '\\.w3link\\.io(?::\\d+)?(|[/?#].*)$',
			chromeExtensionPrefix + web3Scheme + '\\1' + '.' + chainId + '\\2'));
	}
	return rules;
}

// Convert an https URL on a web3 gateway domain (*.web3, *.w3eth.io,
// *.w3link.io) to the equivalent internal extension page URL, or null when
// the URL does not match any known gateway format. Mirrors the redirect
// rules below; used for top-level navigations, which cannot be redirected
// to extension pages by declarativeNetRequest (Chrome blocks
// renderer-initiated navigations to chrome-extension:// URLs with
// ERR_BLOCKED_BY_CLIENT).
// The patterns accept an optional ":port" and end on the path, query or
// fragment (or nothing at all): toRewritable() produces URLs such as
// https://name.1.web3?x=1, and a gateway link may carry a port. Rules and
// converter must stay identical, or a navigation the rules do not rewrite is
// also not converted and goes to real DNS (ERR_NAME_NOT_RESOLVED).
export async function convertWeb3HttpsUrl(url: string): Promise<string | null> {
	let match = url.match(/^https?:\/\/([^\/]+?)\.(\d+)\.web3(?::\d+)?([\/?#].*)?$/i);
	if (match) {
		return chromeExtensionPrefix + web3Scheme + match[1] + '.' + match[2] + (match[3] ?? '/');
	}
	match = url.match(/^https?:\/\/([^\/]+?)\.web3(?::\d+)?([\/?#].*)?$/i);
	if (match) {
		return chromeExtensionPrefix + web3Scheme + match[1] + (match[2] ?? '/');
	}
	match = url.match(/^https?:\/\/(0x[0-9a-fA-F]{40})\.w3eth\.io(?::\d+)?([\/?#].*)?$/i);
	if (match) {
		return chromeExtensionPrefix + web3Scheme + match[1] + (match[2] ?? '/');
	}
	match = url.match(/^https?:\/\/([^\/]+)\.w3eth\.io(?::\d+)?([\/?#].*)?$/i);
	if (match) {
		return chromeExtensionPrefix + web3Scheme + match[1] + '.eth' + (match[2] ?? '/');
	}
	// Numeric chain ID label: name.<chainId>.w3link.io
	match = url.match(/^https?:\/\/([^\/]+)\.(\d+)\.w3link\.io(?::\d+)?([\/?#].*)?$/i);
	if (match) {
		return chromeExtensionPrefix + web3Scheme + match[1] + '.' + match[2] + (match[3] ?? '/');
	}
	// Short chain name label: name.<shortName>.w3link.io. Only the names in
	// w3linkShortNames are rewritten; any other label is left to the remote
	// gateway (see the table's comment).
	match = url.match(/^https?:\/\/([^\/]+)\.([a-z0-9-]+)\.w3link\.io(?::\d+)?([\/?#].*)?$/i);
	if (match) {
		const chainId = w3linkShortNameToChainId(match[2]);
		if (chainId !== null) {
			return chromeExtensionPrefix + web3Scheme + match[1] + '.' + chainId + (match[3] ?? '/');
		}
	}
	return null;
}

// Every declarativeNetRequest rule ID this extension has ever registered as a
// dynamic rule. Upgrades MUST remove all of them: a rule left over from an
// older version keeps rewriting gateway URLs it no longer should (a stale
// EIP-3770 short-name rewrite makes the gateway answer HTTP 400), and dynamic
// rules survive extension updates.
//   1, 2        internal *.web3 rewrites (chain ID label and plain form)
//   1000        *.w3eth.io rewrite
//   1001-1006   historical gateway rewrites (incl. *.w3link.io short names)
const pastDeclarativeNetRequestRuleIds: number[] = [1, 2, 1000, 1001, 1002, 1003, 1004, 1005, 1006];

// Get the IDs of declarativeNetRequest rules.
// This function should return all the IDs used by any declarativeNetRequest rules
// that any version of this extension ever used.
export function getAllPastDeclarativeNetRequestRuleIds(): number[] {
	let ruleIds = [...pastDeclarativeNetRequestRuleIds];
	for (let rule of getDeclarativeNetRequestRules()) {
		if (!ruleIds.includes(rule.id)) {
			ruleIds.push(rule.id);
		}
	}
	return ruleIds;
}
