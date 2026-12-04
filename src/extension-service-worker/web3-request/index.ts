import { Config, getConfig } from '../config';
import { web3Url } from '../web3-url';
import { Client } from 'web3gprotocol';

// A key-value dictionary of HTTP headers.
// Keys are case-insensitive.
interface httpHeaders {
	[key: string]: string
}

// The result of fetching a ERC-4804 URL.
export interface web3FetchResult {
	output: ReadableStream;
	httpCode: number;
	httpHeaders: httpHeaders;
}

// Chain data as returned by Config.toDefaultChainListData().
interface chainListEntry {
	id: number;
	name: string;
	shortName: string;
	rpcUrls: string[];
	contracts: any;
}

// Upper bound of retained Client instances. Each entry pins one endpoint of
// one chain list; a handful is plenty for normal browsing and the bound keeps
// a long-lived service worker from growing without limit.
const clientCacheMaxEntries = 16;

// Cached Client instances, keyed by "<chain list fingerprint>:<chain id>:<endpoint
// index>". The library keeps its per-contract resolveMode results and its
// chain clients (and their transports) inside the Client, so a new Client per
// request throws all of that away and costs an extra eth_call per subresource
// of the same page. Sharing the instance across requests reuses those caches;
// the fingerprint in the key drops them as soon as the user changes the
// configuration on the options page.
const clientCache = new Map<string, Client>();

// Short hash of the configured chain list. Only the chain ids and their
// endpoint lists matter: those are what Client instances are built from.
function chainListFingerprint(chainList: chainListEntry[]): string {
	let serialized = '';
	for (let chain of chainList) {
		serialized += chain.id + ':' + chain.rpcUrls.join(',') + ';';
	}
	// FNV-1a, 32 bit: cheap and good enough for a cache key.
	let hash = 0x811c9dc5;
	for (let i = 0; i < serialized.length; i++) {
		hash ^= serialized.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(16);
}

// Returns the Client for one chain list with one endpoint of the requested
// chain pinned, creating and caching it on first use.
function getPinnedClient(chainList: chainListEntry[], chainId: number, endpointIndex: number): Client {
	// The chain id is part of the key: the pinned list is built for one chain,
	// so a Client cached for another chain must not be reused.
	const cacheKey = chainListFingerprint(chainList) + ':' + chainId + ':' + endpointIndex;
	const cached = clientCache.get(cacheKey);
	if (cached !== undefined) {
		// Refresh the insertion order so the least recently used entry is the
		// one evicted below.
		clientCache.delete(cacheKey);
		clientCache.set(cacheKey, cached);
		return cached;
	}
	// Only the requested chain needs pinning; the rest are passed through.
	const pinnedChainList = chainList.map((chain) => {
		if (chain.id !== chainId || chain.rpcUrls.length === 0) {
			return chain;
		}
		return {...chain, 'rpcUrls': [chain.rpcUrls[endpointIndex % chain.rpcUrls.length]]};
	});
	const client = new Client(pinnedChainList, {
		'multipleRpcMode': 'fallback',
	});
	if (clientCache.size >= clientCacheMaxEntries) {
		const oldestKey = clientCache.keys().next().value;
		if (oldestKey !== undefined) {
			clientCache.delete(oldestKey);
		}
	}
	clientCache.set(cacheKey, client);
	return client;
}

export class web3Client {
	config: Config;
	constructor() {
		this.config = getConfig();
	}

	// Fetches the URL with every chain pinned to a single RPC endpoint (by
	// index), so that one attempt is served exclusively by one provider.
	protected fetchWithPinnedEndpoint = async (url: web3Url, chainList: chainListEntry[], endpointIndex: number, bypassChunkCache = false, byteStart: number | null = null): Promise<web3FetchResult> => {
		const client = getPinnedClient(chainList, url.chainId, endpointIndex);
		// bypassChunkCache/byteStart are consumed by the library's fetchUrl
		// (JSDoc-typed JS API); the assertion sidesteps its inferred options
		// shape.
		return client.fetchUrl(url.toString(), {
			'bypassChunkCache': bypassChunkCache,
			'byteStart': byteStart,
		} as any);
	}

	fetchUrl = async (url: web3Url, bypassChunkCache = false, byteStart: number | null = null): Promise<web3FetchResult> => {
		const chainList: chainListEntry[] = await this.config.toDefaultChainListData();
		let rpcUrlCount = 0;
		for (let chain of chainList) {
			if (chain.id == url.chainId) {
				rpcUrlCount = chain.rpcUrls.length;
				break;
			}
		}
		if (rpcUrlCount == 0) {
			throw new Error('No RPC endpoint configured for chain ' + url.chainId);
		}
		// Single-endpoint serving: only one configured endpoint serves a
		// request. The next endpoint is tried only when the request fails
		// before the response is established (mid-stream failures cannot be
		// retried transparently and are surfaced as-is). Errors marked
		// nonRetriable (bad URL, contract has no such resource on this chain)
		// are endpoint-independent: other endpoints would fail identically,
		// so stop immediately instead of burning their rate limits.
		let lastError: any = null;
		for (let i = 0; i < rpcUrlCount; i++) {
			try {
				return await this.fetchWithPinnedEndpoint(url, chainList, i, bypassChunkCache, byteStart);
			} catch (e) {
				lastError = e;
				if (e && (e as any).nonRetriable) {
					throw e;
				}
			}
		}
		throw lastError;
	}
};
