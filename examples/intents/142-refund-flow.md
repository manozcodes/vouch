---
vouch: "0.1"
id: 142-refund-flow
title: Partial refunds from the order page
intent: >-
  Support agents can refund part of an order (one or more line items) instead of
  only the full amount, so customers with a single damaged item aren't fully refunded.
risk: high
scope:
  allow:
    - src/billing/**
    - src/orders/ui/RefundDialog.tsx
    - test/billing/**
  deny:
    - src/billing/ledger/migrations/**
limits:
  maxFilesChanged: 12
criteria:
  - id: AC1
    text: A refund can be issued for a subset of line items; the amount equals the sum of their prices plus pro-rated tax.
  - id: AC2
    text: The refunded total across all refunds for an order can never exceed the amount captured.
  - id: AC3
    text: Each partial refund writes exactly one ledger entry referencing the original charge.
source:
  kind: github-issue
  ref: acme/shop#142
---

## Context

Payments go through `src/billing/stripe.ts`. Full refunds already exist (`refundOrder`).
Finance requires one ledger entry per money movement — do not batch.
