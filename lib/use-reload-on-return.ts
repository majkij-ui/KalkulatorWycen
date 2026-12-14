'use client'

/**
 * Wywołuje `reload` przy starcie i za każdym powrotem do okna huba.
 *
 * Dane może zmienić ktoś spoza aplikacji (agent przez serwer MCP, `npm run data`),
 * więc ekran po powrocie czyta plik od nowa. Store'y i tak czytają plik przed
 * każdym zapisem, więc odświeżenie niczego nie nadpisuje.
 */

import { useEffect } from 'react'

export function useReloadOnReturn(reload: () => Promise<void> | void): void {
  useEffect(() => {
    let cancelled = false
    const run = () => {
      if (!cancelled) void reload()
    }
    run()
    const onVisible = () => {
      if (document.visibilityState === 'visible') run()
    }
    window.addEventListener('focus', onVisible)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      window.removeEventListener('focus', onVisible)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [reload])
}
