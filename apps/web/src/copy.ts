// Long-form product copy, kept out of the markup.
//
// Two reasons it lives here. Prose inside JSX gets reflowed by the formatter to
// fit the line width, so a sentence arrives split across three lines and is
// awkward to read or edit. And the voice of the product is easier to keep
// consistent when every sentence sits together rather than scattered through
// seven components.
//
// Short labels stay inline. A button that says "Send" reads better next to the
// thing it sends than behind a name.

export const copy = {
  signIn: {
    lede: 'AcmeUSD is a dollar balance you can send to anyone in about a second. Add money, send it, cash out whenever you like.',
    testnet:
      "This is a demonstration on Tempo's test network. The dollars are simulated and the card form takes test details only. Every balance and payment is a real transaction you can look up.",
    // Short enough to sit under the card without competing with it. The longer
    // version said the same thing three times.
    passkey:
      'Your account lives in Tempo Wallet, protected by a passkey. ACME never holds the key that moves your money.',
  },

  addMoney: {
    simulated:
      'Simulated payment. Only the test numbers below are accepted. Real card details are rejected and never leave your browser as anything but a test.',
  },

  cashOut: {
    destination:
      'Dollars go to a bank account, never back to a card. These are test accounts; we keep only the last four digits.',
    ordering:
      'Your dollars are released only once the tokens are burned, so the two can never both exist.',
  },
} as const
