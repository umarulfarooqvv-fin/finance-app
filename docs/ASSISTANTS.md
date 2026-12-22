# Using the app from Claude, ChatGPT or Gemini

The address to give an assistant is on Settings, under **AI assistants**:
`https://<your app>/api/mcp`. Each one asks for your PIN once, on a page that
says who is asking and where access goes.

It can read your entries, bills, income and money lent, and leave drafts in the
Inbox. It cannot save, change or delete an entry. The company behind the
assistant sees the figures it asks for.

## Claude

1. On claude.ai or in the desktop app: Settings, Connectors, Add custom
   connector. Paste the address.
2. Press Connect, type your PIN, press Allow.
3. It then works in the Claude phone app too. A free plan allows one custom
   connector.

Claude Code: `claude mcp add --transport http finance <address>`, then `/mcp`.

## ChatGPT

As of December 2026 OpenAI lists custom MCP servers for Business, Enterprise
and Edu only, on the web only. Turn on developer mode, add the address, and
sign in with OAuth.

## Gemini

Added on gemini.google.com under Connected Apps, where the account has a custom
option. Its sign-in address is not published, so the first attempt stops at a
page naming it. If you started that sign-in, add the host to
`MCP_REDIRECT_HOSTS` on Vercel, redeploy, and try again.

## Ending access

Settings, AI assistants, Disconnect: the next request is refused. One left
unused for 90 days has to be connected again. Changing the PIN does not
disconnect anything.
