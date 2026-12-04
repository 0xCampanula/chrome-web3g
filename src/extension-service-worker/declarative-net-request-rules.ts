const chromeExtensionPrefix = chrome.runtime.getURL('/');
const chromeExtensionPrefixLength = chromeExtensionPrefix.length;
const web3Scheme = 'web3://';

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

// Generate declarativeNetRequest redirect rules for redirecting requests
// to the extension service worker.
export function getDeclarativeNetRequestRules(): chrome.declarativeNetRequest.Rule[] {
	let rules: chrome.declarativeNetRequest.Rule[] = [
		// Internal *.web3 rewrite rule, variant with the chain ID encoded as an
		// extra subdomain label: https://name.<chainId>.web3/path
		// (higher priority than the plain variant below, which also matches).
		{
			'id': 1,
			'priority': 2,
			'action': {
				'type': chrome.declarativeNetRequest.RuleActionType.REDIRECT,
				'redirect': {
					'regexSubstitution': chromeExtensionPrefix + web3Scheme + '\\1' + '.' + '\\2' + '\\3',
				},
			},
			'condition': {
				'regexFilter': '^https?://([^/]+?)\\.(\\d+)\\.web3(?::\\d+)?(|[/?#].*)$',
				'resourceTypes': allDeclarativeNetRequestRuleResourceTypes,
			},
		},
		// Internal *.web3 rewrite rule, plain variant: https://name.web3/path
		{
			'id': 2,
			'priority': 1,
			'action': {
				'type': chrome.declarativeNetRequest.RuleActionType.REDIRECT,
				'redirect': {
					'regexSubstitution': chromeExtensionPrefix + web3Scheme + '\\1\\2',
				},
			},
			'condition': {
				'regexFilter': '^https?://([^/]+?)\\.web3(?::\\d+)?(|[/?#].*)$',
				'resourceTypes': allDeclarativeNetRequestRuleResourceTypes,
			},
		},
		// Special-case *.w3eth.io rewrite rule:
		{
			'id': 1000,
			'priority': 1,
			'action': {
				'type': chrome.declarativeNetRequest.RuleActionType.REDIRECT,
				'redirect': {
					'regexSubstitution': chromeExtensionPrefix + web3Scheme + '\\1.eth\\2',
				},
			},
			'condition': {
				'regexFilter': '^https?://([^/]+)\\.w3eth\\.io(?::\\d+)?(|[/?#].*)$',
				'resourceTypes': allDeclarativeNetRequestRuleResourceTypes,
			},
		},
	];
	// w3link supports numeric chain IDs only; EIP-3770 short names are not
	// resolved. https://name.<chainId>.w3link.io/path -> web3://name.<chainId>/path
	rules.push({
		'id': 1001,
		'priority': 1,
		'action': {
			'type': chrome.declarativeNetRequest.RuleActionType.REDIRECT,
			'redirect': {
				'regexSubstitution': chromeExtensionPrefix + web3Scheme + '\\1' + '.' + '\\2' + '\\3',
			},
		},
		'condition': {
			'regexFilter': '^https?://([^/]+)\\.(\\d+)\\.w3link\\.io(?::\\d+)?(|[/?#].*)$',
			'resourceTypes': allDeclarativeNetRequestRuleResourceTypes,
		},
	});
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
	match = url.match(/^https?:\/\/([^\/]+)\.w3eth\.io(?::\d+)?([\/?#].*)?$/i);
	if (match) {
		return chromeExtensionPrefix + web3Scheme + match[1] + '.eth' + (match[2] ?? '/');
	}
	// Numeric chain ID label: name.<chainId>.w3link.io
	match = url.match(/^https?:\/\/([^\/]+)\.(\d+)\.w3link\.io(?::\d+)?([\/?#].*)?$/i);
	if (match) {
		return chromeExtensionPrefix + web3Scheme + match[1] + '.' + match[2] + (match[3] ?? '/');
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
