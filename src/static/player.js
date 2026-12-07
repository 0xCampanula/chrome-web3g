// Autoplay kick for the web3 media player page.
//
// Extension pages enforce CSP script-src 'self', so this has to live in a
// bundled file: an inline script on the player page would never run. The page
// carries no on-screen status line any more -- the native controls already
// show playback state -- so a failure is reported to the console instead, and
// the explicit play() call only covers an autoplay policy rejection (the user
// then presses play on the native controls).
(function () {
	const media = document.querySelector('video,audio');
	if (media == null) {
		return;
	}
	media.addEventListener('error', () => {
		const error = media.error;
		console.error('web3 media error', error != null ? error.code : '?', error != null ? error.message : '');
	});
	if (media.autoplay) {
		media.play().catch(() => {
			// Autoplay blocked: nothing to report, the controls are right there.
		});
	}
})();
