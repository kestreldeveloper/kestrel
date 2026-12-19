# Changelog

All notable changes to this project are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- Single-card checkout: Relay EXACT_OUTPUT quote from USDG to the card invoice, quote guard bound to the Relay order, decode before sign, 15-minute price lock, POST /v1/checkout/quote and GET /v1/checkout/:id.
- Card Provider adapter: one Provider-agnostic interface (catalogue, quote, invoice, issue, status, resend, cancel),
  a mock Provider for tests and the fork, a signed live client (https only, rate budget, each signature sent once)
  and a signed Provider webhook that stores event ids only.
- Backend scaffold on Robinhood Chain (4663, testnet 46630): config, logging, RPC pool, rate limits, health route.
