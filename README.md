# SHARE ANYTHING — GitHub Pages + Render

This package contains a **single-file frontend** (`index.html`) for GitHub Pages and a separate Node.js WebSocket signaling backend (`server/server.js`) for Render.

## 1. Publish the website on GitHub Pages

1. Create a GitHub repository, for example `share-anything`.
2. Upload `index.html` to the repository root (the first level, not inside another folder).
3. In the repository open **Settings → Pages**.
4. Choose **Deploy from a branch**, branch `main`, folder `/(root)`, then Save.
5. Your site will be `https://YOUR-GITHUB-USERNAME.github.io/share-anything/`.

## 2. Deploy the signaling server on Render

1. Upload the **whole package** to the same GitHub repository, keeping `package.json`, `server/server.js`, and `index.html` at the repository root / shown structure.
2. In Render choose **New → Web Service**, connect that GitHub repository.
3. Set **Root Directory** to blank (repository root), **Build Command** to `npm install`, and **Start Command** to `npm start`.
4. Choose a plan available to you and deploy.
5. Copy the service URL, for example `https://your-service.onrender.com`.
6. In Render → your service → **Environment**, add:
   - Key: `ALLOWED_ORIGINS`
   - Value: `https://YOUR-GITHUB-USERNAME.github.io`
   Save changes and redeploy if prompted.

## 3. Connect the frontend to Render

Open `index.html` and find this line near the top:

```html
<script>window.SHARE_ANYTHING_SIGNAL_URL = "wss://YOUR-RENDER-SERVICE.onrender.com/signal";</script>
```

Replace the example hostname with your real Render hostname, keeping `wss://` and `/signal`. Example:

```html
<script>window.SHARE_ANYTHING_SIGNAL_URL = "wss://share-anything-signaling.onrender.com/signal";</script>
```

Commit the updated `index.html` to GitHub. GitHub Pages will redeploy it.

## 4. Check the server

Open `https://YOUR-RENDER-SERVICE.onrender.com/health`. It should return JSON with `"ok":true`.

## Important notes

- GitHub Pages hosts the frontend only. Render runs the Node.js signaling server.
- The signaling server coordinates pairing and WebRTC negotiation. File data is sent over WebRTC data channels, not through this WebSocket server.
- A public STUN server is configured. Some mobile/carrier networks or restrictive firewalls may require a TURN relay; direct peer-to-peer connectivity is not guaranteed on every network.
- Render free services may sleep when idle and can take time to wake up. The first connection after inactivity may be delayed.
- This app does not get silent access to your phone storage. You choose files using the browser file picker.
- Do not share private files with people you do not trust. Verify the device requesting to join before approving it.
