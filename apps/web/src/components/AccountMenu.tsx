import { useQuery } from '@tanstack/react-query'
import type React from 'react'
import { useEffect, useRef, useState } from 'react'
import { api } from '../lib/api'
import { Amount, shortAddress } from './Amount'

// The account control in the masthead.
//
// It used to be a bare "Sign out", which put the only destructive action in the
// place people look to confirm which wallet they are using. Now the address and
// balance sit there, and signing out is a deliberate second step behind them.
export function AccountMenu({
  address,
  isAdmin,
  explorer,
  onAdmin,
  onSignOut,
}: {
  address: string
  isAdmin: boolean
  explorer: string
  onAdmin: () => void
  onSignOut: () => void
}): React.ReactElement {
  const [open, setOpen] = useState(false)
  const menu = useRef<HTMLDivElement>(null)

  const balance = useQuery({
    queryKey: ['balance', address],
    queryFn: () => api.balance(),
    refetchInterval: 60_000,
  })

  // Close on an outside click or Escape, which is what every menu does and what
  // people try first when they opened one by accident
  useEffect(() => {
    if (!open) {
      return
    }
    const onPointer = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  return (
    <div className="account" ref={menu}>
      <button
        type="button"
        className="account-trigger"
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen((was) => !was)}
      >
        <span className="account-balance">
          {balance.data ? <Amount base={balance.data.amount} /> : <span>—</span>}
        </span>
        <span className="account-address mono">{shortAddress(address)}</span>
      </button>

      {open && (
        <div className="account-menu" role="menu">
          {/* Truncated and linked, rather than wrapped across two lines. The
              full value is one click away on the explorer, which is also the
              only place it can be checked against anything. */}
          <a
            className="account-item mono"
            href={`${explorer}/address/${address}`}
            target="_blank"
            rel="noreferrer"
          >
            {shortAddress(address)}
          </a>
          {/* Reachable from any screen, not only from the wallet. An admin
              looking at liabilities is usually not mid-payment. */}
          {isAdmin && (
            <button
              type="button"
              role="menuitem"
              className="plain account-item"
              onClick={() => {
                setOpen(false)
                onAdmin()
              }}
            >
              Admin
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className="plain account-item"
            onClick={() => {
              setOpen(false)
              onSignOut()
            }}
          >
            Sign out
          </button>
        </div>
      )}
    </div>
  )
}
