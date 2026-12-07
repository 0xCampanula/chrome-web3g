// Cross-platform build driver.
//
// The scripts used to be "WEBPACK_ENTRY=x yarn webpack" plus "cp -ar ...",
// which are POSIX shell spellings: on Windows (cmd.exe / PowerShell) the
// environment prefix is not valid syntax and `cp` does not exist, so
// `yarn build` failed outright there. Driving webpack through its Node API and
// copying files with fs instead keeps one build command that works on every
// platform, with no extra dependency.
//
// Usage: node build.js [all|chrome-web3-extension-options|
//                       chrome-web3-extension-service-worker|copy-static]

const fs = require('fs');
const path = require('path');
const webpack = require('webpack');

const projectRoot = __dirname;
const outputRoot = path.join(projectRoot, 'dist');
const extensionOutputDir = path.join(outputRoot, 'chrome-web3-extension');

// Runs one webpack entry point. webpack.config.js reads the entry name from the
// environment, so it is required only after WEBPACK_ENTRY is set (and its
// cached copy dropped, so a second run in the same process sees the new value).
function runWebpack(entryName) {
	process.env.WEBPACK_ENTRY = entryName;
	delete require.cache[require.resolve('./webpack.config.js')];
	const config = require('./webpack.config.js');
	return new Promise((resolve, reject) => {
		webpack(config, (error, stats) => {
			if (error != null) {
				reject(error);
				return;
			}
			const details = stats.toJson({all: false, assets: true, errors: true, warnings: true});
			for (const warning of details.warnings || []) {
				console.warn('warning: ' + warning.message);
			}
			if (stats.hasErrors()) {
				reject(new Error((details.errors || []).map((e) => e.message).join('\n')));
				return;
			}
			for (const asset of details.assets || []) {
				console.log('  ' + asset.name + '  ' + asset.size + ' B');
			}
			resolve();
		});
	});
}

// Copies a directory tree, overwriting every destination file.
// fs.cpSync() is deliberately not used: on Windows it leaves an already
// existing destination untouched (observed on Node 22), so a rebuild kept
// serving the static/ files of an older build -- a stale static/player.js or
// static/options.html silently ended up in the packaged extension.
function copyTree(sourceDir, destinationDir) {
	fs.mkdirSync(destinationDir, {recursive: true});
	for (const entry of fs.readdirSync(sourceDir, {withFileTypes: true})) {
		const source = path.join(sourceDir, entry.name);
		const destination = path.join(destinationDir, entry.name);
		if (entry.isDirectory()) {
			copyTree(source, destination);
		} else {
			fs.copyFileSync(source, destination);
		}
	}
}

// Copies the manifest and the static resources into the unpacked extension.
function copyStatic() {
	fs.mkdirSync(extensionOutputDir, {recursive: true});
	fs.copyFileSync(path.join(projectRoot, 'src', 'manifest.json'), path.join(extensionOutputDir, 'manifest.json'));
	// static/ is rebuilt from scratch: a file deleted from src (an icon the
	// manifest no longer references, for instance) must not linger in the
	// packaged extension.
	const staticOutputDir = path.join(extensionOutputDir, 'static');
	fs.rmSync(staticOutputDir, {recursive: true, force: true});
	copyTree(path.join(projectRoot, 'src', 'static'), staticOutputDir);
}

async function main() {
	const target = process.argv[2] || 'all';
	if (target == 'all' || target == 'chrome-web3-extension-options') {
		console.log('building chrome-web3-extension-options');
		await runWebpack('chrome-web3-extension-options');
	}
	if (target == 'all' || target == 'chrome-web3-extension-service-worker') {
		console.log('building chrome-web3-extension-service-worker');
		await runWebpack('chrome-web3-extension-service-worker');
	}
	if (target == 'all' || target == 'copy-static') {
		copyStatic();
		console.log('copied manifest.json and static/ into ' + extensionOutputDir);
	}
	if (target != 'all' && target != 'chrome-web3-extension-options'
			&& target != 'chrome-web3-extension-service-worker' && target != 'copy-static') {
		throw new Error('unknown build target: ' + target);
	}
}

main().catch((e) => {
	console.error(e instanceof Error ? e.message : e);
	process.exit(1);
});
