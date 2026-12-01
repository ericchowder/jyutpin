# Jyutpin

Mandarin flashcards for Cantonese speakers: Mandarin and Cantonese audio, automatic pinyin,
example sentences and spaced-repetition progress that syncs between your phone and computer.

## How it runs

- `public/` is the app (one HTML page, offline support, home-screen icons).
- `src/index.js` is a small Cloudflare Worker API. Each signed-in person's words are kept in their
  own Durable Object (SQLite storage, included in Cloudflare's free plan). No database to set up.
- Cloudflare Access handles sign-in. The API refuses to save anything until Access is on.

## Deploy

Cloudflare Workers Builds deploys this repo on every push to `main`:
build command empty, deploy command `npx wrangler deploy`.

## Local development

```
npm install
npx wrangler dev
```

Locally there is no Access, so send the header yourself when testing the API, e.g.
`curl -H 'cf-access-authenticated-user-email: you@example.com' localhost:8787/api/data`.

pinyin-pro (MIT) is bundled in `public/vendor/`.
