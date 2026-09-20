import { useQuery, useQueryClient } from '@tanstack/react-query'
import type React from 'react'
import { useEffect } from 'react'
import { useDisconnect } from 'wagmi'
import { AccountMenu } from './components/AccountMenu'
import { ErrorBoundary } from './components/ErrorBoundary'
import { api } from './lib/api'
import { hasIntendedAmount } from './lib/intent'
import { signOut } from './lib/session'
import { useChanges } from './lib/useChanges'
import { useScreen } from './lib/useScreen'
import { useSignIn } from './lib/useSignIn'
import { AddMoney } from './pages/AddMoney'
import { Admin } from './pages/Admin'
import { CashOut } from './pages/CashOut'
import { Send } from './pages/Send'
import { SignIn } from './pages/SignIn'
import { Wallet } from './pages/Wallet'

export function App(): React.ReactElement {
  const disconnect = useDisconnect()
  const signin = useSignIn()
  const [route, go] = useScreen()
  const screen = route.screen

  const queryClient = useQueryClient()
  const config = useQuery({ queryKey: ['config'], queryFn: api.config })

  // Only meaningful once a passkey session exists; the API answers 401 otherwise
  const me = useQuery({
    queryKey: ['me'],
    queryFn: api.me,
    // Asked for regardless of the wallet connection. A session can exist
    // without one, and the answer is what decides which screen to show.
    retry: false,
  })

  const explorer = config.data?.explorer ?? 'https://explore.testnet.tempo.xyz'
  const token = config.data?.tokenAddress as `0x${string}` | undefined

  // Connected is not signed in.
  //
  // The wallet remembers a connection across reloads, but our session is a
  // cookie with its own lifetime. When the first outlives the second the user
  // holds a wallet we accept and a session we do not, and the api answers 401.
  // Keying the screen on the session rather than the connection is what gives
  // them a way back: the same button finishes the half that is missing.
  const signedIn = Boolean(me.data)

  // Push, so a settled mint or payout lands without waiting out a poll
  useChanges(me.data?.address)

  // Land on add money when that is what the landing page was for.
  //
  // Someone who typed an amount and then signed in has already said what they
  // came to do. Dropping them on a wallet and asking them to click Add money
  // makes them say it twice.
  useEffect(() => {
    if (signedIn && hasIntendedAmount()) {
      go('add')
    }
  }, [signedIn, go])

  // `/admin` is not yours. The screen already refuses to render, but the URL
  // stayed, so the address bar claimed a page that was not being shown and a
  // reload landed back on it.
  useEffect(() => {
    if (route.screen === 'admin' && me.data && !me.data.isAdmin) {
      go('wallet')
    }
  }, [route.screen, me.data, go])

  return (
    <div className="shell">
      <header className="masthead">
        {/* The wordmark goes home, which is where people already expect a
            click to take them. A button rather than a link, because this moves
            between screens rather than navigating to a URL. */}
        <p className="wordmark">
          <button type="button" className="wordmark-home" onClick={() => go('wallet')}>
            Acme<span>USD</span>
          </button>
          <span className="env" title="Tempo Moderato testnet, no real money">
            Testnet
          </span>
        </p>
        {/* Nothing until /me answers, so the button never asserts a signed-out
            state nobody confirmed */}
        {me.isPending ? (
          <span className="account-pending" aria-hidden="true" />
        ) : signedIn && me.data ? (
          <AccountMenu
            address={me.data.address}
            isAdmin={me.data.isAdmin}
            explorer={explorer}
            onAdmin={() => go('admin')}
            onSignOut={async () => {
              // Drop our session as well as the wallet connection; leaving the
              // cookie behind would keep the API treating them as signed in.
              await signOut()
              disconnect.disconnect()
              // Back to the start. Without this the last screen stays mounted
              // and reappears on the next sign-in, which is someone else's
              // screen if the next sign-in is a different wallet.
              go('wallet')
              // Clear, not invalidate. Invalidating refetches while still
              // serving what it had, and a refetch that 401s keeps the last
              // successful answer, so the app went on believing it was signed
              // in and kept showing a balance that was no longer visible to it.
              queryClient.clear()
            }}
          />
        ) : (
          // A real button, not a text link. It is the way into the product, and
          // an underlined word in a corner does not read as one.
          <button type="button" onClick={signin.start} disabled={signin.busy || !signin.available}>
            {signin.label}
          </button>
        )}
      </header>

      {config.data && !config.data.ready && (
        <p className="notice error" role="alert" style={{ marginTop: '1.5rem' }}>
          No token has been issued yet. Run <code>bun run token:create</code>, then{' '}
          <code>bun run bootstrap</code>.
        </p>
      )}

      {!signedIn && me.isLoading && <p className="empty">Loading your account…</p>}

      {!signedIn && !me.isLoading && <SignIn signin={signin} />}

      {signedIn && me.data && (
        // Keyed on the screen, so leaving a crashed one clears the error
        // instead of carrying it to the next
        <ErrorBoundary key={screen} onReset={() => go('wallet')}>
          {screen === 'wallet' && <Wallet me={me.data} explorer={explorer} onAction={go} />}
          {screen === 'add' && <AddMoney onClose={() => go('wallet')} />}
          {screen === 'send' && token && (
            <Send
              token={token}
              address={me.data.address}
              explorer={explorer}
              onClose={() => go('wallet')}
            />
          )}
          {screen === 'cash-out' && token && (
            <CashOut
              token={token}
              address={me.data.address}
              explorer={explorer}
              {...(route.id ? { intentId: route.id } : {})}
              onWatch={(id) => go({ screen: 'cash-out', id })}
              onClose={() => go('wallet')}
            />
          )}
          {screen === 'admin' && <Admin onClose={() => go('wallet')} />}
        </ErrorBoundary>
      )}

      {/* One place, because there is one sign-in. Both buttons drive the same
          state, so a failure appears here whichever was pressed. */}
      {signin.error && (
        <p className="notice error" role="alert" style={{ marginTop: '1.5rem' }}>
          {signin.error}
        </p>
      )}
    </div>
  )
}
