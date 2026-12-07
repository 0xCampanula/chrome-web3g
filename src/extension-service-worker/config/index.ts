import { getDefaultChainList } from 'web3gprotocol/chains';

interface DefaultChainData {
	id: number;
	name: string;
	shortName: string;
	rpcUrls: string[];
	contracts: any;
};

const chromeExtensionPrefix = chrome.runtime.getURL('/');
const keyVersion = chromeExtensionPrefix + 'version';
const keyConfigData = chromeExtensionPrefix + 'config';
const configurationVersion = 1;
const httpsScheme = 'https://';
const httpScheme = 'http://';
const wssScheme = 'wss://';

const criticalChainIDs: number[] = [
	1,        // Ethereum
	10,       // OP Mainnet
	56,       // BNB Smart Chain
	97,       // BNB Smart Chain Testnet
	42161,    // Arbitrum One
	43114,    // Avalance C-Chain
	43113,    // Avalanche Fuji Testnet
	11155111, // Sepolia
	100,      // Gnosis
	8453,     // Base
	169,      // Manta Pacific
	4326,     // MegaETH
	5000,     // Mantle
	59144,    // Linea
	324,      // zkSync
	36900,    // ADI Chain
	167000,   // Taiko
	1027303,  // Facet
	232,      // Lens
	1875,     // Whitechain
	480,      // World Chain
	2020,     // Ronin
	1088,     // Metis Andromeda
	1868,     // Soneium
	3344,     // Pentagon Chain
	1890,     // Lightlink Phoenix
	97741,    // Pepe Unchained V2
	660279,   // Xai
	466,      // AppChain
	550,      // Towns
	33979,    // Funki
	1030,     // Conflux eSpace
	1829,     // PlayBlock
];

// Chains to hide from the options page even though the shared web3gprotocol
// chain list still ships them. That list is also consumed by the CLI and the
// SDK, so a removal scoped to this extension belongs here instead of in the
// dependency.
// Currently empty: the only chain it listed has been dropped from the shared
// chain list itself. The hook stays for the next chain that has to disappear
// from this extension before it is removed upstream.
const removedChainIDs: number[] = [];

// Bundled icon file per chain short name (served by options-handler under
// options/chains/). Chains without an entry show no icon.
const chainIconFiles: {[shortName: string]: string} = {
	'eth':    'eth.webp',
	'oeth':   'oeth.webp',
	'arb1':   'arb1.webp',
	'avax':   'avax.webp',
	'sep':    'sep.webp',
	'fuji':   'fuji.webp',
	'bnb':    'bnb.webp',
	'bnbt':   'bnb.webp',
	'gno':    'gno.webp',
	'base':   'base.webp',
	'mantle': 'mantle.webp',
	'zksync': 'zksync.webp',
	'manta': 'manta.png',
	'megaeth': 'megaeth.jpg',
	'linea': 'linea.svg',
	'adi': 'adi.svg',
	'tko-mainnet': 'tko-mainnet.png',
	'facet': 'facet.png',
	'lens': 'lens.jpg',
	'wch': 'wch.png',
	'wc': 'wc.png',
	'ron': 'ron.png',
	'metis-andromeda': 'metis-andromeda.jpg',
	'soneium': 'soneium.jpg',
	'pentagonchain': 'pentagonchain.png',
	'lightlink_phoenix': 'lightlink_phoenix.png',
	'pepuv2': 'pepuv2.png',
	'xai': 'xai.jpg',
	'appchain': 'appchain.svg',
	'river': 'river.svg',
	'funki': 'funki.png',
	'cfx': 'cfx.png',
	'playblock': 'playblock.png',
};

// Names shown on the options page, keyed by chain ID. The shared chain list
// carries the full official names; these entries trim the redundant suffixes
// ("Mainnet", "C-Chain") where the short form reads better. Chains without an
// entry keep the name from the chain list untouched.
const chainDisplayNames: {[chainID: number]: string} = {
	56:     'BNB',
	97:     'BNB Testnet',
	43114:  'Avalanche',
	43113:  'Avalanche Fuji',
	169:    'Manta',
	4326:   'MegaETH',
	324:    'zkSync',
	36900:  'ADI',
	480:    'World',
	2020:   'Ronin',
	1088:   'Metis',
	3344:   'Pentagon',
	97741:  'Pepe Unchained',
	1890:   'Lightlink',
	660279: 'Xai',
};

interface ChainConfigData {
	ChainID: number;
	Configured: boolean;
	RPCEndpoints: string[];
	// Display name, only present for user-defined custom chains.
	Name?: string;
};

export function CheckSupportableEndpointURL(endpointURL: string, allowUnencrypted: boolean) {
	if (!endpointURL) {
		return '端点 URL 为空';
	}
	if (endpointURL.indexOf('$') !== -1) {
		return "URL 不能包含 '$'";
	}
	if (endpointURL.startsWith(wssScheme)) {
		return '不支持 WebSocket 端点';
	}
	if (!allowUnencrypted && endpointURL.startsWith(httpScheme)) {
		return '不支持未加密的 HTTP 端点';
	}
	if (!endpointURL.startsWith(httpsScheme)) {
		if (allowUnencrypted) {
			if (endpointURL.startsWith(httpScheme)) {
				return '';
			}
			return `端点必须以 ${httpsScheme} 或 ${httpScheme} 开头`;
		}
		return `端点必须以 ${httpsScheme} 开头`;
	}
	return '';
}

interface ConfigData {
	HasOpenedOptionsPage: boolean;
	ChainConfigs: ChainConfigData[];
};

export class ChainConfig {
	ChainID: number;
	ChainName: string;
	ShortName: string;
	Configured: boolean;
	Critical: boolean;
	Testnet: boolean;
	// True when the chain was added by the user and is not part of the
	// built-in chain list. Custom chains can be removed from the options page.
	Custom: boolean;
	RPCEndpoints: string[];
	readonly DefaultEndpoints: string[];
	readonly DefaultChainData: DefaultChainData;

	constructor(configData: ChainConfigData, defaultData: DefaultChainData, defaultEndpoints: string[]) {
		this.ChainID = configData.ChainID;
		this.ChainName = chainDisplayNames[this.ChainID] || defaultData.name;
		this.ShortName = defaultData.shortName;
		this.Configured = configData.Configured;
		this.Custom = false;
		this.RPCEndpoints = configData.RPCEndpoints;
		this.DefaultEndpoints = defaultEndpoints;
		this.DefaultChainData = defaultData;
		this.Critical = criticalChainIDs.includes(this.ChainID);
		// Built-in testnets and similarly named custom chains are grouped
		// separately on the options page.
		this.Testnet = /testnet|sepolia|fuji/i.test(defaultData.name);
	}

	configData = (): ChainConfigData => {
		const data: ChainConfigData = {
			'ChainID': this.ChainID,
			'Configured': this.Configured,
			'RPCEndpoints': this.RPCEndpoints,
		};
		if (this.Custom && this.ChainName) {
			data.Name = this.ChainName;
		}
		return data;
	}

	toDefaultChainListData = (): DefaultChainData => {
		return {
			'id': this.ChainID,
			'name': this.ChainName,
			'shortName': this.ShortName,
			'rpcUrls': this.RPCEndpoints,
			'contracts': this.DefaultChainData.contracts,
		};
	}

	IconURL = (): string => {
		// Lookup is case-insensitive: chainlist short names are not consistently
		// lowercased (e.g. "Fuji").
		const iconFile = chainIconFiles[this.ShortName.toLowerCase()];
		if (iconFile === undefined) {
			return null;
		}
		return `${chromeExtensionPrefix}options/chains/${iconFile}`
	}

	isConfigured = (): boolean => {
		return this.Configured;
	}

	setEndpoints = (rpcEndpoints: string[]) => {
		this.RPCEndpoints = rpcEndpoints;
		this.Configured = rpcEndpoints.length > 0;
	}
}

interface ChainConfigMapping {
	[key: number]: ChainConfig;
}

export class Config {
	initialized = false;
	hasOpenedOptionsPageData = false;
	chainConfigs: ChainConfig[];
	chainConfigsByID: ChainConfigMapping;
	// Cached initialization run. Every caller awaits the same promise, so
	// concurrent callers cannot race into a partially loaded configuration
	// and the storage listener below is registered exactly once.
	protected initialization: Promise<void> = null;
	// Set once the storage listener is attached. initializeOnce() re-runs after
	// a failed initialization (initialize() clears the cached promise), so
	// without this flag a single failure duplicates the listener and every
	// later configuration change then triggers several reloads.
	protected storageListenerRegistered = false;

	constructor() {
		this.chainConfigs = [];
	}
	protected initialize = async (): Promise<void> => {
		if (this.initialization === null) {
			this.initialization = this.initializeOnce().catch((e) => {
				// Never cache a failed initialization: the next caller retries.
				this.initialization = null;
				throw e;
			});
		}
		return this.initialization;
	}
	protected initializeOnce = async (): Promise<void> => {
		const confBits = await chrome.storage.local.get({[keyVersion]: null});
		if (confBits[keyVersion] === null) {
			const initialConfig: ConfigData = {
				'HasOpenedOptionsPage': false,
				'ChainConfigs': [],
			};
			await chrome.storage.local.set({
				[keyConfigData]: initialConfig,
				[keyVersion]: configurationVersion,
			});
		}
		if (!this.storageListenerRegistered) {
			chrome.storage.onChanged.addListener(this.reload);
			this.storageListenerRegistered = true;
		}
		// Note: an incompatible stored version is not fatal -- reload() resets
		// the configuration to defaults instead of breaking the extension.
		await this.reload();
		this.initialized = true;
	}
	protected reload = async () => {
		const confBits = await chrome.storage.local.get({
			[keyVersion]: null,
			[keyConfigData]: null,
		});
		if (confBits[keyVersion] !== configurationVersion) {
			// The stored configuration comes from an incompatible version of the
			// extension: reset it to defaults rather than failing outright. The
			// "has opened options page" flag is preserved so users upgrading are
			// not greeted with the options page again.
			console.warn('web3: incompatible configuration version, resetting to defaults');
			const existing: ConfigData = confBits[keyConfigData];
			const freshConfig: ConfigData = {
				'HasOpenedOptionsPage': existing != null && existing.HasOpenedOptionsPage === true,
				'ChainConfigs': [],
			};
			await chrome.storage.local.set({
				[keyConfigData]: freshConfig,
				[keyVersion]: configurationVersion,
			});
			confBits[keyConfigData] = freshConfig;
		}
		const conf: ConfigData = confBits[keyConfigData]
		this.hasOpenedOptionsPageData = conf.HasOpenedOptionsPage === true;
		let chainConfigs: ChainConfig[] = [];
		let chainConfigsByID: ChainConfigMapping = {};
		const defaultChains: DefaultChainData[] = getDefaultChainList()
			.filter((defaultChain: DefaultChainData) => !removedChainIDs.includes(defaultChain.id));
		const defaultChainIDs = new Set<number>();
		for (let defaultChain of defaultChains) {
			defaultChainIDs.add(defaultChain.id);
			let chainConfigData: ChainConfigData = null;
			for (let chainConfData of conf.ChainConfigs) {
				if (chainConfData.Configured && chainConfData.ChainID == defaultChain.id) {
					chainConfigData = chainConfData;
					break;
				}
			}
			if (chainConfigData == null) {
				chainConfigData = {
					'ChainID': defaultChain.id,
					'Configured': false,
					'RPCEndpoints': [],
				};
			}
			let defaultEndpoints: string[] = [];
			for (let rpcEndpointURL of defaultChain.rpcUrls) {
				if (CheckSupportableEndpointURL(rpcEndpointURL, false) === '') {
					defaultEndpoints.push(rpcEndpointURL);
				}
			}
			let chainConfig = new ChainConfig(chainConfigData, defaultChain, defaultEndpoints);
			chainConfigs.push(chainConfig);
			chainConfigsByID[chainConfig.ChainID] = chainConfig;
		}
		// Merge user-defined custom chains: only entries explicitly added
		// through the options page (they carry a Name marker) are resurrected
		// as custom chains. Stale configured entries left over from pruned
		// built-in chains are ignored, so the options page lists exactly the
		// built-in chains plus whatever the user added themselves.
		for (let chainConfData of conf.ChainConfigs) {
			if (chainConfData.Name === undefined || defaultChainIDs.has(chainConfData.ChainID)) {
				continue;
			}
			const syntheticDefaultData: DefaultChainData = {
				'id': chainConfData.ChainID,
				'name': chainConfData.Name || ('Chain ' + chainConfData.ChainID),
				'shortName': String(chainConfData.ChainID),
				'rpcUrls': [],
				'contracts': {},
			};
			let customConfig = new ChainConfig(chainConfData, syntheticDefaultData, []);
			customConfig.Custom = true;
			chainConfigs.push(customConfig);
			chainConfigsByID[customConfig.ChainID] = customConfig;
		}
		this.chainConfigs = chainConfigs;
		this.chainConfigsByID = chainConfigsByID;
	}
	getChainConfigs = async (): Promise<ChainConfig[]> => {
		await this.initialize();
		return this.chainConfigs;
	}
	getChainConfig = async (chainID: number): Promise<ChainConfig> => {
		await this.initialize();
		return this.chainConfigsByID[chainID] || null;
	}
	toDefaultChainListData = async (): Promise<DefaultChainData[]> => {
		await this.initialize();
		let allData: DefaultChainData[] = [];
		for (let chainConfig of this.chainConfigs) {
			allData.push(chainConfig.toDefaultChainListData());
		}
		return allData;
	}
	setChainConfig = async (chainConfig: ChainConfig) => {
		await this.initialize();
		// Merge into the object currently held by this config instead of
		// replacing it: the caller may have read the chain config a while ago
		// (e.g. a latency measurement finished after the user picked another
		// RPC endpoint), and writing the stale object back would silently
		// discard that newer choice.
		let current: ChainConfig = null;
		for (let chainConfigsEntry of this.chainConfigs) {
			if (chainConfigsEntry.ChainID == chainConfig.ChainID) {
				current = chainConfigsEntry;
				break;
			}
		}
		if (current === null) {
			this.chainConfigs.push(chainConfig);
			this.chainConfigsByID[chainConfig.ChainID] = chainConfig;
		} else {
			if (current !== chainConfig) {
				current.setEndpoints([...chainConfig.RPCEndpoints]);
				current.Configured = chainConfig.Configured;
			}
			this.chainConfigsByID[chainConfig.ChainID] = current;
		}
		await this.save();
	}
	addCustomChain = async (chainID: number, chainName: string, rpcEndpoints: string[]): Promise<ChainConfig> => {
		await this.initialize();
		if (!Number.isInteger(chainID) || chainID <= 0) {
			throw new Error('链 ID 必须为正整数');
		}
		if (this.chainConfigsByID[chainID]) {
			throw new Error('链 ' + chainID + ' 已在列表中');
		}
		if (rpcEndpoints.length == 0) {
			throw new Error('至少需要一个 RPC 端点');
		}
		for (let rpcEndpoint of rpcEndpoints) {
			const errMessage = CheckSupportableEndpointURL(rpcEndpoint, true);
			if (errMessage !== '') {
				throw new Error(errMessage);
			}
		}
		const chainConfigData: ChainConfigData = {
			'ChainID': chainID,
			'Configured': true,
			'RPCEndpoints': [...rpcEndpoints],
			'Name': chainName,
		};
		const syntheticDefaultData: DefaultChainData = {
			'id': chainID,
			'name': chainName || ('Chain ' + chainID),
			'shortName': String(chainID),
			'rpcUrls': [],
			'contracts': {},
		};
		let chainConfig = new ChainConfig(chainConfigData, syntheticDefaultData, []);
		chainConfig.Custom = true;
		await this.setChainConfig(chainConfig);
		return chainConfig;
	}
	removeChainConfig = async (chainID: number) => {
		await this.initialize();
		const existing = this.chainConfigsByID[chainID];
		if (!existing || !existing.Custom) {
			throw new Error('只能删除自定义链');
		}
		this.chainConfigs = this.chainConfigs.filter(chainConfig => chainConfig.ChainID !== chainID);
		delete this.chainConfigsByID[chainID];
		await this.save();
	}
	hasOpenedOptionsPage = async (): Promise<boolean> => {
		await this.initialize();
		return this.hasOpenedOptionsPageData;
	}
	setHasOpenedOptionsPage = async (openedOptionsPage: boolean) => {
		await this.initialize();
		this.hasOpenedOptionsPageData = openedOptionsPage;
		await this.save();
	}
	protected save = async () => {
		await this.initialize();
		let conf: ConfigData = {
			'HasOpenedOptionsPage': this.hasOpenedOptionsPageData,
			'ChainConfigs': [],
		};
		// Only chains the user actually touched are persisted; untouched
		// built-in chains are rebuilt from the defaults on reload.
		for (let chainConfig of this.chainConfigs) {
			if (!chainConfig.Configured && !chainConfig.Custom) {
				continue;
			}
			conf.ChainConfigs.push(chainConfig.configData());
		}
		await chrome.storage.local.set({
			[keyConfigData]: conf,
			[keyVersion]: configurationVersion,
		});
	}
}

const globalConfig = new Config();

export function getConfig(): Config {
	return globalConfig;
}
