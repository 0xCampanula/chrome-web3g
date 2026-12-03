const optionsHtml = require('./../options/options.html').default;
const optionsBootstrapJS = require('./../options/bootstrap.raw.js').default;
const optionsJQueryJS = require('./../options/jquery.raw.js').default;
const optionsBootstrapCSS = require('./../options/bootstrap.css').default;
const optionsCSS = require('./../options/options.scss').default;
const optionsJS = require('raw-loader!@chrome-web3-extension-options/options.js').default;
const optionsEthereumSVG = require('./../options/ethereum.svg').default;
const notFoundHtml = require('./../options/not-found.html').default;

const optionsChainsArbitrumOne = require('./../options/chains/arb1.webp');
const optionsChainsAvalanche = require('./../options/chains/avax.webp');
const optionsChainsBNB = require('./../options/chains/bnb.webp');
const optionsChainsEthereum = require('./../options/chains/eth.webp');
const optionsChainsFuji = require('./../options/chains/fuji.webp');
const optionsChainsOPMainnet = require('./../options/chains/oeth.webp');
const optionsChainsQuarkChain = require('./../options/chains/qkc.webp');
const optionsChainsSepolia = require('./../options/chains/sep.webp');
const optionsChainsGnosis = require('./../options/chains/gno.webp');
const optionsChainsBase = require('./../options/chains/base.webp');
const optionsChainsMantle = require('./../options/chains/mantle.webp');
const optionsChainsZkSync = require('./../options/chains/zksync.webp');
const optionsChainsManta = require('./../options/chains/manta.png');
const optionsChainsMegaETH = require('./../options/chains/megaeth.jpg');
const optionsChainsLinea = require('./../options/chains/linea.svg').default;
const optionsChainsADI = require('./../options/chains/adi.svg').default;
const optionsChainsTaiko = require('./../options/chains/tko-mainnet.png');
const optionsChainsFacet = require('./../options/chains/facet.png');
const optionsChainsLens = require('./../options/chains/lens.jpg');
const optionsChainsWhitechain = require('./../options/chains/wch.png');
const optionsChainsWorld = require('./../options/chains/wc.png');
const optionsChainsRonin = require('./../options/chains/ron.png');
const optionsChainsMetis = require('./../options/chains/metis-andromeda.jpg');
const optionsChainsSoneium = require('./../options/chains/soneium.jpg');
const optionsChainsPentagon = require('./../options/chains/pentagonchain.png');
const optionsChainsLightlink = require('./../options/chains/lightlink_phoenix.png');
const optionsChainsPepu = require('./../options/chains/pepuv2.png');
const optionsChainsXai = require('./../options/chains/xai.jpg');
const optionsChainsAppChain = require('./../options/chains/appchain.svg').default;
const optionsChainsRiver = require('./../options/chains/river.svg').default;
const optionsChainsFunki = require('./../options/chains/funki.png');
const optionsChainsConflux = require('./../options/chains/cfx.png');
const optionsChainsPlayBlock = require('./../options/chains/playblock.png');

function makeResponse(data: string|Uint8Array, status: number, mimeType: string): Response {
	return new Response(new Blob([data]), {
		'status': status,
		'headers': {
			'content-type': mimeType,
		},
	});
}

function stringToUint8(bin: string): Uint8Array {
	let array = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) {
		array[i] = bin.charCodeAt(i);
	}
	return array;
}

interface assetEntry {
	data: string | Uint8Array;
	mimeType: string;
}

// All servable options-page assets, keyed by request path.
const assets: {[url: string]: assetEntry} = {
	'options':                        {'data': optionsHtml,           'mimeType': 'text/html; charset=utf-8'},
	'options/bootstrap.raw.js':       {'data': optionsBootstrapJS,    'mimeType': 'text/javascript; charset=utf-8'},
	'options/jquery.raw.js':          {'data': optionsJQueryJS,       'mimeType': 'text/javascript; charset=utf-8'},
	'options/bootstrap.css':          {'data': optionsBootstrapCSS,   'mimeType': 'text/css; charset=utf-8'},
	'options/options.css':            {'data': optionsCSS,            'mimeType': 'text/css; charset=utf-8'},
	'options/options.js':             {'data': optionsJS,             'mimeType': 'text/javascript; charset=utf-8'},
	'options/ethereum.svg':           {'data': optionsEthereumSVG,    'mimeType': 'image/svg+xml'},
	'options/chains/arb1.webp':       {'data': stringToUint8(optionsChainsArbitrumOne), 'mimeType': 'image/webp'},
	'options/chains/avax.webp':       {'data': stringToUint8(optionsChainsAvalanche),   'mimeType': 'image/webp'},
	'options/chains/bnb.webp':        {'data': stringToUint8(optionsChainsBNB),         'mimeType': 'image/webp'},
	'options/chains/eth.webp':        {'data': stringToUint8(optionsChainsEthereum),    'mimeType': 'image/webp'},
	'options/chains/fuji.webp':       {'data': stringToUint8(optionsChainsFuji),        'mimeType': 'image/webp'},
	'options/chains/oeth.webp':       {'data': stringToUint8(optionsChainsOPMainnet),   'mimeType': 'image/webp'},
	'options/chains/qkc.webp':        {'data': stringToUint8(optionsChainsQuarkChain),  'mimeType': 'image/webp'},
	'options/chains/sep.webp':        {'data': stringToUint8(optionsChainsSepolia),     'mimeType': 'image/webp'},
	'options/chains/gno.webp':        {'data': stringToUint8(optionsChainsGnosis),      'mimeType': 'image/webp'},
	'options/chains/base.webp':       {'data': stringToUint8(optionsChainsBase),        'mimeType': 'image/webp'},
	'options/chains/mantle.webp':     {'data': stringToUint8(optionsChainsMantle),      'mimeType': 'image/webp'},
	'options/chains/zksync.webp':     {'data': stringToUint8(optionsChainsZkSync),      'mimeType': 'image/webp'},
	'options/chains/manta.png':       {'data': stringToUint8(optionsChainsManta),       'mimeType': 'image/png'},
	'options/chains/megaeth.jpg':     {'data': stringToUint8(optionsChainsMegaETH),     'mimeType': 'image/jpeg'},
	'options/chains/linea.svg':       {'data': optionsChainsLinea,                      'mimeType': 'image/svg+xml'},
	'options/chains/adi.svg':         {'data': optionsChainsADI,                        'mimeType': 'image/svg+xml'},
	'options/chains/tko-mainnet.png': {'data': stringToUint8(optionsChainsTaiko),       'mimeType': 'image/png'},
	'options/chains/facet.png':       {'data': stringToUint8(optionsChainsFacet),       'mimeType': 'image/png'},
	'options/chains/lens.jpg':        {'data': stringToUint8(optionsChainsLens),        'mimeType': 'image/jpeg'},
	'options/chains/wch.png':         {'data': stringToUint8(optionsChainsWhitechain),  'mimeType': 'image/png'},
	'options/chains/wc.png':          {'data': stringToUint8(optionsChainsWorld),       'mimeType': 'image/png'},
	'options/chains/ron.png':         {'data': stringToUint8(optionsChainsRonin),       'mimeType': 'image/png'},
	'options/chains/metis-andromeda.jpg': {'data': stringToUint8(optionsChainsMetis),   'mimeType': 'image/jpeg'},
	'options/chains/soneium.jpg':     {'data': stringToUint8(optionsChainsSoneium),     'mimeType': 'image/jpeg'},
	'options/chains/pentagonchain.png': {'data': stringToUint8(optionsChainsPentagon),  'mimeType': 'image/png'},
	'options/chains/lightlink_phoenix.png': {'data': stringToUint8(optionsChainsLightlink), 'mimeType': 'image/png'},
	'options/chains/pepuv2.png':      {'data': stringToUint8(optionsChainsPepu),        'mimeType': 'image/png'},
	'options/chains/xai.jpg':         {'data': stringToUint8(optionsChainsXai),         'mimeType': 'image/jpeg'},
	'options/chains/appchain.svg':    {'data': optionsChainsAppChain,                   'mimeType': 'image/svg+xml'},
	'options/chains/river.svg':       {'data': optionsChainsRiver,                      'mimeType': 'image/svg+xml'},
	'options/chains/funki.png':       {'data': stringToUint8(optionsChainsFunki),       'mimeType': 'image/png'},
	'options/chains/cfx.png':         {'data': stringToUint8(optionsChainsConflux),     'mimeType': 'image/png'},
	'options/chains/playblock.png':   {'data': stringToUint8(optionsChainsPlayBlock),   'mimeType': 'image/png'},
};

export async function renderOptionsUrl(url: string): Promise<Response> {
	const asset = assets[url];
	if (asset === undefined) {
		return makeResponse(notFoundHtml, 404, 'text/html; charset=utf-8');
	}
	return makeResponse(asset.data, 200, asset.mimeType);
}
