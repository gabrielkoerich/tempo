import { useEffect, useRef } from 'react'

// Calls `onReach` when the returned ref's element comes near the viewport.
//
// A "load more" button would work, but the list is a ledger and a ledger is
// read by scrolling. The observer fires ahead of the element being visible, so
// the next page is usually there by the time the user reaches the end of this
// one.
export function useNearViewport(onReach: () => void, active: boolean) {
  const ref = useRef<HTMLDivElement | null>(null)

  // Held in a ref so a new callback on every render does not tear down and
  // rebuild the observer, which would refire it against the same element
  const latest = useRef(onReach)
  latest.current = onReach

  useEffect(() => {
    const element = ref.current
    if (!element || !active || typeof IntersectionObserver === 'undefined') {
      return
    }

    const observer = new IntersectionObserver(
      (records) => {
        if (records.some((record) => record.isIntersecting)) {
          latest.current()
        }
      },
      { rootMargin: '400px' },
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [active])

  return ref
}
