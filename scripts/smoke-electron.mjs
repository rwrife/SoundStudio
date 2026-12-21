// Shared Electron handling for the desktop smoke tests.

// macOS asks before a differently signed app reads an existing keychain item. The source run (signed as Electron)
// and the packaged run (ad-hoc signed) share the "Sound Studio" item, so CI would block on an invisible prompt.
export const platformArgs = process.platform === 'darwin' ? ['--use-mock-keychain'] : []

const bounded = (promise, ms) => Promise.race([
  promise.catch(error => `failed: ${error.message.split('\n')[0]}`),
  new Promise(resolve => setTimeout(() => resolve(`no answer within ${ms / 1000}s`), ms))
])

/** Explains why the window never showed the app, without hanging if the app is stuck. */
export async function describeStartup(app, page) {
  const main = await bounded(app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(window => ({
    visible: window.isVisible(), loading: window.webContents.isLoading(), crashed: window.webContents.isCrashed(), url: window.webContents.getURL()
  }))), 5_000)
  const renderer = await bounded(page.evaluate(() => ({
    readyState: document.readyState, title: document.title, text: document.body?.innerText.slice(0, 300) ?? ''
  })), 5_000)
  console.error('Startup state:', JSON.stringify({ pageUrl: page.url(), main, renderer }))
}

/** Closes the app, killing it if it does not quit so a stuck app cannot hold the CI step open. */
export async function closeApp(app) {
  const closed = await bounded(app.close().then(() => true), 15_000)
  if (closed === true) return
  console.error(`Electron did not quit (${closed}); killing it.`)
  app.process().kill('SIGKILL')
}
