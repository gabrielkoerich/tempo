# Assignment
## Product Engineer Take Home

**Intended duration:** 4 hrs

You are at a company ACME that wants to issue their own stablecoin on Tempo. Your task is to design and implement a web application that lets users onramp AcmeUSD.

### Product Requirements
1. Users can create a new wallet using passkeys on Tempo.
2. Users can onramp funds by sending in (fake) USD and receiving AcmeUSD on testnet.
3. Users can offramp AcmeUSD tokens and receive (fake) USD.
4. Users can send and receive AcmeUSD, and pay for fees using AcmeUSD.
5. ACME admins have a page where they can see their user and corporate liabilities.


### Technical Requirements
1. There is a design doc that communicates the decisions you've made.
2. Your project is deployed to a cloud service and we can use it end to end.
3. Your code and all dependencies (database etc..) are containerized in an isolated runtime such as Docker.
4. You are allowed to use AI, but you should share threads, traces, or plan artifacts with us so we can see your process.


### Assumptions
1. **USD flows can be stubbed.** The user can input payment credentials and you can assume that the transaction will execute without fraud.
2. **Blockchain flows should be real (on testnet).** All onchain operations should be executed with a new token that you create on Tempo’s testnet.

### Assessment

We will be evaluating you on the following broad criteria in rough priority order:
1. Correctness and Safety. Do you meet all product requirements? Are there bugs that might lose money or introduce other safety issues.
2. Architecture. Is the system simple and resilient against payment failures while still being easy to operate
3. User Experience. Does the interface handle payment interactions well?
4. Communication. Does the design doc explain the overall design, key decisions, and major tradeoffs?

### Include in Your Submission:
1. A technical artifact with your solution (link to github repo, link to solution if it’s deployed) please add the following to the github:
brendanjryan, varunsrin, Slokh
2. Record ~3-5min video of the technical design decision and general product overview
3. Include AI threads you used. We're curious on how you steered the AI given everyone uses it now.

After submitting, we will schedule a 45 minute call to go over the solution via zoom.

Appendix
Tempo docs: docs.tempo.xyz
Explorer url: explore.tempo.xyz
Tempo Testnet: https://docs.tempo.xyz/quickstart/integrate-tempo
Tempo SDK: https://www.npmjs.com/package/tempo.ts
Viem: https://viem.sh/tempo
Wagmi: https://wagmi.sh/tempo/getting-started
