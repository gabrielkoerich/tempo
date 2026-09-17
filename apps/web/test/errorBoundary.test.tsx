// A crash in one screen must not take the app with it.
//
// Before this, a render error unmounted the whole tree and the user landed on
// another screen with no message, which read as a redirect. Reporting a
// different outcome is worse than reporting a failure.
//
// These drive the boundary's own contract rather than React's error machinery:
// renderToString does not invoke boundaries at all, so a test written that way
// would pass or fail for reasons unrelated to this component.
import { describe, expect, test } from 'bun:test'
import { renderToString } from 'react-dom/server'
import { ErrorBoundary } from '../src/components/ErrorBoundary'

const crashed = (error: Error) => {
  const boundary = new ErrorBoundary({ children: null })
  boundary.state = ErrorBoundary.getDerivedStateFromError(error)
  return renderToString(boundary.render() as React.ReactElement)
}

describe('a screen that throws', () => {
  test('the thrown error becomes the boundary state', () => {
    const error = new Error('card list was undefined')
    expect(ErrorBoundary.getDerivedStateFromError(error)).toEqual({ error })
  })

  test('the fallback says something broke', () => {
    expect(crashed(new Error('boom'))).toContain('Something broke on this screen')
  })

  test('it says nothing was charged, because nothing was', () => {
    // The api records an intent before it charges, so a crash in the browser
    // leaves nothing to reconcile. Saying so is accurate, not reassurance.
    expect(crashed(new Error('boom'))).toContain('nothing was charged')
  })

  test('the real message is shown rather than hidden', () => {
    expect(crashed(new Error('card list was undefined'))).toContain('card list was undefined')
  })

  test('there is a way out', () => {
    // A dead end with no control is how the crash looked in the first place
    expect(crashed(new Error('boom'))).toContain('Back to my account')
  })

  test('children render untouched when nothing throws', () => {
    const html = renderToString(
      <ErrorBoundary>
        <p>balance</p>
      </ErrorBoundary>,
    )
    expect(html).toContain('balance')
    expect(html).not.toContain('Something broke')
  })
})
