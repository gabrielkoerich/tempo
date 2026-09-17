import React from 'react'

// Contains a crash to the screen that caused it.
//
// Without one, a render error unmounts the whole tree: React tears everything
// down and the user lands somewhere else with no message. That is what made a
// broken Add money screen look like a redirect back to the wallet, which is
// worse than an error, because it reports an outcome that did not happen.
//
// A failure here never means money moved. The api records an intent before it
// charges, so anything the browser did not complete left no trace to reconcile.
type Props = { children: React.ReactNode; onReset?: () => void }
type State = { error: Error | null }

export class ErrorBoundary extends React.Component<Props, State> {
  override state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  override componentDidCatch(error: Error, info: React.ErrorInfo) {
    // Goes to the browser console, which is where anyone debugging this will
    // already be looking
    console.error('screen crashed', error, info.componentStack)
  }

  override render() {
    const { error } = this.state
    if (!error) {
      return this.props.children
    }
    return (
      <div className="notice error" role="alert" style={{ marginTop: '2rem' }}>
        <p>Something broke on this screen, and nothing was charged.</p>
        <p className="hint" style={{ marginTop: '0.5rem' }}>
          {error.message}
        </p>
        <div className="actions" style={{ marginTop: '1rem' }}>
          <button
            type="button"
            onClick={() => {
              this.setState({ error: null })
              this.props.onReset?.()
            }}
          >
            Back to my account
          </button>
        </div>
      </div>
    )
  }
}
