/** Kubernetes sends SIGTERM before stopping a pod. Finish current work, then exit. */
export function onShutdown(close: () => Promise<unknown>) {
  let closing = false
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (closing) return
      closing = true
      close().then(() => process.exit(0), (error) => {
        console.error(error)
        process.exit(1)
      })
    })
  }
}
