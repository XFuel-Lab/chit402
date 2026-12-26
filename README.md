# Chit402

A receipt for everyone, and a book for business. Open one page, see in five seconds what your agents spent across rails, and hand your accountant or boss cryptographic proof that checks out offline without chasing logs.

Chit402 is the book. This agent spent Y on this job. You hold hub, model, and amount.

**Live app:** https://www.chit402.com  
**Public API:** https://api.chit402.com

## Two doors

**Spend book.** Open [`/book`](https://www.chit402.com/book) to see collected spend and export the Accountant Pack.

**Receipt check.** Open [`/check`](https://www.chit402.com/check) to check a receipt in one click. No account needed.

Offline, the same check runs from a terminal:

```bash
npx chit402-verify chit-77976d36-2352-4ebe-8e3a-6b1c2a29b304
```

## Repo layout

| Path | What lives there |
|------|------------------|
| [`apps/web`](apps/web) | Site, including `/book` and `/check` |
| [`services/gateway`](services/gateway) | Paid API, receipts, and the spend book |
| [`packages/verify`](packages/verify) | Offline receipt checker (`chit402-verify`) |
| [`docs`](docs/README.md) | Product, API, and deploy docs |

## Setup

Install **Node.js 20+** and **npm 10+**. A Rust toolchain is required if you build CosmWasm, SP1, or zkLLM crates.

```bash
git clone https://github.com/XFuel-Lab/chit402.git
cd chit402
npm install
npx hardhat compile
npx hardhat test
```

Gateway (local API on `http://localhost:3002`):

```bash
cd services/gateway
npm install
npm run m2m-server
```

Website:

```bash
cd apps/web
npm install
npm run dev
```

## Try a paid call

No account. No API key. A wallet that can pay the 402 is enough.

```bash
curl.exe -sS -D - -X POST https://api.chit402.com/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{}'
```

Unauthenticated `/v1` returns HTTP 402 with payment requirements (USDC on Base or Solana). Working copy: [docs/CHAT_COMPLETIONS_GATEWAY.md](docs/CHAT_COMPLETIONS_GATEWAY.md).

```
npm install chit402-sdk
npx chit402-mcp
```

Windows: if you use raw HTTP, call `curl.exe`. PowerShell `curl` is not real curl.

API reference: [M2M API](docs/M2M_API.md) · Chat completions: [docs here](docs/CHAT_COMPLETIONS_GATEWAY.md) · Payments: [x402 adapter](docs/X402_ADAPTER.md).

Tier-2 settlement proofs are off while we upgrade the proving system; standard $0.002 receipts are unaffected.

## Documentation

| Doc | Description |
|-----|-------------|
| [WHITEPAPER.md](WHITEPAPER.md) | Protocol design |
| [docs/README.md](docs/README.md) | Documentation hub |
| [docs/POSITIONING.md](docs/POSITIONING.md) | Messaging |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Deployment |
| [docs/TESTING.md](docs/TESTING.md) | Tests |
| [AGENTS.md](AGENTS.md) | Agent / LLM index |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Contributing |

## Security

Responsible disclosure (safe harbour; no cash bounty until the first audit): [docs/bug-bounty.md](docs/bug-bounty.md).  
Reporting policy: [SECURITY.md](SECURITY.md).

## License

This repository is licensed under the Apache License 2.0. See [LICENSE](LICENSE).

Chit402 by XFuel Lab LLC
