---
name: micro-commerce
description: Discover TerminalHire agent microservice prices, JSON schemas, payment methods and receipt verification when a user asks about the microservice catalog.
---

Fetch the public catalog at https://terminalhire.com/api/v1/micro/catalog. Each resource includes an MCP tool descriptor in `mcpTool`, the HTTP method and URL, its input and output schemas, price, and supported rails. Read current terms from the catalog before constructing a request. Paid requests use the buyer’s chosen payment credential. Use `X-Discovery-Channel: mcp_tool` for calls from a tool.

A free receipt check posts an envelope as `{"receipt": …}` to the catalog’s `verify-receipt` endpoint. Keep bearer passes and payment authorizations out of shared receipts. See https://terminalhire.com/docs/micro-commerce for payment and retry details.
