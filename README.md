# CF Slide

Cloudflare-native slide sync for internal presentations:

- Admin uploads a PDF and advances with `Left`, `Right`, or `Space`
- Viewer access is gated by a presenter-controlled `?ACcode` link
- Viewers stay synchronized over WebSockets via a Durable Object
- PDF files are stored in R2
- The admin portal can be protected with Cloudflare Zero Trust while the viewer stays open
- Viewer runtime traffic stays on `/viewer*` after the short root share link loads

## Project layout

```text
cf_slide/
├── package.json
├── public/
│   ├── admin.html
│   ├── app.js
│   ├── style.css
│   ├── viewer.html
│   └── vendor/
├── scripts/
│   └── copy-pdfjs.mjs
├── src/
│   ├── durable.js
│   └── worker.js
└── wrangler.toml
```

## Quick start

1. Install dependencies:

   ```bash
   npm install
   ```

2. Create the R2 bucket configured in `wrangler.toml`:

   ```bash
   npx wrangler r2 bucket create cf-slide-bucket
   ```

3. Run locally:

   ```bash
   npm run dev
   ```

4. Deploy:

   ```bash
   npm run deploy
   ```

## URLs

- `/admin` for the presenter
- `/?ACcode` for the audience

Examples:

- `https://your-app.workers.dev/admin`
- `https://your-app.workers.dev?randomtext`

## Zero Trust routing

Recommended policy:

- Protect `/admin*` only
- Leave `/`, `/viewer/app.js`, `/viewer/style.css`, `/viewer/vendor/*`, `/viewer/ws`, `/viewer/state`, and `/viewer/pdf/*` available without Zero Trust gating

That makes `/admin` the only admin entry while the guest-facing share link stays at the root.

## Notes

- The app uses PDF.js instead of a browser PDF iframe so slide navigation works reliably.
- The admin page can set a custom viewer code or generate a new random one at any time.
- Viewer content is hidden quickly when the link is invalid or the session cannot be confirmed.
- Slide position and current deck metadata are persisted in the Durable Object, so reconnecting clients receive the current state immediately.
