(function quietMediaInPage() {
  const pause = (node                    ) => {
    if (node instanceof HTMLMediaElement) {
      node.muted = true
      node.pause()
    }
  }
  document.querySelectorAll('video, audio').forEach(pause)
  document.addEventListener('play', (event) => pause(event.target), true)
})()