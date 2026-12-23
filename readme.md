# Kinetic 

[![Stack](https://img.shields.io/badge/Stack-Next.js%20%7C%20Node.js%20%7C%20Flow-blue)](https://github.com/namish18/Kinetic)
[![License](https://img.shields.io/badge/License-ISC-green)](LICENSE)


**Kinetic** is a meritocratic funding platform purpose-built for Open Source contributors. It replaces vanity "green square" metrics with a **mathematically rigorous scoring engine** that measures the true engineering complexity and ecosystem impact of open-source work.

### The Problem
Traditional bounty systems are "first-come, first-served" or based on simplistic commit counts. This leads to **micro-PR farming**, **code bloat**, and **reputation dominance**, where new, high-quality contributors struggle to compete against established "elites."

### The Solution - KINETIC
Kinetic evaluates five contribution metrics using its **MSTS engine**: impact, complexity, quality, review, and priority. It also applies a reputation multiplier and timestamp-based spam penalty when the required history is available.


---

## Table of Contents

- [Architecture Overview](#architecture-overview)
- [Known Limitations](docs/KNOWN_LIMITATIONS.md)
- [How to Run the Project](#how-to-run-the-project)
  - [Prerequisites](#prerequisites)
  - [Backend Setup](#backend-setup)
  - [Frontend Setup](#frontend-setup)
  - [Flow Blockchain Setup](#flow-blockchain-setup)
- [Features](#features)
  - [The Contribution Scoring Engine (MSTS v2)](#the-contribution-scoring-engine-msts-v2)
  - [Decentralized Identity](#decentralized-identity)
  - [Autonomous FLOW Payouts](#autonomous-flow-payouts)

- [Sponsor Integration](#sponsor-integration)
  - [Flow Blockchain](#flow-blockchain)
  - [Protocol Labs: DID & IPFS](#protocol-labs-did--ipfs)
- [Project Structure](#project-structure)
- [API Reference](#api-reference)
- [License](#license)

---

## Architecture Overview

See [Known Limitations](docs/KNOWN_LIMITATIONS.md) for the current scoring, security, identity, IPFS, and funding gaps, including the distinction between implemented, heuristic, incomplete, and unverified capabilities.

The [Kinetic threat model](docs/THREAT_MODEL.md) maps trust boundaries and risks from contribution intake through payout settlement.

Kinetic is organized as a monorepo consisting of three principal layers, achieving a seamless transition from code contribution to on-chain payout.

```mermaid
sequenceDiagram
    participant GH as GitHub (Webhooks)
    participant KB as Kinetic Backend
    participant DB as MongoDB
    participant BC as Flow Blockchain (Cadence)

    GH->>KB: PR Merged / Review Submitted
    KB->>KB: Calculate MSTS (Multi-Signal Score)
    KB->>DB: Persist Contribution Data
    KB->>BC: Propose Payout (Transaction)
    BC-->>BC: Multi-Sig Approval Cycle
    BC->>BC: Execute Payout (FLOW Disbursement)
```

| Layer | Technology | Purpose |
|-------|-----------|---------|
| **Frontend** | Next.js 16, React 19, Tailwind CSS 4, GSAP | High-fidelity dashboard for organizations and contributors. |
| **Backend** | Node.js, Express, MongoDB, Passport (OAuth) | Scoring engine, DID management, and webhook orchestration. |
| **Blockchain** | Flow Testnet, Cadence, FCL | Secure, transparent treasury management and multi-sig distributions. |
---

## How to Run the Project

### Prerequisites

Ensure the following tools are installed on your system before proceeding:

- **Node.js** v20 or later
- **npm** v9 or later
- **MongoDB** (local instance or a hosted service such as MongoDB Atlas)
- **Git**
- **Flow CLI** (required only for smart contract development and deployment)

You will also need the following external accounts and credentials:

- A **GitHub OAuth Application** (Client ID and Client Secret)
- A **MongoDB** connection string
- A **Flow Testnet** account (for blockchain interactions)

### Backend Setup

1. Clone the repository and navigate to the backend directory:

   ```bash
   git clone <repository-url>
   cd kinetic/backend
   ```

2. Install dependencies:

   ```bash
   npm install
   ```

3. Create your environment file and fill in every required value:

   ```bash
   cp .env.example .env
   ```

   Generate each secret separately, because they must all be different:

   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

   The server checks its configuration before doing anything else. It refuses to start if a required value is missing, weak or still a placeholder, and the error names each variable without printing its value.

   | Variable | Required | Notes |
   | --- | --- | --- |
   | `MONGODB_URI` | Yes | `mongodb://` or `mongodb+srv://` connection string |
   | `GITHUB_CLIENT_ID` | Yes | From your GitHub OAuth app |
   | `GITHUB_CLIENT_SECRET` | Yes | From your GitHub OAuth app |
   | `SESSION_SECRET` | Yes | Random, at least 32 bytes |
   | `JWT_SECRET` | Yes | Random, at least 32 bytes |
   | `GITHUB_WEBHOOK_SECRET` | Yes | Random, at least 32 bytes. Enter the same value in your GitHub webhook settings |
   | `DID_SEED_SECRET` | Yes | Random, at least 32 bytes. Do not change it once users exist, because every user's DID is derived from it |
   | `PORT` | No | Defaults to `5000` |
   | `FRONTEND_URL` | No | Defaults to `http://localhost:3000` |
   | `GITHUB_CALLBACK_URL` | No | Defaults to `http://localhost:5000/api/auth/github/callback` |
   | `GITHUB_PAT` | No | Required to verify Proof-of-Build against GitHub Actions. Without it, verification cannot complete and contributions are not scored until verification succeeds. |
   | `FLOW_ADDRESS` | No | `0x` followed by 16 hexadecimal characters. Needed to read on-chain payouts |
   | `FLOW_CONTRACT_ADDRESS` | No | Defaults to `FLOW_ADDRESS` |
   | `FLOW_PRIVATE_KEY` | No | 64 hexadecimal characters. Without it the server runs but on-chain payout transactions fail |
   | `REPUTATION_ALPHA`, `_BETA`, `_GAMMA`, `_DELTA` | No | Historical reputation weights |

4. Start the development server:

   ```bash
   npm run dev
   ```

   The API will be available at `http://localhost:5000`. A health check endpoint is accessible at `http://localhost:5000/health`.

### Frontend Setup

1. Navigate to the frontend directory:

   ```bash
   cd kinetic/frontend
   ```

2. Install dependencies:

   ```bash
   npm install
   ```

3. Create a `.env` file in the `frontend/` directory with the following variables:

   ```env
   NEXT_PUBLIC_FLOW_ADDRESS=<your-flow-testnet-contract-address>
   NEXT_PUBLIC_FLOW_NETWORK=testnet
   ```

4. Start the development server:

   ```bash
   npm run dev
   ```

   The application will be available at `http://localhost:3000`.

### Flow Blockchain Setup

The smart contract layer uses Cadence, the native language for the Flow blockchain. To deploy or modify contracts:

1. Navigate to the Flow directory:

   ```bash
   cd kinetic/backend/flow
   ```

2. To deploy the `KineticPayout` contract to the Flow Testnet:

   ```bash
   flow project deploy --network=testnet
   ```

3. To run Cadence scripts (read-only operations):

   ```bash
   flow scripts execute cadence/scripts/get_balance.cdc --network=testnet
   ```

4. To submit transactions (state-changing operations):

   ```bash
   flow transactions send cadence/transactions/propose_payout.cdc --network=testnet
   ```

Refer to the [Flow CLI Documentation](https://developers.flow.com/tools/flow-cli) for additional commands and configuration options.

---

## Features

### The Contribution Scoring Engine

See the [MSTS technical specification](docs/MSTS_SPECIFICATION.md) for the implemented formulas, worked examples, and score review procedure.

Kinetic moves beyond "vanity metrics" (like commit counts or lines of code) by employing a multi-stage scoring pipeline. The engine evaluates contribution quality and impact, while payout amounts are calculated separately using the resulting PR or organization contributor scores.


#### 2. The Algorithmic Pipeline

```mermaid
graph TD
    A[Merged PR in a registered repository] --> B{Proof-of-Build verified?}
    B -- No --> C[No PR score or reputation credit]
    B -- Yes --> D[Calculate five PR metrics]
    D --> E{Anti-Gaming filters}
    E -- Rejected --> F[PR score: 0]
    E -- Accepted --> G[Repository-weighted base score]
    G --> H[Contributor reputation multiplier]
    H --> I[Timestamp-based spam penalty]
    I --> J[Final PR score]
    J --> K[Scale by 20; accumulate points]
    K --> L[Contributor score capped at 100]
```

#### 3. Core Scoring Components

| Layer | Component | Description |
| :--- | :--- | :--- |
| **Eligibility** | **Proof-of-Build** | A merged PR in a registered repository is eligible only after GitHub Actions verifies its PR head commit or merge commit. Runs must be triggered by that commit (push, pull_request, or merge_group); at least one latest workflow/event run must succeed, and no latest run may be pending or have a failing conclusion. |
| **Filter** | **Anti-Gaming** | Rejects PRs with quality below 0.3 or review below 0.3, and PRs where both impact and complexity are below 0.2. |
| **Base** | **Impact** | `min(1, ((changed_files * 2) + commits) / 50)`. |
| **Base** | **Complexity** | `min(1, log(additions + deletions + 1) / log(10001))`. |
| **Base** | **Review** | `min(1, (review_comments / 10) + 0.5)`. |
| **Base** | **Quality** | Starts at 0.8; adds 0.1 if deletions exceed additions and 0.1 if the PR is merged, capped at 1.0. |
| **Base** | **Priority** | Scores 1.0 when a PR label contains priority, high, critical, or urgent; otherwise scores 0.4. |
| **Base** | **Weights** | The five metrics use repository-specific weights when configured; otherwise each defaults to 0.2. |
| **Incentive** | **Reputation (1.5x cap)** | Based only on Proof-of-Build-verified eligible PRs; combines accepted PR count, average review score, historical impact, and consistency, then applies logarithmic normalization and a multiplier capped at 1.5. |
| **Stability** | **Spam Penalty** | For (k > 1) timestamps, applies `1 / (1 + 0.1 * (k - 1))`; multiplies by 0.8 when the last two timestamps supplied are less than 10 minutes apart. Rounded to four decimals. |

#### 4. The Math Behind the Meritocracy

The final PR score is calculated as:

$$
FinalScore = round(BaseScore \times ReputationMultiplier \times SpamPenalty, 4)
$$

Only Proof-of-Build-verified PRs from registered repositories enter scoring or reputation calculations. The base score is the repository-weighted sum of impact, complexity, quality, review, and priority (default weight 0.2 each). The reputation value is calculated from eligible PR history using configurable coefficients (defaults: 10, 25, 30, and 20), normalized as max(0, log(R + 1) / log(501)), and converted to a multiplier capped at 1.5. With zero or one timestamp the spam penalty is 1.0; otherwise the count penalty is applied, with the additional 0.8 factor when the last two timestamps supplied are less than 10 minutes apart. The final score is rounded to four decimals. Each PR score is multiplied by 20 and rounded to one decimal to produce contribution points; the accumulated contributor score is rounded to one decimal and capped at 100.

### Decentralized Identity

Contributors authenticate via GitHub OAuth. Upon first login, Kinetic mints a **Decentralized Identifier (DID)** using the `key-did-provider-ed25519` standard from the Ceramic / Protocol Labs stack. DID documents are stored on an in-process Helia IPFS node. This cryptographic identity binds a contributor's commits, pull requests, and issues as verifiable credentials.

### Autonomous FLOW Payouts

Payout distribution is handled entirely on-chain through the `KineticPayout` Cadence smart contract deployed on the Flow Testnet. The contract supports:

- **Treasury Management** -- Organizations deposit FLOW tokens into a managed treasury vault.
- **Payout Proposals** -- Authorized signers submit payout batches specifying recipient addresses and amounts.
- **Multi-Signature Approvals** -- Payouts require a configurable threshold of approvals from authorized signers before execution.
- **Direct Execution** -- Once the approval threshold is met, funds are disbursed directly to contributor wallets.

The frontend integrates with the Flow Client Library (FCL) for wallet authentication, balance queries, and transaction signing. Contributors can connect their Flow wallet, view pending payouts, and approve or execute distributions directly from the dashboard.

---

## Sponsor Integration

Kinetic has been built in direct collaboration with its hackathon sponsors, integrating their technologies as foundational infrastructure rather than superficial branding.

### Flow Blockchain

Flow serves as the settlement layer for all contributor payouts. The integration spans the full stack:

- **Smart Contracts**: The `KineticPayout.cdc` contract, written in Cadence, manages treasury deposits, payout proposals, multi-signature approvals, and token disbursement on the Flow Testnet.
- **Backend Services**: The `flowService.js` module handles server-side interactions with the Flow network, including transaction construction and submission.
- **Frontend Integration**: The FCL library is configured in `src/lib/flow.ts` to connect to the Flow Testnet access node and discovery wallet. All read operations (treasury balance, payout details, signer lists) and write operations (submit, approve, execute payouts, deposit funds) are implemented as typed wrapper functions.
- **Visual Presence**: The Flow logo is prominently featured in the `OrbitingEcosystem` component on the landing page, orbiting the central Kinetic icon alongside other ecosystem partners.

### Protocol Labs: DID & IPFS

Protocol Labs' decentralized identity and storage technologies serve as the backbone for Kinetic's contributor verification and data persistence:

- **Decentralized Identity (DID)**: Kinetic implements the `key-did-provider-ed25519` standard to mint unique, sovereign DIDs for every contributor upon GitHub authentication. This ensures that reputation and scoring are tied to a cryptographic identity rather than just a platform-specific username.
- **IPFS Persistence**: DID documents and verifiable contribution snapshots are stored and resolved using an in-process **Helia IPFS node**. This ensures that the metadata powering the meritocratic engine is decentralized, tamper-proof, and highly available.
- **Ceramic Integration**: The system leverages the Ceramic network's principles for verifiable data streams, ensuring that a contributor's scoring history is transparent and auditable across the Protocol Labs ecosystem.
- **Visual Presence**: The Protocol Labs and IPFS logos are prominently featured in the `OrbitingEcosystem` component on the landing page, symbolizing the core infrastructure that powers Kinetic's trustless scoring.

---

## Project Structure

```
kinetic/
  backend/
    config/             # Database connection and Passport OAuth configuration
    flow/
      cadence/
        contracts/      # KineticPayout.cdc smart contract
        scripts/        # Read-only Cadence scripts
        transactions/   # State-changing Cadence transactions
        tests/          # Cadence integration tests
      flow.json         # Flow project configuration
    models/             # Mongoose data models
    routes/             # Express route handlers (auth, contribution, kinetic, repo, webhook)
    services/           # Core business logic (contribution scoring, DID, Flow, kinetic mechanisms)
    server.js           # Application entry point
  frontend/
    src/
      app/              # Next.js App Router pages (dashboard, bounties, docs, voting, onboarding)
      components/       # Reusable UI components (PillNav, LogoLoop, OrbitingEcosystem, etc.)
      lib/              # Shared utilities and Flow blockchain client (flow.ts)
  contribution_algo.md  # Detailed specification of the contribution scoring algorithm
  readme.md             # This file
```

---

## API Reference

The backend exposes the following primary endpoints:

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/auth/github` | Initiate GitHub OAuth authentication flow |
| `GET` | `/api/auth/github/callback` | OAuth callback; creates DID on first login |
| `GET` | `/api/auth/me` | Retrieve current user profile (JWT required) |
| `GET` | `/api/auth/did/:username` | Resolve a DID by GitHub username (public) |
| `GET` | `/api/auth/did-resolve/self` | Re-resolve the authenticated user's DID (JWT required) |
| `PUT` | `/api/auth/wallet` | Link a Flow wallet address to the authenticated account (JWT required) |
| `GET` | `/api/auth/logout` | Terminate the current session |
| `GET` | `/health` | Health check endpoint |

Additional routes are available under `/api/contribution`, `/api/kinetic`, `/api/org`, and `/api/webhook` for contribution scoring, kinetic mechanism queries, organization repository management, and GitHub webhook processing, respectively.

**Authentication.** Endpoints marked "JWT required" expect `Authorization: Bearer <token>`. GitHub login issues the token, which is valid for 7 days and is not refreshed, so log in again for a new one. A missing, expired or invalid token gets `401`. A valid token without the required role gets `403`.

---

## License

This project is licensed under the ISC License. See the repository for details.

---

## Continuous Integration (CI)

GitHub Actions runs automatically on every `push` and `pull_request` to catch regressions before merge:

- **Backend**: Installs dependencies via lockfile and runs linting, build, and tests.
- **Frontend**: Installs dependencies via lockfile and runs linting, build, and tests.
- **Flow Contract Tests**: Installs a pinned Flow CLI and runs `flow test` against the Cadence contracts under `backend/flow` (no production credentials or private keys required).

Any failing check causes the workflow to fail and is reported directly on the pull request.

### Dependency Security Scanning

A separate `Dependency Security Scan` workflow checks backend and frontend dependency lockfiles and runs `npm audit` on every dependency change and on a weekly schedule. High and critical vulnerabilities fail the scan, and results are published in the workflow job summary, as a workflow artifact, and to GitHub code scanning. Dependabot checks backend, frontend, and GitHub Actions dependencies weekly. See [Dependency Security Scanning](docs/DEPENDENCY_SECURITY.md) for local commands, severity policy, and how to read the results.
